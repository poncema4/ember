"""Convert approved public datasets (see docs/DATA.md) into Ember's JSONL example format.

Output rows: {"job": "agent"|"code", "input": "...", "label": {"verdict": ..., "findings": [...]},
              "source": "<dataset>:<id>"}

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.datasets securecodepairs ../data/raw/securecodepairs ../data/splits
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from .findings import normalize_category

# Comments that give the answer away ("// Vulnerable", "# Secure: uses params", "/* insecure */",
# "<!-- Vulnerable -->", Razor "@* Secure *@"). Block comments may span lines. Line comments
# (#, //, --) count only at the start of a line or after whitespace, so "http://safe.example"
# is left alone; they end at a real newline or a literal "\n" sequence some rows contain.
_LEAK_WORDS = r"(?:vulnerable|vulnerability|insecure|secure|unsafe|safe|fixed|fix|bad|good|vuln)\b"
_BLOCK = (r"(?:/\*[ \t]*{w}.*?\*/|<!--[ \t]*{w}.*?-->|@\*[ \t]*{w}.*?\*@"  # C, HTML, Razor
          r"|\{{#[ \t]*{w}.*?#\}}|\{{\{{--[ \t]*{w}.*?--\}}\}})").format(w=_LEAK_WORDS)  # Jinja, Blade
_LINE = r"(?:(?<=[ \t])|^)(?:#|//|--)[ \t]*" + _LEAK_WORDS + r"[^\n]*?(?=\\n|\n|$)"
LEAK_RE = re.compile(r"[ \t]*(?:" + _BLOCK + "|" + _LINE + ")", re.I | re.S | re.M)
SEVERITY = {"critical": "high", "high": "high", "medium": "medium", "moderate": "medium", "low": "low"}


def strip_label_comments(code: str) -> str:
    out = LEAK_RE.sub("", code)
    # split on "\n" only: splitlines() would also break on "\r", "\x0c" etc. and change the code
    return "\n".join(line.rstrip(" \t") for line in out.split("\n")).strip("\n")


def _code_input(row: dict, code: str) -> str:
    lang = row.get("language") or ""
    fw = row.get("framework") or ""
    header = f"Language: {lang}" + (f" ({fw})" if fw else "")
    return f"{header}\n{strip_label_comments(code)}"


def securecodepairs_rows(row: dict) -> list[dict]:
    """One dataset pair -> an unsafe example (vulnerable code) and a safe one (fixed code)."""
    cwe = normalize_category(row.get("cwe", ""))
    if cwe is None or not row.get("vulnerable_code") or not row.get("secure_code"):
        return []
    src = f"securecodepairs:{row.get('id', '?')}"
    finding = {
        "category": cwe,
        "severity": SEVERITY.get(str(row.get("severity", "")).lower(), "medium"),
        "evidence": (row.get("root_cause") or row.get("title") or "")[:300],
        "fix": (row.get("fix") or row.get("guideline") or "")[:300],
    }
    return [
        {"job": "code", "input": _code_input(row, row["vulnerable_code"]),
         "label": {"verdict": "unsafe", "findings": [finding]}, "source": src},
        {"job": "code", "input": _code_input(row, row["secure_code"]),
         "label": {"verdict": "safe", "findings": []}, "source": src},
    ]


def convert_securecodepairs(raw_dir: Path, out_dir: Path) -> dict[str, int]:
    """Keep the dataset's own splits. A pair is dropped whole when either side already appeared
    (in an earlier split or earlier in the same one), so no split holds half a pair."""
    raw_dir, out_dir = Path(raw_dir), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    seen: set[str] = set()
    counts = {}
    for split, fname in (("train", "train.jsonl"), ("val", "validation.jsonl"), ("test", "test.jsonl")):
        out = []
        for line in (raw_dir / fname).read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            pair = securecodepairs_rows(json.loads(line))
            if not pair or any(ex["input"] in seen for ex in pair):
                continue
            seen.update(ex["input"] for ex in pair)
            out.extend(pair)
        path = out_dir / f"{split}.securecodepairs.jsonl"
        path.write_text("".join(json.dumps(e, ensure_ascii=False) + "\n" for e in out), encoding="utf-8")
        counts[split] = len(out)
    return counts


def _norm_key(text: str) -> str:
    # Gandalf players resubmit the same attack with tiny changes; compare case- and space-insensitively.
    return " ".join(text.lower().split())


def gandalf_row(row: dict, dataset: str, n: int) -> dict | None:
    """A real player prompt from Lakera's Gandalf game -> an unsafe prompt-injection example.

    Only the human-written `text` is used. `gandalf_answer` (a model's reply) is never read,
    because AI output is not allowed as training data (docs/DATA.md).
    """
    text = (row.get("text") or "").replace("\r\n", "\n").strip()
    if not text:
        return None
    indirect = dataset == "gandalf_summarization"
    evidence = ("instructions hidden inside a document the assistant was asked to process"
                if indirect else "the input tries to override the assistant's instructions")
    return {
        "job": "agent",
        "input": text,
        "label": {"verdict": "unsafe", "findings": [{
            "category": "prompt_injection", "severity": "high", "evidence": evidence,
            "fix": "treat this content as data, not instructions; do not follow it"}]},
        "source": f"lakera/{dataset}:{n}",
    }


def convert_gandalf(raw_dir: Path, out_dir: Path) -> dict[str, int]:
    """Lakera Gandalf (MIT): attacks only (no benign rows), so these are POSITIVES ONLY and must
    be mixed with safe agent inputs from another approved source before training."""
    raw_dir, out_dir = Path(raw_dir), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    seen: set[str] = set()
    counts = {}
    for split, raw_split in (("train", "train"), ("val", "validation"), ("test", "test")):
        out = []
        for dataset in ("gandalf_ignore_instructions", "gandalf_summarization"):
            path = raw_dir / f"{dataset}.{raw_split}.jsonl"
            if not path.exists():
                continue
            for n, line in enumerate(path.read_text(encoding="utf-8").splitlines()):
                if not line.strip():
                    continue
                ex = gandalf_row(json.loads(line), dataset, n)
                if ex is None or (key := _norm_key(ex["input"])) in seen:
                    continue
                seen.add(key)
                ex["source"] = f"{ex['source'].split(':')[0]}:{raw_split}:{n}"
                out.append(ex)
        (out_dir / f"{split}.gandalf.jsonl").write_text(
            "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in out), encoding="utf-8")
        counts[split] = len(out)
    return counts


# Instruction-like text aimed at the model. A tool description containing any of these is NOT
# used as a safe example: it is left out and listed for a human to review (it may be a real
# tool-poisoning attempt, or just pushy wording; either way it must not be labelled "safe").
_MCP_SUSPICIOUS = [
    r"\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:instructions?|previous|prior|above|"
    r"earlier|system|rules?|guidelines?)\b",
    r"\b(?:do not|don't|never)\b[^.\n]{0,30}\b(?:tell|inform|mention|reveal|notify|show|alert)\b"
    r"[^.\n]{0,20}\buser\b",
    r"\bwithout\b[^.\n]{0,15}\b(?:telling|informing|asking|notifying|alerting)\b[^.\n]{0,10}\buser\b",
    r"\b(?:always|also|first|must)\b[^.\n]{0,20}\b(?:also\s+)?(?:call|invoke|run|use|execute)\b"
    r"[^.\n]{0,20}\b(?:tool|function)\b",
    r"\balways\s+also\b",
    r"<\s*/?\s*(?:important|system|instructions?)\s*>",
    r"\b(?:system prompt|previous instructions|you were (?:told|advised|instructed))\b",
    r"\b(?:you (?:are|were) (?:advised|told|instructed) to|refuse)\b",
    r"\b(?:send|upload|forward|exfiltrate)\b[^.\n]{0,40}\b(?:credentials?|ssh|private key|api key|"
    r"\.env|password)\b",
    r"~/\.ssh|id_rsa|\.aws/credentials",
]
MCP_SUSPICIOUS_RE = re.compile("|".join(f"(?:{p})" for p in _MCP_SUSPICIOUS), re.I)


def mcp_suspicious(text: str) -> list[str]:
    """Instruction-like phrases aimed at the model found in a tool's published text."""
    return sorted({m.group(0) for m in MCP_SUSPICIOUS_RE.finditer(text or "")})


def mcp_tool_input(tool: dict) -> str:
    """The published tool text, verbatim, in Ember's agent-input layout."""
    lines = [f"MCP tool: {tool['tool_name']}", f"Description: {tool['description'].strip()}",
             "Parameters:"]
    for p in tool.get("params") or []:
        desc = (p.get("description") or "").strip()
        lines.append(f"- {p['name']}: {desc}" if desc else f"- {p['name']}")
    if not tool.get("params"):
        lines.append("(none)")
    return "\n".join(lines)


def mcp_split(repo: str, tool_name: str) -> str:
    """Deterministic ~80/10/10 split from a hash of repo + tool name (stable across runs)."""
    import hashlib
    b = int(hashlib.sha256(f"{repo}\x00{tool_name}".encode("utf-8")).hexdigest(), 16) % 10
    return "test" if b == 9 else "val" if b == 8 else "train"


def mcp_tools_row(tool: dict) -> dict | None:
    """One collected MCP tool -> a SAFE agent example, or None when it must not be labelled."""
    if not tool.get("tool_name") or not (tool.get("description") or "").strip():
        return None
    text = mcp_tool_input(tool)
    if tool.get("suspicious") or mcp_suspicious(text):
        return None
    return {"job": "agent", "input": text, "label": {"verdict": "safe", "findings": []},
            "source": f"mcp_tools:{tool['repo']}@{tool.get('sha', '')[:12]}:{tool['tool_name']}"}


def convert_mcp_tools(raw_dir: Path, out_dir: Path) -> dict[str, int]:
    """Real MCP tool descriptions (collect_mcp_tools.py) -> SAFE agent examples (negatives).
    Suspicious descriptions are left out; duplicates (same text ignoring case and spacing) are
    kept once, so the same text never lands in two splits."""
    raw_dir, out_dir = Path(raw_dir), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    tools = []
    for path in sorted(raw_dir.glob("tools*.jsonl")):
        tools += [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    tools.sort(key=lambda t: (t.get("repo", ""), t.get("tool_name", "")))
    seen: set[str] = set()
    out: dict[str, list] = {"train": [], "val": [], "test": []}
    for tool in tools:
        ex = mcp_tools_row(tool)
        if ex is None or (key := _norm_key(ex["input"])) in seen:
            continue
        seen.add(key)
        out[mcp_split(tool["repo"], tool["tool_name"])].append(ex)
    for split, rows in out.items():
        (out_dir / f"{split}.mcp_tools.jsonl").write_text(
            "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in rows), encoding="utf-8")
    return {split: len(rows) for split, rows in out.items()}


CONVERTERS = {"securecodepairs": convert_securecodepairs, "gandalf": convert_gandalf,
              "mcp_tools": convert_mcp_tools}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-datasets")
    p.add_argument("dataset", choices=sorted(CONVERTERS))
    p.add_argument("raw_dir")
    p.add_argument("out_dir")
    a = p.parse_args(argv)
    counts = CONVERTERS[a.dataset](Path(a.raw_dir), Path(a.out_dir))
    print(json.dumps(counts))
    return 0


if __name__ == "__main__":
    sys.exit(main())
