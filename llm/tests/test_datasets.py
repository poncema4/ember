import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember.datasets import convert_securecodepairs, securecodepairs_rows, strip_label_comments  # noqa: E402
from ember.evaluate import load_examples  # noqa: E402

ROW = {"id": "X1", "language": "Python", "framework": "Flask", "cwe": "CWE-089", "severity": "Critical",
       "vulnerable_code": "q = 'SELECT ' + x  # Vulnerable: string concat\nrun(q)",
       "secure_code": "run('SELECT ?', (x,))  # Secure", "root_cause": "concat", "fix": "params"}


def test_strip_label_comments_removes_answer_hints_only():
    assert strip_label_comments("a = 1  // Vulnerable\nb = 2") == "a = 1\nb = 2"
    assert strip_label_comments("x()  /* insecure */ y()") == "x() y()"
    assert strip_label_comments(r"f(x) // Secure\nreturn y") == r"f(x)\nreturn y"
    assert strip_label_comments("#include <stdio.h>\n// read input") == "#include <stdio.h>\n// read input"


def test_pair_becomes_unsafe_and_safe_examples():
    unsafe, safe = securecodepairs_rows(ROW)
    assert unsafe["label"]["verdict"] == "unsafe" and safe["label"] == {"verdict": "safe", "findings": []}
    f = unsafe["label"]["findings"][0]
    assert f["category"] == "CWE-89" and f["severity"] == "high"
    assert "Vulnerable" not in unsafe["input"] and "Secure" not in safe["input"]
    assert unsafe["input"].startswith("Language: Python (Flask)\n")
    assert securecodepairs_rows({**ROW, "cwe": "n/a"}) == []


def test_convert_keeps_splits_and_drops_cross_split_duplicates(tmp_path):
    raw = tmp_path / "raw"
    raw.mkdir()
    other = {**ROW, "id": "X2", "vulnerable_code": "eval(x)", "secure_code": "int(x)", "cwe": "CWE-95"}
    (raw / "train.jsonl").write_text(json.dumps(ROW) + "\n", encoding="utf-8")
    (raw / "validation.jsonl").write_text(json.dumps(other) + "\n", encoding="utf-8")
    (raw / "test.jsonl").write_text(json.dumps(ROW) + "\n" + json.dumps(other) + "\n", encoding="utf-8")
    counts = convert_securecodepairs(raw, tmp_path / "out")
    assert counts == {"train": 2, "val": 2, "test": 0}  # test rows already seen -> dropped
    assert len(load_examples(tmp_path / "out" / "train.securecodepairs.jsonl")) == 2
