"""pc/Clean-Up.ps1 in a sandbox: fake repo folders, fake caches, and FAKE ollama/gh passed by full path, so the
test can never touch the real Ollama models, GitHub or the user's caches."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32" or not shutil.which("powershell"), reason="Windows PowerShell only")

PC = Path(__file__).resolve().parents[2] / "pc"


def _sandbox(tmp_path: Path) -> dict:
    repo = tmp_path / "repo"
    (repo / "pc").mkdir(parents=True)
    for f in ("Clean-Up.ps1", "Clean-Up-Everything.cmd", "Clean-Up-Between-Sizes.cmd"):
        shutil.copy(PC / f, repo / "pc" / f)
    files = ["repo/models/build/x/a.bin", "repo/output/ember/ember.q8_0.gguf", "repo/output/pro/ember-pro.Q4_K_M.gguf",
             "repo/data/raw/d.json", "repo/.venv-pc/Lib/p.py", "repo/llm/.venv/Lib/q.py", "repo/agent/node_modules/m/i.js",
             "repo/llm/ember/keep.py", "lad/pip/Cache/c", "lad/ember/one-build-at-a-time.lock",
             "home/.cache/huggingface/hub/models--Qwen--Qwen3.5-2B/w",
             "home/.cache/huggingface/hub/kernels--kernels-community--fla/k",
             "home/.cache/huggingface/hub/models--someone--else/w", "home/Downloads/ember-main (1).zip",
             "home/Downloads/ember-main.zip", "home/Downloads/other.zip",
             "home/.cache/huggingface/xet/chunk-cache/c1", "home/.cache/huggingface/hub/.locks/models--Qwen--Qwen3.5-2B/l",
             "temp/torchinductor_Owner/k.py", "temp/WinGet/installer.exe", "temp/keep-me.txt",
             "roam/ember/keys.env", "roam/other-app/keep.txt"]
    for f in files:
        p = tmp_path / f
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x" * 1000)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    log = bin_dir / "calls.log"
    (bin_dir / "ollama.cmd").write_text(
        '@echo off\r\necho ollama %*>>"%~dp0calls.log"\r\n'
        'if "%1"=="list" (echo NAME ID SIZE MODIFIED& echo ember-pro:latest a 1 GB now& echo qwen3.5:2b b 2 GB now& echo nomic-embed-text:latest c 1 GB now& echo qwen3.5:27b d 9 GB now& echo emberx:latest e 1 GB now)\r\n',
        encoding="ascii")
    (bin_dir / "gh.cmd").write_text('@echo off\r\necho gh %*>>"%~dp0calls.log"\r\necho ember-20261221\r\n', encoding="ascii")
    # TEMP and APPDATA too: the script clears PyTorch and winget scratch in Temp and the saved keys in
    # %APPDATA%\ember, so a test must never see the real ones.
    (tmp_path / "temp").mkdir(exist_ok=True)
    env = {**os.environ, "LOCALAPPDATA": str(tmp_path / "lad"), "USERPROFILE": str(tmp_path / "home"),
           "APPDATA": str(tmp_path / "roam"),
           "TEMP": str(tmp_path / "temp"), "TMP": str(tmp_path / "temp")}
    return {"repo": repo, "bin": bin_dir, "log": log, "env": env, "tmp": tmp_path}


def _run(sb: dict, answers: str, *extra: str) -> str:
    cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(sb["repo"] / "pc" / "Clean-Up.ps1"),
           "-OllamaCmd", str(sb["bin"] / "ollama.cmd"), "-GhCmd", str(sb["bin"] / "gh.cmd"), *extra]
    r = subprocess.run(cmd, input=answers, capture_output=True, text=True, env=sb["env"], cwd=str(sb["tmp"]), timeout=120)
    return r.stdout + r.stderr


def test_one_answer_removes_everything_but_unrelated_caches(tmp_path):
    sb = _sandbox(tmp_path)
    out = _run(sb, "y\ny\nn\n\n")  # remove the not-uploaded pro anyway, free it all, keep the scripts folder
    assert "ember       built, on GitHub Releases" in out
    assert "ember-pro   built, NOT on GitHub Releases yet" in out
    for gone in ("repo/models", "repo/output", "repo/data", "repo/.venv-pc", "repo/llm/.venv", "repo/agent/node_modules",
                 "lad/pip/Cache", "lad/ember",
                 "home/.cache/huggingface/hub/models--Qwen--Qwen3.5-2B",
                 "home/.cache/huggingface/hub/kernels--kernels-community--fla"):
        assert not (tmp_path / gone).exists(), gone
    assert (tmp_path / "home/.cache/huggingface/hub/models--someone--else/w").exists()
    assert (sb["repo"] / "pc" / "Clean-Up.ps1").exists()
    assert not (tmp_path / "home/Downloads/ember-main.zip").exists() and not (tmp_path / "home/Downloads/ember-main (1).zip").exists()
    assert (tmp_path / "home/Downloads/other.zip").exists()
    for gone in ("home/.cache/huggingface/xet", "home/.cache/huggingface/hub/.locks/models--Qwen--Qwen3.5-2B",
                 "temp/torchinductor_Owner", "temp/WinGet"):
        assert not (tmp_path / gone).exists(), gone
    assert (tmp_path / "temp/keep-me.txt").exists()
    assert not (tmp_path / "roam/ember").exists(), "saved keys are removed, then the empty folder"
    assert (tmp_path / "roam/other-app/keep.txt").exists(), "other apps' settings stay"
    assert (tmp_path / "home/.cache/huggingface/hub/models--someone--else/w").exists(), "other HF models stay"
    assert (sb["repo"] / "llm" / "ember" / "keep.py").exists(), "source code is never removed"
    calls = sb["log"].read_text()
    assert "ollama rm ember-pro:latest" in calls and "ollama rm qwen3.5:2b" in calls
    for kept in ("nomic-embed-text", "qwen3.5:27b", "emberx"):
        assert f"rm {kept}" not in calls, kept


def test_keeps_a_foreign_file_in_the_keys_folder(tmp_path):
    sb = _sandbox(tmp_path)
    other = tmp_path / "roam/ember/someone-elses.json"
    other.write_text("{}")
    _run(sb, "y\ny\nn\n\n")
    assert not (tmp_path / "roam/ember/keys.env").exists()
    assert other.exists(), "only keys.env is Ember's; the folder stays when anything else is in it"


def test_no_keeps_everything(tmp_path):
    sb = _sandbox(tmp_path)
    _run(sb, "n\n\n")  # refuses to remove the not-uploaded pro
    assert (tmp_path / "repo/output/pro/ember-pro.Q4_K_M.gguf").exists()
    assert (tmp_path / "repo/data/raw/d.json").exists()
    assert "rm" not in sb["log"].read_text()


def test_between_sizes_keeps_data_and_packages(tmp_path):
    sb = _sandbox(tmp_path)
    out = _run(sb, "y\ny\n\n", "-BetweenSizes")  # remove the not-uploaded pro anyway, then free
    assert not (tmp_path / "repo/models").exists() and not (tmp_path / "repo/output").exists()
    assert not (tmp_path / "lad/pip/Cache").exists()
    assert not (tmp_path / "home/.cache/huggingface/hub/models--Qwen--Qwen3.5-2B").exists()
    assert (tmp_path / "home/.cache/huggingface/hub/models--someone--else/w").exists()
    assert (tmp_path / "repo/data/raw/d.json").exists() and (tmp_path / "repo/.venv-pc/Lib/p.py").exists()
    assert (tmp_path / "repo/llm/.venv/Lib/q.py").exists() and (tmp_path / "lad/ember").exists()
    assert (tmp_path / "roam/ember/keys.env").exists(), "between sizes keeps saved keys"
    calls = sb["log"].read_text()
    assert "ollama rm ember-pro:latest" in calls and "ollama rm qwen3.5:2b" in calls and "rm nomic" not in calls
    assert "freed" in out


def test_between_sizes_wrapper_passes_the_switch():
    cmd = (PC / "Clean-Up-Between-Sizes.cmd").read_bytes()
    assert b"-BetweenSizes" in cmd and b"\r\n" in cmd and all(c < 128 for c in cmd)


def test_refuses_while_a_build_holds_the_lock(tmp_path):
    sb = _sandbox(tmp_path)
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from ember.build_model import BuildLock

    lock = BuildLock(tmp_path / "lad/ember/one-build-at-a-time.lock")
    assert lock.acquire()
    try:
        out = _run(sb, "y\ny\ny\n\n")
    finally:
        lock.release()
    assert "An Ember build is running right now" in out
    assert (tmp_path / "repo/data/raw/d.json").exists()


def test_can_delete_its_own_folder_after_closing(tmp_path):
    import time

    sb = _sandbox(tmp_path)
    _run(sb, "y\ny\ny\n\n")  # pro anyway, free it all, delete the folder too
    for _ in range(40):  # the hidden cmd retries every ~2 s after the window closes
        if not sb["repo"].exists():
            break
        time.sleep(0.5)
    assert not sb["repo"].exists()


def _nested(tmp_path: Path, extra_in_outer: bool) -> tuple[dict, Path, Path]:
    sb = _sandbox(tmp_path)
    outer = tmp_path / "ember-main"
    inner = outer / "ember-main"
    (inner / "pc").mkdir(parents=True)
    for f in ("Clean-Up.ps1", "Clean-Up-Everything.cmd"):
        shutil.copy(PC / f, inner / "pc" / f)
    if extra_in_outer:
        (outer / "my-notes.txt").write_text("keep", encoding="utf-8")
    sb["repo"] = inner
    return sb, outer, inner


def _wait_gone(p: Path) -> bool:
    import time
    for _ in range(40):
        if not p.exists():
            return True
        time.sleep(0.5)
    return False


def test_deleting_the_folder_also_removes_the_empty_outer_zip_folder(tmp_path):
    sb, outer, inner = _nested(tmp_path, extra_in_outer=False)
    _run(sb, "y\ny\n\n")  # free it all, delete the folder too
    assert _wait_gone(inner) and _wait_gone(outer)


def test_the_outer_folder_stays_when_it_holds_anything_else(tmp_path):
    sb, outer, inner = _nested(tmp_path, extra_in_outer=True)
    _run(sb, "y\ny\n\n")
    assert _wait_gone(inner)
    assert (outer / "my-notes.txt").exists()
