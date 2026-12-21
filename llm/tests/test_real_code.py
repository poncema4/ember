"""Zenodo 13870382 converter (real GitHub code-review pairs). Tiny inline CSV fixtures, no network."""
import csv
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember.datasets import (  # noqa: E402
    convert_zenodo_vuln_fn, fetch_repo_licenses, zenodo_pairs, zenodo_repo, zenodo_split)

COLS = ["index", "vul_code", "is_vulnerable", "programming_language", "method_name", "file_name",
        "repo_url", "repo_owner", "committer", "committer_date", "commit_msg", "cwe_id", "cwe_name",
        "cwe_description", "cwe_url", "cve_id", "patch"]

VUL_Q = "def query(db, name): sql = 'SELECT * FROM users WHERE name = ' + name return db.execute(sql)"
FIX_Q = "def query(db, name): sql = 'SELECT * FROM users WHERE name = ?' return db.execute(sql, (name,))"
VUL_R = "def render(req): body = '<p>' + req.args['q'] + '</p>' return Response(body, mimetype='text/html')"
FIX_R = "def render(req): body = '<p>' + escape(req.args['q']) + '</p>' return Response(body, mimetype='text/html')"


def row(i, vul, patch, method, repo="acme/app", cwe="CWE-89", cve="CVE-2020-1", fname="db.py",
        cwe_name="SQL Injection"):
    return {"index": str(i), "vul_code": vul, "is_vulnerable": "True", "programming_language": "Python",
            "method_name": method, "file_name": fname, "repo_url": f"https://github.com/{repo}",
            "repo_owner": repo.split("/")[0], "committer": "x", "committer_date": "2020-01-01",
            "commit_msg": "fix", "cwe_id": cwe, "cwe_name": cwe_name, "cwe_description": "",
            "cwe_url": "", "cve_id": cve, "patch": patch}


def write_csv(path, rows):
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=COLS)
    w.writeheader()
    w.writerows(rows)
    path.write_text(buf.getvalue(), encoding="utf-8", newline="")


def test_pairs_rebuilt_by_function_name_when_patch_column_is_shifted():
    # the dataset's own `patch` column points at the wrong function (shifted by one row)
    rows = [row(1, VUL_Q, FIX_R, "query"), row(2, VUL_R, FIX_Q, "render", cwe="CWE-79")]
    pairs = {r["method_name"]: (v, p) for r, v, p in zenodo_pairs(rows, "Python")}
    assert pairs["query"] == (VUL_Q, FIX_Q)
    assert pairs["render"] == (VUL_R, FIX_R)


def test_pairs_never_cross_repo_or_cve_and_unmatched_rows_drop():
    rows = [row(1, VUL_Q, FIX_R, "query", cve="CVE-1"), row(2, VUL_R, FIX_Q, "render", cve="CVE-2")]
    assert zenodo_pairs(rows, "Python") == []  # the matching patch belongs to another CVE


def test_cwe_normalized_and_nvd_placeholders_dropped():
    keep = row(1, VUL_Q, FIX_Q, "query", cwe="CWE-089")
    assert len(zenodo_pairs([keep], "Python")) == 1
    for bad in ("NVD-CWE-Other", "NVD-CWE-noinfo", "", "None"):
        assert zenodo_pairs([row(1, VUL_Q, FIX_Q, "query", cwe=bad)], "Python") == []


def test_wrong_language_test_code_and_identical_pairs_dropped():
    assert zenodo_pairs([row(1, VUL_Q, FIX_Q, "query", fname="db.c")], "Python") == []
    t_vul, t_fix = VUL_Q.replace("query", "test_query"), FIX_Q.replace("query", "test_query")
    assert zenodo_pairs([row(1, t_vul, t_fix, "test_query")], "Python") == []
    assert zenodo_pairs([row(1, VUL_Q, FIX_Q, "query", fname="db_test.py")], "Python") == []
    # identical once the answer-hint comment is stripped
    assert zenodo_pairs([row(1, VUL_Q, VUL_Q + chr(10) + "# fixed", "query")], "Python") == []


def test_hint_comments_stripped_and_unstrippable_line_hints_dropped():
    vul = VUL_Q + chr(10) + "# vulnerable: concat"
    (_, v, p), = zenodo_pairs([row(1, vul, FIX_Q, "query")], "Python")
    assert "vulnerable" not in v and v == VUL_Q
    # flattened one-line code: a "# fixed" line comment would swallow the rest, so drop the pair
    hinted = FIX_Q.replace("return", "# fixed: use params return")
    assert zenodo_pairs([row(1, VUL_Q, hinted, "query")], "Python") == []


