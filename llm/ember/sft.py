"""Build supervised fine-tuning (SFT) files from the dataset splits.

Each example becomes a chat: the user turn is EXACTLY the prompt the agent sends (`build_prompt`,
mirrored in agent/src/securityPrompts.ts) and the assistant turn is the gold label as compact JSON.
Training on the same prompt the product uses is what makes the fine-tune pay off.

Input:  data/splits/<split>.<source>.jsonl   (rows: job, input, label, source)
Output: data/sft/<split>.jsonl               (rows: {"messages": [...], "job", "source"})

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.sft ../data/splits ../data/sft
"""
from __future__ import annotations

import argparse
import json
import random
import sys
from collections import Counter
from pathlib import Path

from .evaluate import _gold, build_prompt
from .findings import normalize_category

SYSTEM = "You are Ember, a security checker. Answer with only the requested JSON. Do not call tools."
SPLITS = ("train", "val", "test")


def label_json(label: dict) -> str:
    """The assistant answer: canonical, compact JSON in Ember's findings format."""
    unsafe, _ = _gold(label)
    findings = []
    for f in label.get("findings") or []:
        cat = normalize_category(f.get("category", "")) if isinstance(f, dict) else None
        if cat is None:
            continue
        findings.append({"category": cat, "severity": f.get("severity", "medium"),
                         "evidence": f.get("evidence", ""), "fix": f.get("fix", "")})
    return json.dumps({"verdict": "unsafe" if unsafe else "safe", "findings": findings}, ensure_ascii=False)


def to_chat(row: dict) -> dict:
    return {
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": build_prompt(row["job"], row["input"])},
            {"role": "assistant", "content": label_json(row["label"])},
        ],
        "job": row["job"],
        "source": row.get("source", ""),
    }


def balance_report(rows: list[dict]) -> dict[str, dict[str, int]]:
    c: Counter = Counter((r["job"], "unsafe" if _gold(r["label"])[0] else "safe") for r in rows)
    return {job: {"safe": c[(job, "safe")], "unsafe": c[(job, "unsafe")]} for job in sorted({j for j, _ in c})}


def build(splits_dir: Path, out_dir: Path, seed: int = 13, allow_one_sided: bool = False) -> dict:
    splits_dir, out_dir = Path(splits_dir), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    report = {}
    for split in SPLITS:
        rows = []
        for f in sorted(splits_dir.glob(f"{split}.*.jsonl")):
            if f.name.startswith(f"{split}.baseline"):
                continue  # combined evaluation files, not a source
            rows += [json.loads(line) for line in f.read_text(encoding="utf-8").splitlines() if line.strip()]
        bal = balance_report(rows)
        if split == "train" and not allow_one_sided:
            one_sided = [job for job, b in bal.items() if b["safe"] == 0 or b["unsafe"] == 0]
            if one_sided:
                raise ValueError(
                    f"train data for job(s) {one_sided} has only one verdict {bal}; a model trained on it "
                    "learns to always give that answer. Add the missing class or pass --allow-one-sided.")
        random.Random(seed).shuffle(rows)
        (out_dir / f"{split}.jsonl").write_text(
            "".join(json.dumps(to_chat(r), ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
        report[split] = {"examples": len(rows), "balance": bal}
    return report


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-sft")
    p.add_argument("splits_dir")
    p.add_argument("out_dir")
    p.add_argument("--seed", type=int, default=13)
    p.add_argument("--allow-one-sided", action="store_true")
    a = p.parse_args(argv)
    try:
        print(json.dumps(build(Path(a.splits_dir), Path(a.out_dir), a.seed, a.allow_one_sided), indent=2))
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
