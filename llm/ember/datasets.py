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


CONVERTERS = {"securecodepairs": convert_securecodepairs, "gandalf": convert_gandalf}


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
