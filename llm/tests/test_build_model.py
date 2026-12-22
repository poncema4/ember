"""Light tests for the one-command GPU build: the size table, machine checks, stage commands,
idempotent reruns and the report. Nothing is downloaded or trained."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember import build_model as bm  # noqa: E402
from ember.finetune import fmt_duration  # noqa: E402


def test_size_table_matches_the_spec():
    assert {k: s.hf_id for k, s in bm.SIZES.items()} == {
        "mini": "Qwen/Qwen3.5-0.8B", "ember": "Qwen/Qwen3.5-2B", "pro": "Qwen/Qwen3.5-4B", "max": "Qwen/Qwen3.5-9B"}
    assert {k: s.name for k, s in bm.SIZES.items()} == {
        "mini": "ember-mini", "ember": "ember", "pro": "ember-pro", "max": "ember-max"}
    assert [bm.SIZES[k].quant for k in ("mini", "ember", "pro", "max")] == ["q8_0", "q8_0", "Q4_K_M", "Q4_K_M"]
    assert bm.SIZES["max"].load_4bit and not bm.SIZES["pro"].load_4bit
    for s in bm.SIZES.values():
        assert s.batch * s.accum == 16  # the same 16,384 tokens per optimizer step for every size


def test_quick_and_full_modes():
    assert bm.plan("mini", "quick")["token_budget"] == 2_000_000
    assert all(bm.plan(k, "quick")["token_budget"] == 10_000_000 for k in ("ember", "pro", "max"))
    assert all(bm.plan(k, "full")["token_budget"] == 0 for k in bm.SIZES)  # 0 = the whole corpus
    for mode in ("quick", "full"):
        per_job = [bm.plan(k, mode)["max_per_job"] for k in ("mini", "ember", "pro", "max")]
        assert per_job == sorted(per_job)  # bigger size = more fine-tuning data
    for k in bm.SIZES:
        assert bm.plan(k, "full")["epochs"] > bm.plan(k, "quick")["epochs"]
        assert bm.plan(k, "full")["max_per_job"] >= bm.plan(k, "quick")["max_per_job"]


def test_estimates_grow_with_size_and_mode():
    quick = [bm.estimate(k, "quick")["pretrain"] for k in ("ember", "pro", "max")]
    assert quick == sorted(quick)
    assert bm.estimate("ember", "full")["pretrain"] > bm.estimate("ember", "quick")["pretrain"]
    assert bm.estimate("ember", "quick", data_ready=True)["data"] == 0
    table = bm.estimate_table()
    assert table.count("\n") == 1 + 8 and "| max | full |" in table


def test_fmt_duration():
    assert fmt_duration(45) == "45 s"
    assert fmt_duration(12 * 60) == "12 min"
    assert fmt_duration(3 * 3600 + 5 * 60) == "3 h 05 min"


GPU16 = {"cuda": True, "name": "RTX 5070 Ti", "vram_gb": 15.9, "bf16": True}


def test_machine_checks():
    p, w, q = bm.check_machine("max", GPU16, (32, 20), 500)
    assert not p and q  # max always trains with a 4-bit base
    p, w, q = bm.check_machine("pro", {**GPU16, "vram_gb": 10}, (32, 20), 500)
    assert not p and q and any("4-bit" in x for x in w)  # falls back to QLoRA
    p, _, _ = bm.check_machine("max", {**GPU16, "vram_gb": 8}, (32, 20), 500)
    assert p
    p, _, _ = bm.check_machine("ember", {"cuda": False, "why": "no CUDA"}, (32, 20), 500)
    assert p and "NVIDIA" in p[0]
    p, w, _ = bm.check_machine("ember", {"cuda": False, "why": "no CUDA"}, (32, 20), 500, allow_cpu=True)
    assert not p and w
    p, _, _ = bm.check_machine("max", GPU16, (32, 20), 50)
    assert p and "disk" in p[0]


class FakeRunner:
    def __init__(self):
        self.cmds = []
        self.fail_on = None  # a substring: any command containing it returns 1

    def __call__(self, cmd, cwd):
        self.cmds.append(cmd)
        return 1 if self.fail_on and any(self.fail_on in str(c) for c in cmd) else 0


def make_builder(tmp_path, size="max", mode="quick"):
    r = FakeRunner()
    b = bm.Builder(size, mode, tmp_path / "out", build_root=tmp_path / "build", data=tmp_path / "data", runner=r)
    b.gpu = {"cuda": True}
    return b, r


def test_stage_commands_carry_the_size_settings(tmp_path):
    b, r = make_builder(tmp_path, "max")
    b.stage_pretrain()
    b.stage_sft()
    b.stage_finetune()
    pre, sft, ft = r.cmds
    assert pre[1:3] == ["-m", "ember.pretrain"] and "--merge" in pre and "--load-4bit" in pre
    assert pre[pre.index("--token-budget") + 1] == "10000000"
    assert pre[pre.index("--batch-size") + 1] == "1" and pre[pre.index("--grad-accum") + 1] == "16"
    assert sft[1:3] == ["-m", "ember.sft"] and sft[sft.index("--max-per-job") + 1] == "1000"
    assert ft[1:3] == ["-m", "ember.finetune"] and "--load-4bit" in ft
    assert ft[ft.index("--base") + 1].endswith("merged") and ft[ft.index("--epochs") + 1] == "1"
    assert ft[ft.index("--dtype") + 1] == "auto"

    b2, r2 = make_builder(tmp_path / "e", "ember", "full")
    b2.stage_pretrain()
    assert "--load-4bit" not in r2.cmds[0] and r2.cmds[0][r2.cmds[0].index("--token-budget") + 1] == "0"


def test_a_failed_step_stops_with_a_plain_message(tmp_path):
    b, _ = make_builder(tmp_path)
    b.runner = lambda cmd, cwd: 3
    with pytest.raises(SystemExit, match="run again"):
        b.stage_sft()
    assert not b.done("sft")


def test_rerun_skips_finished_stages(tmp_path, monkeypatch):
    calls = []

    def fake(stage):
        def f(self):
            calls.append(stage)
            if stage != "check":
                self.mark(stage)
        return f

    for stage in bm.STAGES:
        monkeypatch.setattr(bm.Builder, f"stage_{stage}", fake(stage))
    b, _ = make_builder(tmp_path)
    b.build()
    assert calls == bm.STAGES
    calls.clear()
    make_builder(tmp_path)[0].build()  # a new run with the same folders
    assert calls == ["check"]  # only the machine check runs again
    calls.clear()
    make_builder(tmp_path)[0].build(restart=True)
    assert calls == bm.STAGES


def test_newer_data_rules_refresh_the_data_and_what_was_trained_on_it(tmp_path, monkeypatch):
    calls = []

    def fake(stage):
        def f(self):
            calls.append(stage)
            if stage != "check":
                self.mark(stage)
        return f

    for stage in bm.STAGES:
        monkeypatch.setattr(bm.Builder, f"stage_{stage}", fake(stage))
    make_builder(tmp_path)[0].build()
    assert make_builder(tmp_path)[0].state["done"]["data"]["versions"] == bm.data_versions()
    calls.clear()
    real = bm.data_versions()
    # the owner updates the code: a data converter is newer than the one that made this build's data
    monkeypatch.setattr(bm, "data_versions", lambda: {**real, "converters": {**real["converters"], "securecodepairs": 99}})
    make_builder(tmp_path)[0].build()
    assert calls == ["check", "data", "sft", "finetune", "package", "evaluate", "output"]  # base, pretrain, tools kept
    calls.clear()
    make_builder(tmp_path)[0].build()
    assert calls == ["check"]  # refreshed once, then done
    calls.clear()
    monkeypatch.setattr(bm, "data_versions", lambda: {**real, "corpus": 99})
    make_builder(tmp_path)[0].build()
    assert calls[1:] == ["data", "pretrain", "sft", "finetune", "package", "evaluate", "output"]
    # a build from before versions were recorded counts as older data
    b = make_builder(tmp_path)[0]
    del b.state["done"]["data"]["versions"]
    assert b.refresh_for_new_data() == ["labelled examples", "pre-training corpus"]


def test_data_stage_stops_early_without_safe_agent_examples(tmp_path, monkeypatch):
    b, _ = make_builder(tmp_path)
    monkeypatch.setattr(bm, "github_status", lambda: {"gh": False, "token": ""})
    monkeypatch.setattr(bm, "build_splits", lambda data, gh, log: {
        "securecodepairs": "built", "gandalf": "built", "mcp_tools": "skipped: needs GitHub sign-in",
        "zenodo_clean": "skipped: needs GitHub sign-in"})
    monkeypatch.setattr(bm, "corpus_present", lambda p: True)
    with pytest.raises(SystemExit, match="gh auth login"):
        b.stage_data()
    assert not b.done("data")


def test_test_file_uses_every_source_but_not_the_old_combined_file(tmp_path):
    b, _ = make_builder(tmp_path)
    splits = tmp_path / "data" / "splits"
    splits.mkdir(parents=True)
    (splits / "test.a.jsonl").write_text('{"x": 1}\n', encoding="utf-8")
    (splits / "test.b.jsonl").write_text('{"x": 2}\n', encoding="utf-8")
    (splits / "test.baseline.jsonl").write_text('{"x": 1}\n{"x": 2}\n', encoding="utf-8")
    (splits / "test.ood_agent.jsonl").write_text('{"x": 7}\n', encoding="utf-8")  # scored on its own
    (splits / "train.a.jsonl").write_text('{"x": 9}\n', encoding="utf-8")
    assert b.test_file().read_text(encoding="utf-8").splitlines() == ['{"x": 1}', '{"x": 2}']


def _metrics(acc):
    return {"n": 10, "format_ok": 1.0, "accuracy": acc, "precision": 0.5, "recall": None, "category_hit": 0.25}


def test_verdict_says_plainly_when_ember_is_not_better():
    res = {"qwen3.5:2b": {"overall": _metrics(0.6)}, "ember": {"overall": _metrics(0.55)}}
    v = bm.verdict(res, "qwen3.5:2b", "ember")
    assert not v["better"] and "does NOT score better" in v["text"]
    res["ember"]["overall"]["accuracy"] = 0.7
    assert bm.verdict(res, "qwen3.5:2b", "ember")["better"]


def test_score_table_and_report(tmp_path):
    b, _ = make_builder(tmp_path, "ember")
    res = {"qwen3.5:2b": {"code": _metrics(0.5), "overall": _metrics(0.5)},
           "ember": {"code": _metrics(0.8), "overall": _metrics(0.8)}}
    scores = {"examples": 10, "base": "qwen3.5:2b", "ember": "ember", "results": res,
              "verdict": bm.verdict(res, "qwen3.5:2b", "ember")}
    table = bm.score_table(scores)
    assert "| qwen3.5:2b | Code review | 10 | 100% | 50% | - | 50% | 25% |" in table
    (b.dir / "scores.json").write_text(json.dumps(scores), encoding="utf-8")
    (b.pretrain_dir).mkdir(parents=True)
    (b.pretrain_dir / "train_log.jsonl").write_text("\n".join(json.dumps(r) for r in [
        {"event": "eval", "step": 0, "val_loss": 2.5}, {"event": "eval", "step": 9, "val_loss": 2.1},
        {"event": "done", "tokens": 163840, "seconds": 600}]), encoding="utf-8")
    text = b.report({"built": "2026-12-22T10:00:00", "quant": "Q8_0"})
    assert "2.500 to 2.100" in text and "163,840 tokens" in text and "more often than plain `qwen3.5:2b`" in text
    # the same sections, in the same order, for every size
    heads = [l for l in text.splitlines() if l.startswith("#")]
    assert heads == ["# Ember (2B), 2026-12-22", "## Run it", "## Scores on 10 held-out tests", "## How it was built",
                     "## Notes", "## Files"]
    assert "py -3 -m ember.fetch_release --size ember" in text
    assert "python3 -m ember.fetch_release --size ember" in text


def test_published_logs_and_scores_carry_no_local_paths(tmp_path):
    root = str(bm.ROOT)
    log = json.dumps({"event": "start", "args": {"data": root + "\\data\\sft-ember", "lr": 0.0002}, "base": root + "/models/hf/x"})
    out = bm.repo_relative_jsonl(log + "\nnot json\n")
    rec = json.loads(out.strip())
    assert rec["args"]["data"] == "data/sft-ember" and rec["base"] == "models/hf/x" and rec["args"]["lr"] == 0.0002
    assert root not in out


def test_package_and_output_without_ollama(tmp_path, monkeypatch):
    b, r = make_builder(tmp_path, "pro")
    b.mark("tools", llama_cpp=str(tmp_path / "llama.cpp"), quantize=str(tmp_path / "llama-quantize.exe"))
    monkeypatch.setattr(bm.Builder, "ollama_ok", lambda self: False)
    b.package_dir.mkdir(parents=True)
    (b.package_dir / "ember-pro.Q4_K_M.gguf").write_bytes(b"gguf")
    (b.package_dir / "Modelfile").write_text("FROM ./ember-pro.Q4_K_M.gguf\n", encoding="utf-8")
    b.stage_package()
    cmd = r.cmds[-1]
    assert cmd[cmd.index("--outtype") + 1] == "Q4_K_M" and "--llama-quantize" in cmd and "--skip-create" in cmd
    b.stage_evaluate()  # no Ollama: skipped, not marked done
    assert not b.done("evaluate")
    b.stage_output()
    out = tmp_path / "out"
    assert (out / "ember-pro.Q4_K_M.gguf").read_bytes() == b"gguf" and (out / "Modelfile").exists()
    assert "Not scored" in (out / "report.md").read_text(encoding="utf-8")
    assert json.loads((out / "build_info.json").read_text())["quant"] == "Q4_K_M"
    assert not b.done("output")  # written again once scores exist


def test_without_llama_quantize_pro_falls_back_to_q8(tmp_path):
    b, _ = make_builder(tmp_path, "pro")
    b.mark("tools", llama_cpp="x", quantize="")
    assert b.outtype == "q8_0"
    b.mark("tools", llama_cpp="x", quantize="llama-quantize.exe")
    assert b.outtype == "Q4_K_M"


def test_missing_shards_catches_a_partial_download(tmp_path):
    d = tmp_path / "base"
    d.mkdir()
    assert bm.missing_shards(d) == ["config.json"]
    (d / "config.json").write_text("{}", encoding="utf-8")
    (d / "model.safetensors.index.json").write_text(json.dumps({"weight_map": {
        "a": "model-00001-of-00002.safetensors", "b": "model-00002-of-00002.safetensors"}}), encoding="utf-8")
    (d / "model-00001-of-00002.safetensors").write_bytes(b"x")
    assert bm.missing_shards(d) == ["model-00002-of-00002.safetensors"]
    (d / "model-00002-of-00002.safetensors").write_bytes(b"x")
    assert bm.missing_shards(d) == []


def test_base_stage_always_asks_the_hub_and_checks_shards(tmp_path, monkeypatch):
    b, _ = make_builder(tmp_path, "pro")
    calls = []
    import huggingface_hub
    monkeypatch.setattr(huggingface_hub, "snapshot_download", lambda *a, **k: calls.append(a))
    monkeypatch.setattr(bm, "missing_shards", lambda d: ["model-00002-of-00002.safetensors"])
    with pytest.raises(SystemExit, match="incomplete"):
        b.stage_base()
    assert calls and not b.done("base")
    monkeypatch.setattr(bm, "missing_shards", lambda d: [])
    b.stage_base()
    assert len(calls) == 2 and b.done("base")


def test_disk_check_is_skipped_once_the_model_is_built():
    p, _, _ = bm.check_machine("max", GPU16, (32, 20), 5, need_disk=False)
    assert not p


def test_data_stage_requires_github_before_anything_long(tmp_path, monkeypatch):
    b, _ = make_builder(tmp_path)
    called = []
    monkeypatch.setattr(bm, "github_status", lambda: {"gh": False, "token": ""})
    monkeypatch.setattr(bm, "build_splits", lambda *a, **k: called.append("splits"))
    monkeypatch.setattr(bm, "build_corpus", lambda *a, **k: called.append("corpus"))
    with pytest.raises(SystemExit, match="gh auth login"):
        b.stage_data()
    assert called == []


def test_plain_failure_hides_the_traceback_but_logs_it(tmp_path):
    log = tmp_path / "build.log"
    try:
        raise ConnectionError("Connection reset by peer")
    except ConnectionError as e:
        msg = bm.plain_failure(e, log)
    assert "network problem" in msg and "Run the same command again" in msg and "Traceback" not in msg
    assert "Traceback" in log.read_text(encoding="utf-8")


def test_build_lock_allows_one_build_at_a_time(tmp_path):
    import subprocess
    import sys
    from ember.build_model import BuildLock

    path = tmp_path / "one.lock"
    first = BuildLock(path)
    assert first.acquire()
    # Same process, second handle: refused.
    assert not BuildLock(path).acquire()
    # Another process: refused too (this is the real case, two build windows).
    code = ("import sys; from pathlib import Path; from ember.build_model import BuildLock; "
            "sys.exit(0 if BuildLock(Path(sys.argv[1])).acquire() else 7)")
    assert subprocess.run([sys.executable, "-c", code, str(path)], cwd=Path(__file__).resolve().parents[1]).returncode == 7
    first.release()
    second = BuildLock(path)
    assert second.acquire()
    second.release()


def test_build_lock_is_released_when_the_process_dies(tmp_path):
    import subprocess
    import sys
    from ember.build_model import BuildLock

    path = tmp_path / "one.lock"
    # A process takes the lock and exits without releasing it (like a closed window).
    code = "import sys; from pathlib import Path; from ember.build_model import BuildLock; BuildLock(Path(sys.argv[1])).acquire(); sys.exit(0)"
    subprocess.run([sys.executable, "-c", code, str(path)], cwd=Path(__file__).resolve().parents[1], check=True)
    lock = BuildLock(path)
    assert lock.acquire()
    lock.release()


def test_second_build_exits_with_a_clear_message(tmp_path, monkeypatch, capsys):
    from ember import build_model

    monkeypatch.setattr(build_model, "build_lock_path", lambda: tmp_path / "one.lock")
    held = build_model.BuildLock(tmp_path / "one.lock")
    assert held.acquire()
    try:
        assert build_model.main(["--size", "mini", "--output", str(tmp_path / "out")]) == 3
        assert "Another Ember build is already running" in capsys.readouterr().err
    finally:
        held.release()


def test_training_env_turns_hub_kernels_off_without_triton():
    from ember.build_model import training_env

    env = training_env({"PATH": "x"}, triton_present=False)
    assert env["USE_HUB_KERNELS"] == "NO" and env["PYTHONUNBUFFERED"] == "1" and env["PATH"] == "x"
    assert "USE_HUB_KERNELS" not in training_env({}, triton_present=True)
    # the user's own setting wins
    assert training_env({"USE_HUB_KERNELS": "YES"}, triton_present=False)["USE_HUB_KERNELS"] == "YES"


def test_transformers_honours_use_hub_kernels_no(monkeypatch):
    # The switch we rely on: with USE_HUB_KERNELS=NO transformers never fetches a hub kernel.
    monkeypatch.setenv("USE_HUB_KERNELS", "NO")
    from transformers.integrations import hub_kernels

    assert hub_kernels._kernels_enabled() is False


def _check_env(monkeypatch, free_gb):
    monkeypatch.setattr(bm, "gpu_info", lambda: {"cuda": True, "name": "RTX", "vram_gb": 16, "bf16": True,
                                                 "torch": "x", "cuda_version": "13.5"})
    monkeypatch.setattr(bm, "ram_gb", lambda: (32.0, 20.0))
    monkeypatch.setattr(bm.shutil, "disk_usage", lambda p: type("U", (), {"free": free_gb * 2**30})())


def test_resumed_build_counts_the_space_it_already_uses(tmp_path, monkeypatch):
    b, r = make_builder(tmp_path, "max")
    _check_env(monkeypatch, free_gb=79)
    monkeypatch.setattr(bm, "dir_size_gb", lambda p: 18.0 if p in (b.base_dir, b.pretrain_dir) else 0.0)
    b.stage_check()  # 79 free + 36 already written >= 110 needed: not refused
    assert any("-c" in c for c in r.cmds), "the 4-bit GPU check ran for max"


def test_fresh_build_without_space_is_still_refused(tmp_path, monkeypatch):
    b, _ = make_builder(tmp_path, "max")
    _check_env(monkeypatch, free_gb=79)
    monkeypatch.setattr(bm, "dir_size_gb", lambda p: 0.0)
    with pytest.raises(SystemExit, match="110 GB"):
        b.stage_check()


def test_failed_4bit_check_stops_early_with_a_plain_message(tmp_path, monkeypatch):
    b, r = make_builder(tmp_path, "max")
    _check_env(monkeypatch, free_gb=500)
    monkeypatch.setattr(bm, "dir_size_gb", lambda p: 0.0)
    r.fail_on = "bitsandbytes"
    with pytest.raises(SystemExit, match="4-bit training does not work"):
        b.stage_check()


def test_no_4bit_check_for_sizes_without_4bit(tmp_path, monkeypatch):
    b, r = make_builder(tmp_path, "pro")
    _check_env(monkeypatch, free_gb=500)
    monkeypatch.setattr(bm, "dir_size_gb", lambda p: 0.0)
    b.stage_check()
    assert r.cmds == []


def test_package_records_the_file_this_run_wrote_not_a_leftover(tmp_path, monkeypatch):
    b, _ = make_builder(tmp_path, "pro")
    b.mark("tools", llama_cpp=str(tmp_path / "llama.cpp"), quantize=str(tmp_path / "llama-quantize.exe"))
    monkeypatch.setattr(bm.Builder, "ollama_ok", lambda self: False)
    b.package_dir.mkdir(parents=True)
    (b.package_dir / "ember-pro.q8_0.gguf").write_bytes(b"old fallback")  # sorts first
    (b.package_dir / "ember-pro.Q4_K_M.gguf").write_bytes(b"new")
    b.stage_package()
    assert b.state["done"]["package"]["gguf"].endswith("ember-pro.Q4_K_M.gguf")


def test_a_new_corpus_deletes_the_old_pretraining_outputs(tmp_path, monkeypatch):
    b, _ = make_builder(tmp_path)
    b.mark("data")
    b.mark("pretrain")
    (b.pretrain_dir / "adapter").mkdir(parents=True)
    (b.pretrain_dir / "adapter" / "DONE").write_text("x")
    (b.pretrain_dir / "merged").mkdir()
    (b.pretrain_dir / "merged" / "MERGED").write_text("x")
    real = bm.data_versions()
    monkeypatch.setattr(bm, "data_versions", lambda: {**real, "converters": {**real["converters"], "gandalf": 99}})
    b.refresh_for_new_data()
    assert b.pretrain_dir.exists()  # only the labelled data changed: the pre-training is kept
    b.mark("data")
    monkeypatch.setattr(bm, "data_versions", lambda: {**real, "corpus": 99})
    b.refresh_for_new_data()
    assert not b.pretrain_dir.exists() and not b.done("pretrain")


def test_a_skipped_source_is_not_recorded_as_current(tmp_path, monkeypatch):
    b, _ = make_builder(tmp_path)
    monkeypatch.setattr(bm, "github_status", lambda: {"gh": False, "token": ""})
    monkeypatch.setattr(bm, "splits_present", lambda d, s: True)
    monkeypatch.setattr(bm, "build_splits", lambda data, gh, log: {
        "securecodepairs": "present", "gandalf": "present", "mcp_tools": "present",
        "zenodo_clean": "skipped: needs GitHub sign-in (gh auth login); the older splits are kept"})
    monkeypatch.setattr(bm, "corpus_present", lambda p: True)
    b.stage_data()
    assert b.state["done"]["data"]["versions"]["converters"]["zenodo_clean"] is None
    monkeypatch.setattr(bm.Builder, "github_ok", lambda self: False)
    assert b.refresh_for_new_data() == []  # still no sign-in: nothing would change, nothing is retrained
    monkeypatch.setattr(bm.Builder, "github_ok", lambda self: True)
    assert b.refresh_for_new_data() == ["labelled examples"] and not b.done("data")
