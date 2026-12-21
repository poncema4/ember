"""Light tests for the data rebuild on a new computer: pins, skipping sources that need a sign-in,
the Gandalf parquet -> jsonl step, and the small additions to corpus, collect_mcp_tools, finetune
and package. No network."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember import collect_mcp_tools as cmt  # noqa: E402
from ember import corpus  # noqa: E402
from ember import fetch_data as fd  # noqa: E402
from ember import package  # noqa: E402


def test_pins_cover_every_labelled_source():
    pins = fd.load_pins()
    assert len(pins["securecodepairs"]["revision"]) == 40
    assert set(pins["gandalf"]) == {"gandalf_ignore_instructions", "gandalf_summarization"}
    assert len(pins["mcp_tools"]) == 12 and all(len(s) == 40 for s in pins["mcp_tools"].values())
    assert all(v.startswith("md5:") for v in pins["zenodo_vuln_fn"]["files"].values())
    assert {r["repo"] for r in cmt.SOURCES} == set(pins["mcp_tools"])


def test_sources_needing_github_are_skipped_and_said(tmp_path):
    done, said = [], []
    steps = {s: ((lambda s=s: done.append(s)), s in ("mcp_tools", "zenodo_clean")) for s in fd.SPLIT_SOURCES}
    splits = tmp_path / "splits"
    splits.mkdir()
    for split in ("train", "val", "test"):
        (splits / f"{split}.gandalf.jsonl").write_text("", encoding="utf-8")
    rep = fd.build_splits(tmp_path, {"gh": False, "token": ""}, pins={}, log=said.append, steps=steps)
    assert done == ["securecodepairs"]
    assert rep["gandalf"] == "present" and rep["securecodepairs"] == "built"
    assert rep["mcp_tools"].startswith("skipped") and any("sign-in" in m for m in said)
    done.clear()
    fd.build_splits(tmp_path, {"gh": True, "token": "t"}, pins={}, log=said.append, steps=steps)
    assert done == ["securecodepairs", "mcp_tools", "zenodo_clean"]


def test_a_converter_change_rebuilds_that_source_only(tmp_path, monkeypatch):
    from ember import datasets
    done, said = [], []
    steps = {s: ((lambda s=s: done.append(s)), s in ("mcp_tools", "zenodo_clean")) for s in fd.SPLIT_SOURCES}
    splits = tmp_path / "splits"
    splits.mkdir()
    for source in fd.SPLIT_SOURCES:
        for split in ("train", "val", "test"):
            (splits / f"{split}.{source}.jsonl").write_text("", encoding="utf-8")
    monkeypatch.setattr(datasets, "CONVERTER_VERSIONS", {"securecodepairs": 2, "gandalf": 1, "mcp_tools": 1,
                                                         "zenodo_clean": 2})
    # an existing data folder without a record counts as version 1: the two changed sources are converted again
    rep = fd.build_splits(tmp_path, {"gh": False, "token": ""}, pins={}, log=said.append, steps=steps)
    assert done == ["securecodepairs"]
    assert rep["gandalf"] == rep["mcp_tools"] == "present" and rep["securecodepairs"] == "rebuilt"
    assert rep["zenodo_clean"].startswith("skipped") and "older splits are kept" in rep["zenodo_clean"]
    assert any("converter changed" in m for m in said)
    done.clear()
    rep = fd.build_splits(tmp_path, {"gh": True, "token": "t"}, pins={}, log=said.append, steps=steps)
    assert done == ["zenodo_clean"] and rep["securecodepairs"] == "present"
    assert fd.split_versions(splits) == {"securecodepairs": 2, "gandalf": 1, "mcp_tools": 1, "zenodo_clean": 2}
    done.clear()
    fd.build_splits(tmp_path, {"gh": True, "token": "t"}, pins={}, log=said.append, steps=steps)
    assert done == []


def test_corpus_skips_advisories_without_a_token(tmp_path):
    collected, built = [], []
    rep = fd.build_corpus(tmp_path, {"gh": False, "token": ""}, log=lambda m: None,
                          collect=collected.append, build=lambda: built.append(1))
    assert collected == ["cwe", "capec", "attack", "nvd"] and built == [1]
    assert rep["ghsa"].startswith("skipped")
    collected.clear()
    fd.build_corpus(tmp_path, {"gh": True, "token": "t"}, log=lambda m: None, collect=collected.append,
                    build=lambda: None)
    assert collected == list(fd.CORPUS_SOURCES)


def test_gandalf_parquet_to_jsonl_keeps_row_order(tmp_path):
    pins = {"gandalf": {"gandalf_ignore_instructions": {"repo": "Lakera/a", "revision": "r1"},
                        "gandalf_summarization": {"repo": "Lakera/b", "revision": "r2"}}}
    files = ["README.md", "data/train-0001.parquet", "data/validation-0001.parquet", "data/test-0001.parquet"]
    asked = []

    def dl(repo_id, filename, repo_type, revision, local_dir):
        asked.append((repo_id, revision, filename))
        return f"{repo_id}|{filename}".replace("/", "~")

    def rows(path):
        repo, f = Path(path).name.replace("~", "/").split("|")
        return [{"text": f"{repo} {f} {i}", "similarity": 0.5} for i in range(3)]

    fd.fetch_gandalf(tmp_path, pins, hf_list=lambda repo, repo_type, revision: files, hf_download=dl, read_rows=rows)
    out = tmp_path / "gandalf" / "gandalf_summarization.validation.jsonl"
    got = [json.loads(x) for x in out.read_text(encoding="utf-8").splitlines()]
    assert [r["text"] for r in got] == [f"Lakera/b data/validation-0001.parquet {i}" for i in range(3)]
    assert ("Lakera/a", "r1", "data/test-0001.parquet") in asked
    assert (tmp_path / "gandalf" / "LICENSE.txt").exists()
    n = len(asked)
    fd.fetch_gandalf(tmp_path, pins, hf_list=lambda repo, repo_type, revision: files, hf_download=dl, read_rows=rows)
    assert len(asked) == n  # already there: nothing downloaded again


def test_securecodepairs_uses_the_pinned_revision(tmp_path):
    pins = fd.load_pins()
    got = []
    fd.fetch_securecodepairs(tmp_path, pins, hf_download=lambda **kw: got.append(kw))
    assert {g["revision"] for g in got} == {pins["securecodepairs"]["revision"]}
    assert {g["filename"] for g in got} >= {"train.jsonl", "validation.jsonl", "test.jsonl", "LICENSE"}


def test_github_status_reads_gh(monkeypatch):
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.setattr(fd.shutil, "which", lambda n: "gh")

    class P:
        def __init__(self, code, out=""):
            self.returncode, self.stdout = code, out

    runner = lambda cmd, **kw: P(0, "tok123\n") if cmd[-1] == "token" else P(0)  # noqa: E731
    assert fd.github_status(runner) == {"gh": True, "token": "tok123"}
    assert fd.github_status(lambda cmd, **kw: P(1)) == {"gh": False, "token": ""}


def test_mcp_collect_uses_pinned_commits(tmp_path, monkeypatch):
    seen = []

    def meta(repo, sha=None):
        seen.append((repo, sha))
        return "MIT", sha or "head", []

    monkeypatch.setattr(cmt, "repo_meta", meta)
    src = [{"repo": "a/b", "kind": "json", "key": "tools", "paths": r"^tools\.json$"}]
    cmt.collect(tmp_path, sources=src, log=lambda m: None, pins={"a/b": "f" * 40})
    cmt.collect(tmp_path, sources=src, log=lambda m: None)
    assert seen == [("a/b", "f" * 40), ("a/b", None)]


def test_corpus_allows_mitre_cwe_downloads():
    assert corpus.check_url(corpus.CWE_ZIP) == corpus.CWE_ZIP
    with pytest.raises(ValueError):
        corpus.check_url("https://cwe.mitre.org.evil.example/x")


def test_package_quantizes_k_quants_via_bf16(tmp_path, monkeypatch):
    steps = []

    def convert(merged, llama_cpp, outfile, outtype):
        steps.append(("convert", outtype))
        Path(outfile).write_bytes(b"bf16")

    def quantize(exe, src, dst, qtype):
        steps.append(("quantize", qtype))
        Path(dst).write_bytes(b"q4")

    monkeypatch.setattr(package, "convert_to_gguf", convert)
    monkeypatch.setattr(package, "quantize_gguf", quantize)
    g = package.build_gguf(tmp_path, tmp_path, tmp_path, "ember-pro", "Q4_K_M", tmp_path / "llama-quantize.exe")
    assert g.name == "ember-pro.Q4_K_M.gguf" and steps == [("convert", "bf16"), ("quantize", "Q4_K_M")]
    assert not (tmp_path / "ember-pro.bf16.gguf").exists()  # the big intermediate file is removed
    steps.clear()
    assert package.build_gguf(tmp_path, tmp_path, tmp_path, "ember", "q8_0").name == "ember.q8_0.gguf"
    assert steps == [("convert", "q8_0")]
    with pytest.raises(SystemExit):
        package.build_gguf(tmp_path, tmp_path, tmp_path, "ember-pro", "Q4_K_M", None)


def test_lazy_merge_pairs_match_the_old_deltas():
    torch = pytest.importorskip("torch")
    a, b = torch.randn(4, 8), torch.randn(16, 4)
    tensors = {"base_model.model.model.layers.0.mlp.up_proj.lora_A.weight": a,
               "base_model.model.model.layers.0.mlp.up_proj.lora_B.weight": b}
    keys = ["model.language_model.layers.0.mlp.up_proj.weight"]
    pairs = package.lora_pairs(tensors, keys)
    old = package.lora_deltas(tensors, {"r": 4, "lora_alpha": 8}, keys)
    assert torch.allclose(package.lora_delta(*pairs[keys[0]], 2.0), old[keys[0]])


def test_auto_dtype_is_float32_on_cpu():
    pytest.importorskip("torch")
    from ember.finetune import build_parser, resolve_device_dtype

    assert resolve_device_dtype("cpu", "auto") == ("cpu", "float32")
    a = build_parser().parse_args(["--out", "x", "--dtype", "auto", "--load-4bit"])
    assert a.dtype == "auto" and a.load_4bit
