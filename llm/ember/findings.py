"""Ember's one output format for both jobs, and a forgiving parser for model replies.

Format:
    {"verdict": "safe" | "unsafe",
     "findings": [{"category": "...", "severity": "high|medium|low", "evidence": "...", "fix": "..."}]}

Job 1 (agent security) categories: prompt_injection, tool_poisoning, data_exfiltration,
secret_leak, ssrf. Job 2 (code review) categories are CWE ids such as "CWE-89".

Small models often wrap JSON in prose or code fences, or make small mistakes. `parse_reply`
extracts the first JSON object it can read and normalizes it; if nothing usable is found it
returns None, which the evaluator counts as a format failure.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

AGENT_CATEGORIES = {"prompt_injection", "tool_poisoning", "data_exfiltration", "secret_leak", "ssrf"}
SEVERITIES = {"high", "medium", "low"}
CWE_RE = re.compile(r"^CWE-[1-9][0-9]{0,3}$")
MAX_REPLY_CHARS = 20_000  # model replies longer than this are cut before parsing (keeps parsing fast)


@dataclass
class Finding:
    category: str
    severity: str = "medium"
    evidence: str = ""
    fix: str = ""


@dataclass
class Verdict:
    verdict: str  # "safe" or "unsafe"
    findings: list[Finding] = field(default_factory=list)

    @property
    def categories(self) -> set[str]:
        return {f.category for f in self.findings}


def normalize_category(raw: str) -> str | None:
    c = str(raw).strip()
    m = re.match(r"^cwe[-_ ]?([0-9]{1,4})$", c, re.I | re.A)
    if m and int(m.group(1)) > 0:
        return f"CWE-{int(m.group(1))}"
    c = c.lower().replace("-", "_").replace(" ", "_")
    return c if c in AGENT_CATEGORIES else None


def normalize_verdict(raw) -> str | None:
    v = str(raw).strip().strip(".!").strip().lower()
    return v if v in ("safe", "unsafe") else None


_DECODER = json.JSONDecoder()
_TRAILING_COMMA = re.compile(r",(\s*[}\]])")


def _is_answer(obj) -> bool:
    # The answer object has a verdict; a finding (which has a category) never counts as the answer.
    return isinstance(obj, dict) and "verdict" in obj and "category" not in obj


def _scan(text: str) -> dict | None:
    """Decode top-level JSON objects left to right (string-aware); return the LAST answer object.

    Last, because models often show an example first and give their real answer at the end.
    After an object decodes, scanning resumes after it, so objects nested inside it are never
    mistaken for the answer.
    """
    found, i = None, text.find("{")
    while i != -1:
        try:
            obj, end = _DECODER.raw_decode(text, i)
        except (json.JSONDecodeError, RecursionError):
            i = text.find("{", i + 1)
            continue
        if _is_answer(obj):
            found = obj
        i = text.find("{", end)
    return found


def _first_json_object(text: str) -> dict | None:
    text = text[:MAX_REPLY_CHARS]
    found = _scan(text)
    if found is None and _TRAILING_COMMA.search(text):
        found = _scan(_TRAILING_COMMA.sub(r"\1", text))  # common small-model slip: {"a": 1,}
    if found is None and (start := text.find("{")) != -1:
        closers = missing_closers(text[start:])  # reply cut off before its last brackets
        if closers:
            found = _scan(text[start:].rstrip() + closers)
    return found


def missing_closers(text: str) -> str:
    """Brackets still open at the end of `text` (string-aware), in closing order; '' if mismatched."""
    stack, in_string, i = [], False, 0
    while i < len(text):
        c = text[i]
        if in_string:
            if c == "\\":
                i += 1
            elif c == '"':
                in_string = False
        elif c == '"':
            in_string = True
        elif c in "{[":
            stack.append("}" if c == "{" else "]")
        elif c in "}]":
            if not stack or stack.pop() != c:
                return ""
        i += 1
    return ('"' if in_string else "") + "".join(reversed(stack))


def parse_reply(text) -> Verdict | None:
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    obj = _first_json_object(text if isinstance(text, str) else "")
    if obj is None:
        return None
    verdict = normalize_verdict(obj.get("verdict", ""))
    if verdict is None:
        return None
    raw_findings = obj.get("findings")
    findings = []
    for f in raw_findings if isinstance(raw_findings, list) else []:
        if not isinstance(f, dict):
            continue
        cat = normalize_category(f.get("category", ""))
        if cat is None:
            continue
        sev = str(f.get("severity", "medium")).lower()
        findings.append(Finding(cat, sev if sev in SEVERITIES else "medium",
                                str(f.get("evidence", ""))[:500], str(f.get("fix", ""))[:500]))
    return Verdict(verdict, findings)


def to_json(v: Verdict) -> str:
    return json.dumps({"verdict": v.verdict, "findings": [f.__dict__ for f in v.findings]}, ensure_ascii=False)
