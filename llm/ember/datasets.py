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

# Bump a source's number whenever its converter changes what it writes. data/splits/converter_versions.json
# records the number each split was built with (a missing entry counts as 1), and `fetch_data splits` /
# `build_model` rebuild a source whose splits are older than its converter.
# 2 (2026-12-21): advice comments that give the verdict away are stripped from code inputs.
CONVERTER_VERSIONS = {"securecodepairs": 2, "gandalf": 1, "mcp_tools": 1, "zenodo_clean": 2}

# Advice comments give the verdict away too, wherever the telling word sits: "// Never log secrets;
# use redacted identifiers", "# Avoid hostPath; use PVC", "// Store only a secure cookie". A comment
# is removed when it holds a word that only security advice uses (ADVICE_STRONG), or a rule word
# (never, always, must, should, do not) together with a security term (ADVICE_TERM). Ordinary
# comments ("# loop over users", "// TODO: refactor") stay. Preprocessor lines (#include, #define
# SAFE_LEN 64) are code, not comments, and are never touched.
ADVICE_STRONG = re.compile(
    r"\b(?:sanitiz\w*|sanitis\w*|escap(?:e|es|ed|ing)|unescaped|parameteri[sz]\w*|validat\w*|redact\w*|"
    r"secure\w*|insecure\w*|safe\w*|unsafe\w*|vulnerab\w*|vuln|vulns|fixed|patched|avoid\w*|mitigat\w*|"
    r"harden\w*|cwe-?\d+|bad|good)\b", re.I)
ADVICE_RULE = re.compile(r"\b(?:never|always|must|should|do\s+not|don'?t|shouldn'?t|mustn'?t)\b", re.I)
ADVICE_TERM = re.compile(
    r"\b(?:log\w*|secret\w*|token\w*|password\w*|passwd|key|keys|credential\w*|input\w*|user[- ]?(?:input|data)|"
    r"sql|quer\w*|html|encod\w*|trust\w*|untrusted|ship\w*|sign\w*|expos\w*|stor\w*|hard-?cod\w*|eval|exec\w*|"
    r"verif\w*|check\w*|redirect\w*|cookie\w*|header\w*|path\w*|upload\w*|bundle\w*|browser\w*|client\w*|"
    r"server\w*|https?|tls|ssl|cert\w*|hash\w*|encrypt\w*|decrypt\w*|random\w*|cors|csrf|xss|inject\w*|"
    r"permission\w*|privilege\w*|root|admin\w*|auth\w*|session\w*|privat\w*|plaintext|clear-?text|debug\w*|"
    r"expir\w*|restrict\w*|allow\w*|deny|whitelist\w*|allowlist\w*|origin\w*|limit\w*|timeout\w*)\b", re.I)
_ANY_BLOCK = r"/\*.*?\*/|<!--.*?-->|@\*.*?\*@|\{#.*?#\}|\{\{--.*?--\}\}"
_ANY_LINE = r"(?:(?<=[ \t])|^)(?:#|//|--)[^\n]*?(?=\\n|\n|$)"
COMMENT_RE = re.compile(r"[ \t]*(?:" + _ANY_BLOCK + "|" + _ANY_LINE + ")", re.S | re.M)
_PREPROCESSOR = re.compile(r"[ \t]*#\s*(?:include|define|undef|if|ifdef|ifndef|elif|else|endif|pragma|import|"
                           r"error|warning|line|region|endregion)\b|[ \t]*#!")


def is_advice(comment: str) -> bool:
    if _PREPROCESSOR.match(comment):
        return False
    return bool(ADVICE_STRONG.search(comment) or (ADVICE_RULE.search(comment) and ADVICE_TERM.search(comment)))


def strip_advice_comments(code: str) -> str:
    return COMMENT_RE.sub(lambda m: "" if is_advice(m.group(0)) else m.group(0), code)


def strip_label_comments(code: str) -> str:
    out = strip_advice_comments(LEAK_RE.sub("", code))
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
    """The published tool text, verbatim, in Ember's agent-input layout. params None means the
    source publishes no parameter list (not "no parameters"), so that section is left out."""
    lines = [f"MCP tool: {tool['tool_name']}", f"Description: {tool['description'].strip()}"]
    if "params" in tool and tool["params"] is None:
        return "\n".join(lines)
    lines.append("Parameters:")
    for p in tool.get("params") or []:
        desc = (p.get("description") or "").strip()
        lines.append(f"- {p['name']}: {desc}" if desc else f"- {p['name']}")
    if not tool.get("params"):
        lines.append("(none)")
    return "\n".join(lines)