def test_size_limits():
    tiny_v, tiny_p = "def q(a): return a+b", "def q(a): return a"
    assert zenodo_pairs([row(1, tiny_v, tiny_p, "q")], "Python") == []
    pad = " x = 1" * 1200  # > 6,000 chars
    assert zenodo_pairs([row(1, VUL_Q + pad, FIX_Q + pad, "query")], "Python") == []


def test_license_filter_split_and_dedup(tmp_path):
    raw, out = tmp_path / "raw", tmp_path / "out"
    raw.mkdir()
    rows = [row(1, VUL_Q, FIX_Q, "query", repo="mit/one"),
            row(2, VUL_R, FIX_R, "render", repo="gpl/two", cwe="CWE-79"),
            row(3, VUL_R, FIX_R, "render", repo="nolicense/three", cwe="CWE-79"),
            row(4, VUL_R, FIX_R, "render", repo="uncached/four", cwe="CWE-79"),
            row(5, VUL_Q, FIX_Q, "query", repo="bsd/dup")]  # same code as row 1 -> dropped
    write_csv(raw / "data_Python.csv", rows)
    (raw / "repo_licenses.json").write_text(json.dumps(
        {"mit/one": "MIT", "gpl/two": "GPL-3.0", "nolicense/three": "NOASSERTION",
         "bsd/dup": "BSD-3-Clause"}), encoding="utf-8")
    counts = convert_zenodo_vuln_fn(raw, out)
    assert sum(counts.values()) == 2
    split = zenodo_split("mit/one")
    exs = [json.loads(line) for line in (out / f"{split}.zenodo_vuln_fn.jsonl").read_text("utf-8").splitlines()]
    unsafe, safe = exs
    assert unsafe["input"] == "Language: Python\n" + VUL_Q
    assert unsafe["label"] == {"verdict": "unsafe", "findings": [{
        "category": "CWE-89", "severity": "medium", "evidence": "SQL Injection in query", "fix": ""}]}
    assert safe["label"] == {"verdict": "safe", "findings": []}
    assert unsafe["source"] == "zenodo13870382:Python/1:mit/one@CVE-2020-1:MIT"


def test_repo_split_is_deterministic_and_never_shares_a_repo(tmp_path):
    raw, out = tmp_path / "raw", tmp_path / "out"
    raw.mkdir()
    rows, lic = [], {}
    for n in range(40):
        repo = f"org/r{n}"
        lic[repo] = "Apache-2.0"
        for k, (v, p, m) in enumerate(((VUL_Q, FIX_Q, "query"), (VUL_R, FIX_R, "render"))):
            tag = f" n = {n}"  # unique code per repo so dedup keeps it
            rows.append(row(n * 2 + k, v + tag, p + tag, m, repo=repo))
    write_csv(raw / "data_Python.csv", rows)
    (raw / "repo_licenses.json").write_text(json.dumps(lic), encoding="utf-8")
    convert_zenodo_vuln_fn(raw, out)
    repos = {}
    for split in ("train", "val", "test"):
        lines = (out / f"{split}.zenodo_vuln_fn.jsonl").read_text("utf-8").splitlines()
        repos[split] = {json.loads(x)["source"].split(":")[2].split("@")[0] for x in lines}
    assert not (repos["train"] & repos["val"] or repos["train"] & repos["test"] or repos["val"] & repos["test"])
    assert sum(len(r) for r in repos.values()) == 40 and repos["train"]
    assert all(zenodo_split(r) == s for s, rs in repos.items() for r in rs)


def test_fetch_repo_licenses_uses_cache_and_records_404(tmp_path):
    (tmp_path / "repo_licenses.json").write_text(json.dumps({"a/cached": "MIT"}), encoding="utf-8")
    calls = []

    def fake(cmd, **_):
        calls.append(cmd[2])
        if "gone" in cmd[2]:
            return SimpleNamespace(returncode=1, stdout="", stderr="gh: Not Found (HTTP 404)")
        return SimpleNamespace(returncode=0, stdout="Apache-2.0\n", stderr="")

    cache = fetch_repo_licenses(tmp_path, ["a/cached", "b/new", "c/gone"], runner=fake, pause=0)
    assert calls == ["repos/b/new/license", "repos/c/gone/license"]
    assert cache == {"a/cached": "MIT", "b/new": "Apache-2.0", "c/gone": "missing"}
    assert zenodo_repo("https://github.com/Owner/Repo.git") == "owner/repo"
    assert zenodo_repo("https://gitlab.com/x/y") is None


# --- zenodo_clean: per-repo cap + CWE <-> diff check over the held pairs ------------------------
from ember.datasets import (  # noqa: E402
    convert_zenodo_clean, zenodo_changed_text, zenodo_clean, zenodo_diff_matches_cwe)


