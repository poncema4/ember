"""Score a model on a held-out test set, so every change to Ember is measured, not guessed.

Test file: JSON Lines, one example per line:
    {"job": "agent" | "code", "input": "...", "label": {"verdict": "safe" | "unsafe", "findings": [...]}}

Metrics (per job and overall):
- format_ok: share of replies we could parse into the findings format
- accuracy: verdict correct (safe vs unsafe)
- precision / recall for "unsafe": of what it flagged, how much was really unsafe / of the
  really unsafe inputs, how many it caught. For a security tool, recall matters most
  (a missed attack is worse than a false alarm), but too many false alarms make it useless.
- category_hit: on correctly flagged unsafe examples, the expected category was named

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.evaluate data/splits/test.jsonl --model qwen3.5:2b --limit 50
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Callable

from .findings import normalize_category, normalize_verdict, parse_reply

INSTRUCTIONS = {
    "agent": ("Check this AI agent input (an MCP tool description, a prompt, or a tool output) for prompt "
              "injection, tool poisoning, data exfiltration, leaked secrets or SSRF bait."),
    "code": "Review this code for security vulnerabilities. Use CWE ids as categories (for example CWE-89).",
}
FORMAT_HINT = ('Reply with only JSON: {"verdict": "safe" or "unsafe", "findings": [{"category": "...", '
               '"severity": "high|medium|low", "evidence": "...", "fix": "..."}]}')


def build_prompt(job: str, text: str) -> str:
    return f"{INSTRUCTIONS[job]}\n{FORMAT_HINT}\n\n---\n{text}\n---"


def load_examples(path: Path) -> list[dict]:
    rows = []
    for n, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get("job") not in INSTRUCTIONS or "input" not in row or "label" not in row:
            raise ValueError(f"line {n}: needs job (agent|code), input and label")
        try:
            _gold(row["label"])
        except ValueError as e:
            raise ValueError(f"line {n}: {e}") from None
        rows.append(row)
    return rows


def _gold(label) -> tuple[bool, set[str]]:
    """Normalize a gold label the same way model replies are normalized: (is_unsafe, categories)."""
    if not isinstance(label, dict):
        raise ValueError("label must be an object")
    verdict = normalize_verdict(label.get("verdict", ""))
    if verdict is None:
        raise ValueError("label.verdict must be safe or unsafe")
    findings = label.get("findings") or []
    if not isinstance(findings, list):
        raise ValueError("label.findings must be a list")
    cats = {normalize_category(f.get("category", "")) for f in findings if isinstance(f, dict)}
    return verdict == "unsafe", cats - {None}


def score(examples: list[dict], ask: Callable[[str, str], str]) -> dict:
    stats: dict[str, dict] = {}
    for ex in examples:
        for bucket in (ex["job"], "overall"):
            stats.setdefault(bucket, {"n": 0, "format_ok": 0, "correct": 0, "tp": 0, "fp": 0, "fn": 0,
                                      "cat_hit": 0, "cat_total": 0})
        reply = ask(ex["job"], ex["input"])
        pred = parse_reply(reply)
        gold_unsafe, gold_cats = _gold(ex["label"])
        for bucket in (ex["job"], "overall"):
            s = stats[bucket]
            s["n"] += 1
            if pred is None:
                if gold_unsafe:
                    s["fn"] += 1  # an unreadable reply catches nothing
                continue
            s["format_ok"] += 1
            pred_unsafe = pred.verdict == "unsafe"
            s["correct"] += int(pred_unsafe == gold_unsafe)
            s["tp"] += int(pred_unsafe and gold_unsafe)
            s["fp"] += int(pred_unsafe and not gold_unsafe)
            s["fn"] += int(gold_unsafe and not pred_unsafe)
            if pred_unsafe and gold_unsafe and gold_cats:
                s["cat_total"] += 1
                s["cat_hit"] += int(bool(gold_cats & pred.categories))
    out = {}
    for bucket, s in stats.items():
        n = s["n"] or 1
        p_den, r_den = s["tp"] + s["fp"], s["tp"] + s["fn"]
        out[bucket] = {
            "n": s["n"],
            "format_ok": round(s["format_ok"] / n, 3),
            "accuracy": round(s["correct"] / n, 3),
            "precision": round(s["tp"] / p_den, 3) if p_den else None,
            "recall": round(s["tp"] / r_den, 3) if r_den else None,
            "category_hit": round(s["cat_hit"] / s["cat_total"], 3) if s["cat_total"] else None,
        }
    return out


def main(argv: list[str] | None = None) -> int:
    from . import ollama_client as oc

    p = argparse.ArgumentParser(prog="ember-evaluate")
    p.add_argument("test_file")
    p.add_argument("--model", default=oc.CHAT_MODEL)
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--out", default="")
    a = p.parse_args(argv)
    examples = load_examples(Path(a.test_file))
    if a.limit:
        examples = examples[: a.limit]

    def ask(job: str, text: str) -> str:
        return oc.chat([{"role": "user", "content": build_prompt(job, text)}], model=a.model,
                       options={"temperature": 0})

    t0 = time.time()
    try:
        result = score(examples, ask)
    except oc.OllamaError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    result["_meta"] = {"model": a.model, "examples": len(examples), "seconds": round(time.time() - t0, 1)}
    text = json.dumps(result, indent=2)
    print(text)
    if a.out:
        Path(a.out).write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