MCP_LARGE_SERVER = 50  # tools; above this a server's tools are split individually


def mcp_split(repo: str, tool_name: str) -> str:
    """Deterministic ~80/10/10 split from a hash of the given key (stable across runs)."""
    import hashlib
    b = int(hashlib.sha256(f"{repo}\x00{tool_name}".encode("utf-8")).hexdigest(), 16) % 10
    return "test" if b == 9 else "val" if b == 8 else "train"


def mcp_server(tool: dict) -> str:
    """The MCP server a tool belongs to: repo + its server folder (src/<x> or servers/<x>), so tools
    written by the same people for the same server are grouped."""
    parts = (tool.get("path") or "").replace("\\", "/").split("/")
    folder = "/".join(parts[:2]) if len(parts) > 2 and parts[0] in ("src", "servers", "packages") else parts[0]
    return f"{tool.get('repo', '')}/{folder}"


def mcp_group_split(tool: dict, server_sizes: dict[str, int]) -> str:
    """Fair test: a server's tools stay together in ONE split (sibling descriptions are written in the
    same style, so splitting them would let the test set resemble training). Only very large servers
    (more than MCP_LARGE_SERVER tools) are split per tool, so one server can't fill a whole split."""
    server = mcp_server(tool)
    if server_sizes.get(server, 0) > MCP_LARGE_SERVER:
        return mcp_split(server, tool.get("tool_name", ""))
    return mcp_split(server, "")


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
    from collections import Counter
    server_sizes = Counter(mcp_server(t) for t in tools)
    seen: set[str] = set()
    out: dict[str, list] = {"train": [], "val": [], "test": []}
    for tool in tools:
        ex = mcp_tools_row(tool)
        if ex is None or (key := _norm_key(ex["input"])) in seen:
            continue
        seen.add(key)
        out[mcp_group_split(tool, server_sizes)].append(ex)
    for split, rows in out.items():
        (out_dir / f"{split}.mcp_tools.jsonl").write_text(
            "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in rows), encoding="utf-8")
    return {split: len(rows) for split, rows in out.items()}


# --- Zenodo 13870382: "Software vulnerability detection datasets - function/method level" ------
# (Guo, Khan; MIT; "All data is collected from GitHub"). Real CSV schema (checked 2026-12-20):
# index, vul_code, is_vulnerable, programming_language, method_name, file_name, repo_url,
# repo_owner, committer, committer_date, commit_msg, cwe_id, cwe_name, cwe_description, cwe_url,
# cve_id, patch. Each row holds a vulnerable function AND a "patch" column; there is no commit
# hash. Code is flattened onto one line (newlines removed).
#
# The row's own `patch` is often a DIFFERENT function from the same fix (the column is shifted
# for most rows), so a pair is rebuilt from the patches of the same repo + CVE: the patched code
# must define the same function name as the vulnerable code, be the closest such patch by token
# overlap (at least ZENODO_MIN_OVERLAP), and each patch is used once. Rows that cannot be paired
# that way are dropped rather than guessed.

ZENODO_LANGS = ("Go", "Java", "JavaScript", "PHP", "Python", "Ruby")
ZENODO_EXT = {"Go": {"go"}, "Java": {"java"}, "JavaScript": {"js", "mjs", "cjs", "jsx"},
              "PHP": {"php", "phtml", "inc"}, "Python": {"py"}, "Ruby": {"rb"}}
# SPDX ids allowed in Ember training data. MPL, GPL family, unknown, NOASSERTION and missing are out.
PERMISSIVE_LICENSES = {"MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD",
                       "Unlicense", "CC0-1.0", "Zlib"}
ZENODO_MIN_CHARS, ZENODO_MAX_CHARS, ZENODO_MIN_OVERLAP = 40, 6000, 0.5
_ZENODO_BAD_CWE = {"NVD-CWE-OTHER", "NVD-CWE-NOINFO"}
# The name a function defines: Python/Ruby `def`, JS/PHP `function`, Go `func (recv) name`,
# otherwise the first identifier followed by "(" (Java methods, JS shorthand methods).
_ZENODO_HEADS = [re.compile(p) for p in (
    r"^\s*(?:async\s+)?def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)",
    r"^[^(]*?\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(",
    r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)",
    r"([A-Za-z_$][\w$]*)\s*\(")]