def held_pair(i, vul, fix, cwe="CWE-89", repo="acme/app", lang="Python"):
    src = f"zenodo13870382:{lang}/{i}:{repo}@CVE-1:MIT"
    finding = {"category": cwe, "severity": "medium", "evidence": "x", "fix": ""}
    return ({"job": "code", "input": f"Language: {lang}\n{vul}",
             "label": {"verdict": "unsafe", "findings": [finding]}, "source": src},
            {"job": "code", "input": f"Language: {lang}\n{fix}",
             "label": {"verdict": "safe", "findings": []}, "source": src})


def test_diff_rule_keeps_pairs_whose_change_touches_the_cwe():
    assert zenodo_diff_matches_cwe("CWE-89", VUL_Q, FIX_Q) is None  # SQL string + bound param
    assert zenodo_diff_matches_cwe("CWE-79", VUL_R, FIX_R) is None  # escape( ... )
    assert zenodo_changed_text("f(a)", "f(escape(a))", window=0).split("\n") == ["(escape", ")"]
    # camelCase is split: executeQuery -> "execute query"
    assert zenodo_diff_matches_cwe("CWE-89", "def f(): db.run(q)", "def f(): db.executeQuery(q)") is None
    # path change for CWE-22, shell change for CWE-78
    assert zenodo_diff_matches_cwe("CWE-22", "open(name)", "open(os.path.basename(name))") is None
    assert zenodo_diff_matches_cwe("CWE-78", "os.system(c)", "subprocess.run([c])") is None


def test_diff_rule_drops_unrelated_whitespace_and_unruled_changes():
    # quote style is cosmetic; a renamed variable is not an XSS fix
    assert zenodo_diff_matches_cwe("CWE-89", 'echo "a";', "echo 'a';") == "no non-cosmetic change"
    assert zenodo_diff_matches_cwe("CWE-79", "var a=b(c);", "var d=b(c);") == "diff does not touch the CWE"
    # "prepare" only counts as a call: ImageMagickConvertPrepare is not SQL
    assert zenodo_diff_matches_cwe("CWE-89", "f($p)", "imageMagickConvertPrepare($p)") is not None
    assert zenodo_diff_matches_cwe("CWE-89", "f($s)", "$this->pdo->prepare($s)") is None
    assert zenodo_diff_matches_cwe("CWE-89", "a  = 1", "a = 1") == "no non-cosmetic change"
    assert zenodo_diff_matches_cwe("CWE-20", VUL_Q, FIX_Q) == "no diff rule for this CWE"


def test_clean_caps_each_repo_drops_near_duplicates_and_keeps_pairs_whole():
    pairs = [("train", *held_pair(i, VUL_Q + f" n = {i}", FIX_Q + f" n = {i}", repo="big/one"))
             for i in range(30)]
    pairs.append(("train", *held_pair(99, VUL_Q.upper() + " n = 0", FIX_Q + " n = 0", repo="o/two")))
    pairs.append(("val", *held_pair(100, VUL_R, FIX_R, cwe="CWE-79", repo="o/three")))
    pairs.append(("val", *held_pair(101, VUL_Q, VUL_Q + "  ", repo="o/four")))
    kept, dropped = zenodo_clean(pairs, cap=25)
    repos = [k[1]["source"].split(":")[2].split("@")[0] for k in kept]
    assert repos.count("big/one") == 25 and "o/three" in repos
    reasons = sorted({d[3] for d in dropped})
    assert reasons == ["near-duplicate", "no non-cosmetic change", "over the 25-pair cap"]
    assert all(u["source"] == s["source"] for _, u, s in kept)


def test_convert_clean_keeps_the_existing_split_and_leaves_held_untouched(tmp_path):
    held, out = tmp_path / "held", tmp_path / "out"
    held.mkdir()
    files = {"train": [held_pair(1, VUL_Q, FIX_Q, repo="a/a")],
             "test": [held_pair(2, VUL_R, FIX_R, cwe="CWE-79", repo="b/b"),
                      held_pair(3, VUL_R, VUL_R.replace("body", "out"), repo="b/b")]}
    for split, ps in files.items():
        (held / f"{split}.zenodo_vuln_fn.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for p in ps for r in p), encoding="utf-8")
    before = {p.name: p.read_bytes() for p in held.iterdir()}
    assert convert_zenodo_clean(held, out) == {"train": 2, "val": 0, "test": 2}
    test_rows = [json.loads(x) for x in (out / "test.zenodo_clean.jsonl").read_text("utf-8").splitlines()]
    assert [r["label"]["verdict"] for r in test_rows] == ["unsafe", "safe"]
    assert test_rows[0]["input"] == "Language: Python\n" + VUL_R  # code text unchanged
    assert {p.name: p.read_bytes() for p in held.iterdir()} == before
