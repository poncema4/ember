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
CWE_RE = re.compile(r"^CWE-\d{1,4}$")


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
    m = re.match(r"(?i)^cwe[-_ ]?(\d{1,4})$", c)
    if m:
        return f"CWE-{int(m.group(1))}"
    c = c.lower().replace("-", "_").replace(" ", "_")
    return c if c in AGENT_CATEGORIES else None


def _first_json_object(text: str) -> dict | None:
    fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    candidates = [fenced.group(1)] if fenced else []
    start = text.find("{")
    while start != -1:
        depth = 0
        for i in range(start, len(text)):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0:
                    candidates.append(text[start:i + 1])
                    break
        start = text.find("{", start + 1)
    for c in candidates:
        try:
            obj = json.loads(c)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and "verdict" in obj:
            return obj
    return None


def parse_reply(text: str) -> Verdict | None:
    obj = _first_json_object(text or "")
    if obj is None:
        return None
    verdict = str(obj.get("verdict", "")).strip().lower()
    if verdict not in ("safe", "unsafe"):
        return None
    findings = []
    for f in obj.get("findings") or []:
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