_ZENODO_TOKEN = re.compile(r"[A-Za-z_$][\w$]*|\d+|\S")
# Test files and test functions: their "vulnerable" label is about the test, not a weakness.
_ZENODO_TEST = re.compile(r"^test_|^test[A-Z]|^Test[A-Z]|_test\.\w+$|\.(?:test|spec)\.\w+$"
                          r"|_spec\.rb$|[a-z0-9]Tests?\.\w+$")
_LINE_LEAK_RE = re.compile(_LINE, re.I | re.M)
_ANY_LINE_RE = re.compile(_ANY_LINE, re.M)


def zenodo_repo(url: str) -> str | None:
    """'https://github.com/Owner/Repo' -> 'owner/repo' (lowercase), else None."""
    m = re.match(r"^https?://github\.com/([\w.-]+)/([\w.-]+?)(?:\.git)?/?$", (url or "").strip())
    return f"{m.group(1)}/{m.group(2)}".lower() if m else None


def zenodo_split(repo: str) -> str:
    """Deterministic ~80/10/10 split from a hash of the repository alone, so one project never
    lands in two splits."""
    import hashlib
    b = int(hashlib.sha256(repo.encode("utf-8")).hexdigest(), 16) % 10
    return "test" if b == 9 else "val" if b == 8 else "train"


def _zenodo_head(code: str) -> str | None:
    for pattern in _ZENODO_HEADS:
        if m := pattern.search(code[:300]):
            return m.group(1)
    return None


def _zenodo_overlap(a: str, b: str) -> float:
    from collections import Counter
    ta, tb = Counter(_ZENODO_TOKEN.findall(a)), Counter(_ZENODO_TOKEN.findall(b))
    total = sum((ta | tb).values())
    return sum((ta & tb).values()) / total if total else 0.0


def _zenodo_clean(code: str) -> str | None:
    """strip_label_comments, or None when that cannot be done safely: the dataset flattened every
    function onto one line, so a hint line comment ("# fixed ...") would run to the end of the
    function and cannot be cut out without guessing where it ended."""
    if "\n" not in code and (_LINE_LEAK_RE.search(code)
                             or any(is_advice(m.group(0)) for m in _ANY_LINE_RE.finditer(code))):
        return None
    out = strip_label_comments(code)
    return out if ZENODO_MIN_CHARS <= len(out) <= ZENODO_MAX_CHARS else None


def zenodo_pairs(rows: list[dict], language: str) -> list[tuple[dict, str, str]]:
    """Rows of one language file -> (vulnerable row, cleaned vulnerable code, cleaned patched code).

    Keeps a row only when: its CWE is a real CWE id; the file extension matches the language;
    it is not a test function; the code starts by defining the function named in method_name; and
    a patch from the same repo + CVE defines that same function, differs after cleaning, and is
    the closest one by token overlap (>= ZENODO_MIN_OVERLAP). Each patch is used at most once.
    """
    from collections import defaultdict
    groups: dict[tuple, list[dict]] = defaultdict(list)
    for row in rows:
        groups[(zenodo_repo(row.get("repo_url", "")), (row.get("cve_id") or "").strip())].append(row)
    out = []
    for (repo, _cve), group in groups.items():
        if repo is None:
            continue
        pool: dict[str, list[str]] = defaultdict(list)  # function name -> cleaned patches
        for row in group:
            patch = _zenodo_clean(row.get("patch") or "")
            if patch and (name := _zenodo_head(patch)) and patch not in pool[name]:
                pool[name].append(patch)
        used: set[str] = set()
        for row in group:
            cwe_raw = (row.get("cwe_id") or "").strip()
            if cwe_raw.upper() in _ZENODO_BAD_CWE or normalize_category(cwe_raw) is None:
                continue
            fname = row.get("file_name") or ""
            if fname.rsplit(".", 1)[-1].lower() not in ZENODO_EXT.get(language, set()):
                continue
            method = re.split(r"::|\.|#", row.get("method_name") or "")[-1]
            base = re.split(r"[\\/]", fname)[-1]
            if not method or method.lower().startswith("test") or _ZENODO_TEST.search(base):
                continue
            vul = _zenodo_clean(row.get("vul_code") or "")
            if vul is None or _zenodo_head(vul) != method:
                continue
            best, best_score = None, ZENODO_MIN_OVERLAP
            for cand in pool.get(method, []):
                if cand in used or cand == vul:
                    continue
                score = _zenodo_overlap(vul, cand)
                if score >= best_score:
                    best, best_score = cand, score
            if best is None:
                continue
            used.add(best)
            out.append((row, vul, best))
    return out


