import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember.evaluate import build_prompt  # noqa: E402
from ember.findings import parse_reply  # noqa: E402
from ember.sft import build, label_json, to_chat  # noqa: E402

UNSAFE = {"job": "code", "input": "eval(x)", "source": "t:1",
          "label": {"verdict": "Unsafe", "findings": [{"category": "cwe-095", "severity": "high",
                                                       "evidence": "eval of input", "fix": "parse instead"}]}}
SAFE = {"job": "code", "input": "int(x)", "source": "t:2", "label": {"verdict": "safe", "findings": []}}


def test_chat_uses_the_product_prompt_and_a_parseable_answer():
    chat = to_chat(UNSAFE)
    roles = [m["role"] for m in chat["messages"]]
    assert roles == ["system", "user", "assistant"]
    assert chat["messages"][1]["content"] == build_prompt("code", "eval(x)")
    answer = parse_reply(chat["messages"][2]["content"])  # what we train on must score as correct
    assert answer.verdict == "unsafe" and answer.categories == {"CWE-95"}
    assert json.loads(label_json(SAFE["label"])) == {"verdict": "safe", "findings": []}


def _write(dir_: Path, name: str, rows: list[dict]) -> None:
    (dir_ / name).write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")


def test_build_merges_sources_and_refuses_one_sided_training_data(tmp_path):
    splits = tmp_path / "splits"
    splits.mkdir()
    _write(splits, "train.a.jsonl", [UNSAFE])
    _write(splits, "train.b.jsonl", [SAFE])
    _write(splits, "test.a.jsonl", [UNSAFE])
    _write(splits, "test.baseline.jsonl", [UNSAFE, UNSAFE])  # combined eval file: ignored
    _write(splits, "test.ood_agent.jsonl", [SAFE, UNSAFE])  # out-of-distribution test set: ignored
    rep = build(splits, tmp_path / "sft")
    assert rep["train"]["balance"] == {"code": {"safe": 1, "unsafe": 1}}
    assert rep["test"]["examples"] == 1 and rep["val"]["examples"] == 0
    _write(splits, "train.b.jsonl", [UNSAFE])
    with pytest.raises(ValueError, match="only one verdict"):
        build(splits, tmp_path / "sft2")
    assert build(splits, tmp_path / "sft3", allow_one_sided=True)["train"]["examples"] == 2


def test_cap_per_job_balances_jobs_and_classes():
    from ember.sft import cap_per_job
    from ember.evaluate import _gold
    rows = ([{"job": "agent", "input": f"a{i}", "label": {"verdict": "unsafe" if i % 3 else "safe"}} for i in range(900)]
            + [{"job": "code", "input": f"c{i}", "label": {"verdict": "unsafe" if i % 2 else "safe"}} for i in range(200)])
    out = cap_per_job(rows, 300)
    by = {}
    for r in out:
        k = (r["job"], _gold(r["label"])[0])
        by[k] = by.get(k, 0) + 1
    assert by[("agent", True)] == 150 and by[("agent", False)] == 150
    assert by[("code", True)] == 100 and by[("code", False)] == 100  # smaller job keeps everything