def zenodo_rows(row: dict, vul: str, patch: str, language: str, license_id: str) -> list[dict]:
    """One rebuilt pair -> an unsafe example (vulnerable function) and a safe one (patched)."""
    repo = zenodo_repo(row.get("repo_url", ""))
    cve = (row.get("cve_id") or "").strip() or "no-cve"
    src = f"zenodo13870382:{language}/{row.get('index', '?')}:{repo}@{cve}:{license_id}"
    what = (row.get("cwe_name") or "").strip() or normalize_category(row["cwe_id"])
    finding = {"category": normalize_category(row["cwe_id"]), "severity": "medium",
               "evidence": f"{what} in {row.get('method_name', '').strip()}"[:300], "fix": ""}
    header = f"Language: {language}\n"
    return [
        {"job": "code", "input": header + vul,
         "label": {"verdict": "unsafe", "findings": [finding]}, "source": src},
        {"job": "code", "input": header + patch,
         "label": {"verdict": "safe", "findings": []}, "source": src},
    ]


def fetch_repo_licenses(raw_dir: Path, repos: list[str], runner=None, pause: float = 0.2) -> dict:
    """Look up each repo's license SPDX id with `gh api` and cache it in repo_licenses.json.
    Only repos missing from the cache are asked for. A 404 is cached as "missing"."""
    import subprocess
    import time
    runner = runner or subprocess.run
    path = Path(raw_dir) / "repo_licenses.json"
    cache = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    for repo in sorted(set(repos) - set(cache)):
        p = runner(["gh", "api", f"repos/{repo}/license", "--jq", ".license.spdx_id"],
                   capture_output=True, text=True)
        if p.returncode == 0:
            cache[repo] = p.stdout.strip() or "missing"
        elif "Not Found" in p.stderr or "404" in p.stderr:
            cache[repo] = "missing"
        elif "rate limit" in p.stderr.lower():
            break
        path.write_text(json.dumps(cache, indent=1, sort_keys=True), encoding="utf-8")
        time.sleep(pause)
    path.write_text(json.dumps(cache, indent=1, sort_keys=True), encoding="utf-8")
    return cache


def _zenodo_read(path: Path) -> list[dict]:
    import csv
    csv.field_size_limit(min(sys.maxsize, 2**31 - 1))
    with open(path, encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def convert_zenodo_vuln_fn(raw_dir: Path, out_dir: Path) -> dict[str, int]:
    """Zenodo 13870382 CSVs (data_<Language>.csv) -> code-review pairs from permissively licensed
    repos only (license from repo_licenses.json; a repo not in the cache counts as unknown and is
    left out). Split by repository hash; a pair is dropped whole when either side was seen."""
    raw_dir, out_dir = Path(raw_dir), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    path = raw_dir / "repo_licenses.json"
    licenses = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    seen: set[str] = set()
    out: dict[str, list] = {"train": [], "val": [], "test": []}
    for language in ZENODO_LANGS:
        csv_path = raw_dir / f"data_{language}.csv"
        if not csv_path.exists():
            continue
        for row, vul, patch in zenodo_pairs(_zenodo_read(csv_path), language):
            repo = zenodo_repo(row["repo_url"])
            license_id = licenses.get(repo, "unknown")
            if license_id not in PERMISSIVE_LICENSES:
                continue
            pair = zenodo_rows(row, vul, patch, language, license_id)
            if any(ex["input"] in seen for ex in pair):
                continue
            seen.update(ex["input"] for ex in pair)
            out[zenodo_split(repo)].extend(pair)
    for split, rows in out.items():
        (out_dir / f"{split}.zenodo_vuln_fn.jsonl").write_text(
            "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in rows), encoding="utf-8")
    return {split: len(rows) for split, rows in out.items()}


# --- zenodo_clean: the held Zenodo pairs with a per-repo cap and a CWE <-> diff check ----------
# The held set's labels are commit-level: every function a CVE fix touched gets the CVE's CWE, even
# when that function only changed quoting, a variable name or (in minified files) nothing that
# matters. A pair is kept only when the code that differs between the vulnerable and the fixed
# function mentions something tied to the CWE (word lists below, matched on the raw changed text
# and on its sub-words, e.g. "executeQuery" -> "execute query"). CWEs without a list (CWE-20,
# CWE-200, CWE-264, ...: too broad to check from a diff) are dropped. Then near-duplicates are
# dropped and each repository keeps at most ZENODO_CAP pairs.
ZENODO_CAP = 25
_W = r"\b(?:{})\b".format
ZENODO_CWE_DIFF = {
    # "prepare" only as a call (->prepare( / .prepare(), so ImageMagickConvertPrepare does not count
    "CWE-89": _W(r"sql|bind\w*|execute|placeholders?|quote|addslashes|real escape|escape string"
                 r"|esc sql|pdo|mysqli") + r"|(?:->|\.|::)\s*prepare\s*\("
              + r"|(?-i:\b(?:SELECT|INSERT|UPDATE|DELETE|WHERE|FROM|ORDER BY)\b)",  # SQL text
    "CWE-79": _W(r"escape\w*|esc html|esc attr|htmlspecialchars|htmlentities|html|inner html"
                 r"|text content|inner text|sanitize\w*|encode\w*|strip tags|purify|dompurify|xss"
                 r"|mark safe|safe|raw|create text node|set text"),
    "CWE-22": _W(r"path\w*|realpath|abspath|normpath|basename|dirname|directory|separator"
                 r"|traversal|canonical\w*|filename|file name|resolve|chroot") + r"|\.\.",
    "CWE-78": _W(r"exec\w*|system|shell\w*|popen|subprocess|spawn|escapeshellarg|escapeshellcmd"
                 r"|passthru|proc open|command|cmd|shlex|runtime|process builder"),
    "CWE-601": _W(r"redirect\w*|url|uri|location|host|netloc|is safe url|allowed hosts|scheme"),
    "CWE-352": _W(r"csrf|xsrf|token|nonce|same site|origin|referer|referrer"),
    "CWE-330": _W(r"random|rand|urandom|secrets|crypto|secure random|mt rand|uuid|seed"),
    "CWE-326": _W(r"key|keys|bits|key size|rsa|aes|des|md5|sha\d*|cipher\w*|crypt\w*|hash\w*|tls|ssl"),
    "CWE-190": _W(r"u?int(?:8|16|32|64)|size t|overflow|max\w*|min\w*|bound\w*|checked|saturat\w*"),
    "CWE-93": _W(r"crlf|newline|header\w*") + r"|\\r|\\n",
    "CWE-444": _W(r"content length|transfer encoding|chunked|header\w*"),
}
ZENODO_CWE_DIFF["CWE-80"] = ZENODO_CWE_DIFF["CWE-79"]
_ZENODO_DIFF_RE = {k: re.compile(v, re.I) for k, v in ZENODO_CWE_DIFF.items()}


def _subwords(text: str) -> str:
    """'executeQuery($user_id)' -> 'execute query($user id)': camelCase and snake_case split."""
    return re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text).replace("_", " ").lower()


_ZENODO_COSMETIC = {'"', "'", "`", "\\", "@"}  # quote style, escapes, PHP error suppression


def zenodo_changed_text(vul: str, fixed: str, window: int = 1) -> str:
    """The raw code text of every token span that differs between the two versions (both sides),
    with `window` unchanged tokens either side (so `$sql` next to a new `cleanX($tag)` counts).
    Tokens are compared case-insensitively, and spans that only swap quote characters,
    backslashes or `@` are ignored as cosmetic."""
    import difflib
    ta, tb = list(_ZENODO_TOKEN.finditer(vul)), list(_ZENODO_TOKEN.finditer(fixed))
    sm = difflib.SequenceMatcher(None, [m.group(0).lower() for m in ta], [m.group(0).lower() for m in tb],
                                 autojunk=False)
    parts = []
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == "equal":
            continue
        if {m.group(0) for m in ta[i1:i2] + tb[j1:j2]} <= _ZENODO_COSMETIC:
            continue
        for toks, src, a, b in ((ta, vul, i1, i2), (tb, fixed, j1, j2)):
            lo, hi = max(0, a - window), min(len(toks), b + window)
            if b > a or window:
                if hi > lo:
                    parts.append(src[toks[lo].start():toks[hi - 1].end()])
    return "\n".join(parts)


def zenodo_diff_matches_cwe(cwe: str, vul: str, fixed: str) -> str | None:
    """None when the pair is kept; otherwise the reason it is dropped."""
    rule = _ZENODO_DIFF_RE.get(cwe)
    if rule is None:
        return "no diff rule for this CWE"
    changed = zenodo_changed_text(vul, fixed)
    if not changed.strip():
        return "no non-cosmetic change"
    if rule.search(changed) or rule.search(_subwords(changed)):
        return None
    return "diff does not touch the CWE"


def _zenodo_held_pairs(held_dir: Path) -> list[tuple[str, dict, dict]]:
    """(split, unsafe row, safe row) from <held>/<split>.zenodo_vuln_fn.jsonl; both rows of a pair
    share one source."""
    out = []
    for split in ("train", "val", "test"):
        path = Path(held_dir) / f"{split}.zenodo_vuln_fn.jsonl"
        if not path.exists():
            continue
        by_src: dict[str, dict] = {}
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                by_src.setdefault(r["source"], {})[r["label"]["verdict"]] = r
        out += [(split, p["unsafe"], p["safe"]) for p in by_src.values() if {"unsafe", "safe"} <= p.keys()]
    return out


def zenodo_source_parts(source: str) -> tuple[str, str]:
    """'zenodo13870382:PHP/12:owner/repo@CVE-1:MIT' -> ('PHP', 'owner/repo')."""
    _, lang_idx, rest, _lic = source.split(":", 3)
    return lang_idx.split("/")[0], rest.split("@")[0]


def zenodo_clean(pairs: list[tuple[str, dict, dict]], cap: int = ZENODO_CAP) -> tuple[list, list]:
    """-> (kept, dropped). kept: (split, unsafe, safe); dropped: (split, unsafe, safe, reason).
    The CWE check runs first, then near-duplicates (same code ignoring case and spacing) are
    dropped whole, then each repo keeps its first `cap` pairs in a stable hash order."""
    import hashlib
    from collections import defaultdict
    kept, dropped, seen = [], [], set()
    per_repo: dict[str, list] = defaultdict(list)
    order = sorted(pairs, key=lambda p: hashlib.sha256(p[1]["source"].encode("utf-8")).hexdigest())
    for split, uns, safe in order:
        code_u, code_s = (r["input"].split("\n", 1)[1] for r in (uns, safe))
        reason = zenodo_diff_matches_cwe(uns["label"]["findings"][0]["category"], code_u, code_s)
        keys = (_norm_key(code_u), _norm_key(code_s))
        if reason is None and (keys[0] in seen or keys[1] in seen):
            reason = "near-duplicate"
        if reason is None:
            seen.update(keys)
            per_repo[zenodo_source_parts(uns["source"])[1]].append((split, uns, safe))
        else:
            dropped.append((split, uns, safe, reason))
    for repo, items in per_repo.items():
        kept += items[:cap]
        dropped += [(*it, f"over the {cap}-pair cap") for it in items[cap:]]
    return kept, dropped


def convert_zenodo_clean(held_dir: Path, out_dir: Path, cap: int = ZENODO_CAP) -> dict[str, int]:
    """<held>/*.zenodo_vuln_fn.jsonl -> <out>/<split>.zenodo_clean.jsonl. Each pair keeps the split
    it already had (split by repository), so no project sits in two splits."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    kept, _ = zenodo_clean(_zenodo_held_pairs(Path(held_dir)), cap)
    out: dict[str, list] = {"train": [], "val": [], "test": []}
    for split, uns, safe in sorted(kept, key=lambda k: k[1]["source"]):
        out[split] += [uns, safe]
    for split, rows in out.items():
        (out_dir / f"{split}.zenodo_clean.jsonl").write_text(
            "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in rows), encoding="utf-8")
    return {split: len(rows) for split, rows in out.items()}


CONVERTERS = {"securecodepairs": convert_securecodepairs, "gandalf": convert_gandalf,
              "mcp_tools": convert_mcp_tools, "zenodo_vuln_fn": convert_zenodo_vuln_fn,
              "zenodo_clean": convert_zenodo_clean}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-datasets")
    p.add_argument("dataset", choices=sorted(CONVERTERS))
    p.add_argument("raw_dir")
    p.add_argument("out_dir")
    p.add_argument("--fetch-licenses", action="store_true",
                   help="zenodo_vuln_fn: look up uncached repo licenses with `gh api` first")
    a = p.parse_args(argv)
    if a.fetch_licenses and a.dataset == "zenodo_vuln_fn":
        repos = {r for lang in ZENODO_LANGS if (f := Path(a.raw_dir) / f"data_{lang}.csv").exists()
                 for row in _zenodo_read(f) if (r := zenodo_repo(row.get("repo_url", "")))}
        fetch_repo_licenses(Path(a.raw_dir), sorted(repos))
    counts = CONVERTERS[a.dataset](Path(a.raw_dir), Path(a.out_dir))
    print(json.dumps(counts))
    return 0


if __name__ == "__main__":
    sys.exit(main())
