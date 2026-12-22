"""Build one Ember size from start to finish on an NVIDIA GPU computer.

    python -m ember.build_model --size {mini,ember,pro,max} [--quick | --full] [--output DIR]

Stages (each one is skipped when it is already done, so a rerun continues where it stopped):
  1 check     GPU, memory and disk
  2 data      labelled splits and the pre-training corpus (downloaded once, shared by every size)
  3 base      the Qwen3.5 base model from Hugging Face
  4 pretrain  continued pre-training on security text (LoRA; resumable checkpoints), merged into the base
  5 sft       the fine-tuning set (balanced per job; bigger sizes get more examples)
  6 finetune  LoRA fine-tune on Ember's answer format
  7 tools     llama.cpp's converter (and llama-quantize for Q4_K_M)
  8 package   merged model -> GGUF -> `ollama create <name>`
  9 evaluate  the held-out test set, Ember against the plain base model, scores.json + report.md
 10 output    .gguf + Modelfile + report into the output folder

`--plan` prints the settings and the time estimate without doing anything.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from .fetch_data import (ROOT, LLM, build_corpus, build_splits, corpus_present, github_status, load_pins,
                         splits_present, stream_download)
from .finetune import fmt_duration
from . import release_notes
from .release import PART_BYTES
from .release_notes import DISPLAY_NAMES  # noqa: F401  (release titles and reports name each size the same way)

DATA = ROOT / "data"
MODELS = ROOT / "models"


def data_versions() -> dict:
    """The data converters' and the corpus builder's versions in this code (recorded with the data stage)."""
    from .corpus import CORPUS_VERSION
    from .datasets import CONVERTER_VERSIONS

    return {"converters": dict(CONVERTER_VERSIONS), "corpus": CORPUS_VERSION}


@dataclass(frozen=True)
class Size:
    key: str
    name: str            # Ollama model name
    hf_id: str           # base checkpoint (Apache-2.0, checked on the Hugging Face API 2026-12-21)
    ollama_base: str     # the same base model in Ollama's library, for the comparison
    params_b: float      # whole checkpoint, billions (includes the vision tower, which is not trained)
    download_gb: float
    quant: str           # GGUF type
    batch: int           # blocks per forward pass in pre-training
    accum: int           # forward passes per optimizer step (batch x accum = 16 blocks = 16,384 tokens)
    load_4bit: bool      # QLoRA
    min_vram_gb: int
    disk_gb: int         # free disk needed for this size (models, merges, GGUF); data adds ~4 GB once
    pretrain_tps: int    # assumed pre-training tokens/s on an RTX 5070 Ti 16 GB (measured speeds: docs/TRAINING.md)
    sft_tps: int         # assumed fine-tuning tokens/s (one example per pass, so slower)


SIZES = {
    "mini": Size("mini", "ember-mini", "Qwen/Qwen3.5-0.8B", "qwen3.5:0.8b", 0.87, 1.8, "q8_0",
                 8, 2, False, 6, 15, 2500, 800),
    "ember": Size("ember", "ember", "Qwen/Qwen3.5-2B", "qwen3.5:2b", 2.27, 4.6, "q8_0",
                  4, 4, False, 8, 30, 1500, 500),
    "pro": Size("pro", "ember-pro", "Qwen/Qwen3.5-4B", "qwen3.5:4b", 4.66, 9.4, "Q4_K_M",
                2, 8, False, 12, 60, 700, 250),
    "max": Size("max", "ember-max", "Qwen/Qwen3.5-9B", "qwen3.5:9b", 9.65, 19.4, "Q4_K_M",
                1, 16, True, 12, 110, 200, 80),
}

# Per size and mode: pre-training token budget (0 = the whole corpus), SFT examples per job
# (--max-per-job, balanced safe/unsafe), fine-tune epochs.
MODES = {
    "quick": {"mini": (2_000_000, 400, 3), "ember": (10_000_000, 600, 2),
              "pro": (10_000_000, 800, 2), "max": (10_000_000, 1000, 1)},
    "full": {"mini": (0, 1000, 4), "ember": (0, 1400, 3), "pro": (0, 1800, 3), "max": (0, 1800, 2)},
}
CORPUS_TOKENS = 71_600_000      # the corpus built 2026-12-20 (chars / 4)
TRAIN_PER_JOB = {"code": 656, "agent": 1854}  # training examples available per job (2026-12-21 splits)
SFT_TOKENS_PER_EXAMPLE = 500    # prompt + answer, rough average
TEST_EXAMPLES = 333             # held-out test examples (both jobs), for the time estimates
NEED_GITHUB = ("GitHub sign-in is needed: the safe agent-security examples (real MCP tool descriptions) are read "
               "through the GitHub CLI, and a model trained on attacks only learns to call everything unsafe. "
               "Run `gh auth login` (free account; it opens the browser), then run the same command again. "
               "Everything downloaded so far is kept.")
STAGES = ["check", "data", "base", "pretrain", "sft", "finetune", "tools", "package", "evaluate", "output"]


# ----------------------------------------------------------------------------- plan + estimates

def plan(size: str, mode: str) -> dict:
    s = SIZES[size]
    budget, per_job, epochs = MODES[mode][size]
    tokens = budget or CORPUS_TOKENS
    sft_examples = sum(min(per_job, n) for n in TRAIN_PER_JOB.values())
    return {"size": size, "mode": mode, "name": s.name, "base": s.hf_id, "ollama_base": s.ollama_base,
            "quant": s.quant, "load_4bit": s.load_4bit, "token_budget": budget, "pretrain_tokens": tokens,
            "max_per_job": per_job, "sft_examples": sft_examples, "epochs": epochs,
            "batch": s.batch, "grad_accum": s.accum, "block_size": 1024}


def estimate(size: str, mode: str, data_ready: bool = False) -> dict[str, float]:
    """Seconds per stage on an RTX 5070 Ti 16 GB / Ryzen 9 9950X3D / 32 GB, from the assumptions in
    SIZES (tokens/s); measured times are in docs/TRAINING.md. Rough: real numbers are printed while it runs."""
    s, p = SIZES[size], plan(size, mode)
    return {
        "setup": 600,                                    # venv + PyTorch + packages, first run only
        "data": 0 if data_ready else 6300,               # NVD ~60 min, GHSA 15, others + licenses 20, build 10
        "base": s.download_gb * 1024 / 40,               # ~40 MB/s
        "pretrain": p["pretrain_tokens"] / s.pretrain_tps,
        "finetune": p["sft_examples"] * p["epochs"] * SFT_TOKENS_PER_EXAMPLE / s.sft_tps,
        "package": 60 + s.params_b * 120,                # two merges, convert, quantize
        "evaluate": 2 * TEST_EXAMPLES * (0.8 + 0.25 * s.params_b) + s.download_gb * 1024 / 40 / 2,
    }


def estimate_table() -> str:
    rows = ["| Size | Mode | Pre-training tokens | SFT examples x epochs | GGUF | Pre-training | Fine-tune | "
            "Whole run (data already there) | First run (with data) |", "|---|---|---|---|---|---|---|---|---|"]
    for mode in ("quick", "full"):
        for size in SIZES:
            p, e = plan(size, mode), estimate(size, mode)
            rest = sum(v for k, v in e.items() if k not in ("data", "setup"))
            rows.append(f"| {size} | {mode} | {p['pretrain_tokens'] / 1e6:.0f} M | {p['sft_examples']} x {p['epochs']} | "
                        f"{p['quant']} | {fmt_duration(e['pretrain'])} | {fmt_duration(e['finetune'])} | "
                        f"{fmt_duration(rest)} | {fmt_duration(rest + e['data'] + e['setup'])} |")
    return "\n".join(rows)


# ----------------------------------------------------------------------------- machine checks

def ram_gb() -> tuple[float, float]:
    """(total, available) GB of RAM, without extra packages."""
    if sys.platform == "win32":
        import ctypes

        class MS(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
        m = MS()
        m.dwLength = ctypes.sizeof(MS)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return m.ullTotalPhys / 2**30, m.ullAvailPhys / 2**30
    try:
        pages, avail, size = os.sysconf("SC_PHYS_PAGES"), os.sysconf("SC_AVPHYS_PAGES"), os.sysconf("SC_PAGE_SIZE")
        return pages * size / 2**30, avail * size / 2**30
    except (ValueError, OSError, AttributeError):
        return 0.0, 0.0


def gpu_info() -> dict:
    try:
        import torch
    except ImportError:
        return {"cuda": False, "why": "PyTorch is not installed"}
    if not torch.cuda.is_available():
        return {"cuda": False, "why": f"PyTorch {torch.__version__} sees no CUDA GPU", "torch": torch.__version__}
    p = torch.cuda.get_device_properties(0)
    return {"cuda": True, "name": p.name, "vram_gb": round(p.total_memory / 2**30, 1),
            "bf16": bool(torch.cuda.is_bf16_supported()), "torch": torch.__version__,
            "cuda_version": torch.version.cuda}


def check_machine(size: str, gpu: dict, ram: tuple[float, float], disk_free_gb: float, allow_cpu: bool = False,
                  need_disk: bool = True) -> tuple[list[str], list[str], bool]:
    """(problems that stop the run, warnings, use_4bit). need_disk=False once the model is built
    (a rerun only to add it to Ollama, score it or write the output folder)."""
    s = SIZES[size]
    problems, warnings = [], []
    use_4bit = s.load_4bit
    if not gpu.get("cuda"):
        msg = f"no NVIDIA GPU usable by PyTorch ({gpu.get('why', 'unknown')})"
        (warnings if allow_cpu else problems).append(msg + ("; continuing on the CPU (very slow)" if allow_cpu else ""))
    else:
        vram = gpu["vram_gb"]
        if vram < s.min_vram_gb:
            if not use_4bit and vram >= 8:
                use_4bit = True
                warnings.append(f"{vram} GB of GPU memory is under {s.min_vram_gb} GB: training with a 4-bit base (QLoRA)")
            else:
                problems.append(f"{s.name} needs an NVIDIA GPU with at least {s.min_vram_gb} GB; this one has {vram} GB")
        if not gpu.get("bf16"):
            warnings.append("this GPU has no bfloat16 support: training in float32 (slower, more memory)")
    total, _ = ram
    if total and total < 15:
        warnings.append(f"only {total:.0f} GB of RAM; 32 GB is recommended (merging the model copies it in memory)")
    if need_disk and disk_free_gb < s.disk_gb:
        problems.append(f"needs about {s.disk_gb} GB of free disk space, {disk_free_gb:.0f} GB free")
    return problems, warnings, use_4bit


# ----------------------------------------------------------------------------- running

def repo_relative_jsonl(text: str) -> str:
    """Rewrite absolute paths under the repository inside a JSONL log as repository-relative ones."""
    root = str(ROOT).replace("\\", "/").rstrip("/") + "/"
    out = []
    for line in text.splitlines():
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue

        def fix(v):
            if isinstance(v, dict):
                return {k: fix(x) for k, x in v.items()}
            if isinstance(v, list):
                return [fix(x) for x in v]
            if isinstance(v, str):
                norm = v.replace("\\", "/")
                if norm.lower().startswith(root.lower()):
                    return norm[len(root):]
            return v
        out.append(json.dumps(fix(rec)))
    return "\n".join(out) + ("\n" if out else "")


def dir_size_gb(path: Path) -> float:
    path = Path(path)
    if not path.exists():
        return 0.0
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file()) / 2**30


def training_env(base: dict, triton_present: bool | None = None) -> dict:
    """Environment for the training subprocesses.

    Qwen3.5's linear-attention layers ask transformers for the `kernels-community/fla` hub kernel on a
    CUDA GPU. That kernel imports `triton`, which has no official Windows build, and transformers only
    falls back to its plain PyTorch path for some load errors, not for a missing module: seen live on an
    RTX 5070 Ti, pre-training stopped with "No module named 'triton'". Without triton, hub kernels are
    turned off so the PyTorch path is used (slower for those layers, same results). A user's own
    USE_HUB_KERNELS setting always wins."""
    import importlib.util

    env = {**base, "PYTHONUNBUFFERED": "1", "PYTHONUTF8": "1"}
    if triton_present is None:
        triton_present = importlib.util.find_spec("triton") is not None
    if not triton_present and "USE_HUB_KERNELS" not in base:
        env["USE_HUB_KERNELS"] = "NO"
    return env


class Builder:
    def __init__(self, size: str, mode: str, output: Path, build_root: Path = MODELS / "build",
                 data: Path = DATA, runner=None, allow_cpu: bool = False, log_file: Path | None = None):
        self.size, self.mode, self.s, self.p = size, mode, SIZES[size], plan(size, mode)
        self.output, self.data = Path(output), Path(data)
        self.dir = Path(build_root) / f"{size}-{mode}"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.state_path = self.dir / "state.json"
        self.state = json.loads(self.state_path.read_text(encoding="utf-8")) if self.state_path.exists() else {"done": {}}
        self.allow_cpu = allow_cpu
        self.runner = runner or self._run_subprocess
        self.log_path = log_file or self.dir / "build.log"
        self.use_4bit = self.s.load_4bit
        self.t0 = time.time()

    # --- logging
    def say(self, text: str = "") -> None:
        line = text
        print(line, flush=True)
        with open(self.log_path, "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def _run_subprocess(self, cmd: list[str], cwd: Path = LLM) -> int:
        """Run a step as its own process (memory is freed between stages); its output goes to the
        screen and to the log."""
        env = training_env(os.environ)
        with open(self.log_path, "a", encoding="utf-8") as logf:
            logf.write("$ " + " ".join(cmd) + "\n")
            proc = subprocess.Popen(cmd, cwd=str(cwd), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, encoding="utf-8", errors="replace", bufsize=1)
            for line in proc.stdout:
                sys.stdout.write(line)
                sys.stdout.flush()
                logf.write(line)
            return proc.wait()

    def run(self, cmd: list[str], what: str, cwd: Path = LLM) -> None:
        code = self.runner([str(c) for c in cmd], cwd)
        if code != 0:
            raise SystemExit(f"{what} failed (exit code {code}). The full log is {self.log_path}. "
                             "Fix the problem above if there is one, then run again: finished stages are kept.")

    # --- state
    def done(self, stage: str) -> bool:
        return stage in self.state["done"]

    def mark(self, stage: str, **info) -> None:
        if stage == "data":
            info.setdefault("versions", data_versions())  # which converters and corpus builder made the data
        self.state["done"][stage] = {"at": datetime.now().isoformat(timespec="seconds"), **info}
        self.state["plan"] = self.p
        self.state_path.write_text(json.dumps(self.state, indent=2), encoding="utf-8")

    # --- paths
    @property
    def base_dir(self) -> Path:
        return MODELS / "hf" / self.s.hf_id.split("/")[-1]

    @property
    def pretrain_dir(self) -> Path:
        return self.dir / "pretrain"

    @property
    def sft_dir(self) -> Path:
        return self.data / f"sft-{self.size}-{self.mode}"

    @property
    def ft_dir(self) -> Path:
        return self.dir / "finetune"

    @property
    def package_dir(self) -> Path:
        return self.dir / "package"

    # --- stages
    def stage_check(self) -> None:
        gpu = gpu_info()
        ram = ram_gb()
        free = shutil.disk_usage(ROOT).free / 2**30
        self.say(f"  GPU: {gpu.get('name', 'none')}" + (f", {gpu['vram_gb']} GB, PyTorch {gpu['torch']} CUDA "
                                                       f"{gpu['cuda_version']}" if gpu.get("cuda") else ""))
        self.say(f"  RAM: {ram[0]:.0f} GB ({ram[1]:.0f} GB free); disk: {free:.0f} GB free at {ROOT}")
        # disk_gb is the whole build's footprint; what an earlier, stopped run of this size already wrote
        # counts toward it, so a resumed build is not refused for space it already uses.
        written = sum(dir_size_gb(p) for p in (self.base_dir, self.pretrain_dir, self.ft_dir, self.package_dir))
        if written >= 1:
            self.say(f"  {written:.0f} GB of this build is already on disk (counted toward the space it needs)")
        problems, warnings, self.use_4bit = check_machine(self.size, gpu, ram, free + written, self.allow_cpu,
                                                          need_disk=not self.done("package"))
        for w in warnings:
            self.say(f"  note: {w}")
        if problems:
            raise SystemExit("cannot continue: " + "; ".join(problems))
        if self.use_4bit:
            self.say("  training with a 4-bit base (QLoRA): the frozen base sits in 4-bit NF4 so it fits the GPU")
            if gpu.get("cuda") and not self.done("finetune"):
                self.check_4bit()
        self.gpu = gpu

    def check_4bit(self) -> None:
        """A 30-second 4-bit layer forward and backward on the GPU, before any large download, so a
        bitsandbytes / CUDA library problem shows up in minute one rather than hours into training."""
        self.say("  checking 4-bit training on the GPU (bitsandbytes)...")
        code = ("import torch, bitsandbytes as bnb; "
                "l = bnb.nn.Linear4bit(64, 64, compute_dtype=torch.bfloat16, quant_type='nf4').cuda(); "
                "x = torch.randn(2, 64, device='cuda', dtype=torch.bfloat16, requires_grad=True); "
                "l(x).sum().backward(); print('  4-bit check ok')")
        if self.runner([sys.executable, "-c", code], LLM) != 0:
            raise SystemExit("4-bit training does not work on this GPU setup (bitsandbytes could not run; see the "
                             "message above). Update the NVIDIA driver and run again; if it persists, report the "
                             f"message. The log is {self.log_path}.")

    def stage_data(self) -> None:
        gh = github_status()
        splits_dir = self.data / "splits"
        if not gh["gh"] and not all(splits_present(splits_dir, s) for s in ("mcp_tools", "zenodo_clean")):
            raise SystemExit(NEED_GITHUB)
        splits = build_splits(self.data, gh, log=self.say)
        missing = [s for s, v in splits.items() if v.startswith("skipped")]
        if "mcp_tools" in missing:  # checked before the corpus, which takes over an hour the first time
            raise SystemExit(NEED_GITHUB)
        manifest = self.data / "pretrain" / "manifest.json"
        have_ghsa = manifest.exists() and "ghsa" in json.loads(manifest.read_text(encoding="utf-8")).get("sources", {})
        if corpus_present(self.data / "pretrain") and (have_ghsa or not gh["token"]):
            self.say("  pre-training corpus: already built")
            corpus = {"status": "present"}
        else:
            corpus = build_corpus(self.data, gh, log=self.say)
        versions = data_versions()
        for s in missing:  # a skipped source keeps its older splits: not recorded as current, so the
            versions["converters"][s] = None  # refresh runs once it can be built (GitHub sign-in)
        self.mark("data", splits=splits, corpus=corpus, skipped=missing, versions=versions)

    def stage_base(self) -> None:
        # Always asked: snapshot_download skips files that are already complete and finishes the rest,
        # so a download cut off between shards is completed instead of being taken for finished.
        self.say(f"  {self.s.hf_id}: checking / downloading (about {self.s.download_gb} GB; resumes if stopped)")
        from huggingface_hub import snapshot_download

        snapshot_download(self.s.hf_id, local_dir=str(self.base_dir),
                          allow_patterns=["*.json", "*.safetensors", "*.txt", "*.jinja", "LICENSE*", "*.model"])
        missing = missing_shards(self.base_dir)
        if missing:
            raise SystemExit(f"the download of {self.s.hf_id} is incomplete (missing {', '.join(missing[:3])}); "
                             "run the same command again to finish it")
        self.mark("base", path=str(self.base_dir))

    def stage_pretrain(self) -> None:
        cmd = [sys.executable, "-m", "ember.pretrain", "--base", self.base_dir, "--data", self.data / "pretrain",
               "--out", self.pretrain_dir, "--token-budget", self.p["token_budget"],
               "--block-size", self.p["block_size"], "--batch-size", self.s.batch, "--grad-accum", self.s.accum,
               "--eval-at-start", "--merge"]
        if self.use_4bit:
            cmd.append("--load-4bit")
        if not getattr(self, "gpu", {}).get("cuda") and self.allow_cpu:
            cmd += ["--device", "cpu"]
        self.run(cmd, "continued pre-training")
        self.mark("pretrain", merged=str(self.pretrain_dir / "merged"))

    def stage_sft(self) -> None:
        self.run([sys.executable, "-m", "ember.sft", self.data / "splits", self.sft_dir,
                  "--max-per-job", self.p["max_per_job"]], "building the fine-tuning set")
        self.mark("sft", path=str(self.sft_dir))

    def stage_finetune(self) -> None:
        if self.ft_dir.exists():  # an unfinished fine-tune starts over (it takes minutes to hours, not days)
            shutil.rmtree(self.ft_dir)
        cmd = [sys.executable, "-m", "ember.finetune", "--base", self.pretrain_dir / "merged", "--data", self.sft_dir,
               "--out", self.ft_dir, "--epochs", self.p["epochs"], "--max-len", 1024, "--grad-accum", 8,
               "--dtype", "auto", "--val-limit", 100, "--eval-every", 50, "--eval-at-start"]
        if self.use_4bit:
            cmd.append("--load-4bit")
        self.run(cmd, "fine-tuning")
        self.mark("finetune", adapter=str(self.ft_dir / "adapter"))

    def stage_tools(self) -> None:
        pins = load_pins()["llama_cpp"]
        llama = MODELS / "tools" / "llama.cpp"
        if not (llama / "convert_hf_to_gguf.py").exists():
            if not shutil.which("git"):
                raise SystemExit("git is needed to fetch llama.cpp's converter: https://git-scm.com/download/win")
            self.say(f"  fetching llama.cpp's converter at {pins['converter_commit'][:7]}")
            llama.mkdir(parents=True, exist_ok=True)
            for cmd in (["git", "init", "-q"],
                        ["git", "remote", "add", "origin", "https://github.com/ggml-org/llama.cpp"],
                        ["git", "sparse-checkout", "set", "--no-cone", "/convert_hf_to_gguf.py", "/gguf-py/", "/conversion/"],
                        ["git", "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", pins["converter_commit"]],
                        ["git", "checkout", "-q", "FETCH_HEAD"]):
                if cmd[1] == "remote" and (llama / ".git" / "config").exists() and \
                        "origin" in (llama / ".git" / "config").read_text(encoding="utf-8"):
                    continue
                self.run(cmd, "fetching llama.cpp", cwd=llama)
        quantize = ""
        if self.s.quant.lower() not in ("q8_0", "bf16", "f16", "f32"):
            quantize = self.find_quantize(pins)
        self.mark("tools", llama_cpp=str(llama), quantize=quantize)

    def find_quantize(self, pins: dict) -> str:
        """llama-quantize: on PATH, else the pinned llama.cpp Windows release (CPU build)."""
        on_path = shutil.which("llama-quantize")
        if on_path:
            return on_path
        if sys.platform != "win32":
            self.say("  llama-quantize not found on PATH: the model will be packaged as q8_0 instead of "
                     f"{self.s.quant}")
            return ""
        bin_dir = MODELS / "tools" / "llama-bin"
        exe = next(iter(bin_dir.rglob("llama-quantize.exe")), None) if bin_dir.exists() else None
        if exe is None:
            url = f"https://github.com/ggml-org/llama.cpp/releases/download/{pins['release']}/{pins['windows_cpu_zip']}"
            self.say(f"  downloading llama.cpp {pins['release']} tools (llama-quantize)")
            z = stream_download(url, MODELS / "tools" / pins["windows_cpu_zip"],
                                {"github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"},
                                digest="sha256:" + pins["windows_cpu_zip_sha256"], max_bytes=200 << 20)
            with zipfile.ZipFile(z) as zf:
                for m in zf.namelist():
                    if m.startswith("/") or ".." in Path(m).parts:
                        raise ValueError(f"unsafe path in {z.name}: {m}")
                zf.extractall(bin_dir)
            exe = next(iter(bin_dir.rglob("llama-quantize.exe")), None)
        if exe is None:
            self.say(f"  llama-quantize.exe not found: packaging as q8_0 instead of {self.s.quant}")
            return ""
        return str(exe)

    @property
    def outtype(self) -> str:
        q = self.s.quant
        if q.lower() == "q8_0":
            return "q8_0"
        return q if self.state["done"].get("tools", {}).get("quantize") else "q8_0"

    def ollama_ok(self) -> bool:
        if not shutil.which("ollama"):
            return False
        try:
            if subprocess.run(["ollama", "list"], capture_output=True, timeout=30).returncode == 0:
                return True
            subprocess.Popen(["ollama", "serve"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            for _ in range(20):
                time.sleep(1)
                if subprocess.run(["ollama", "list"], capture_output=True, timeout=30).returncode == 0:
                    return True
        except (OSError, subprocess.TimeoutExpired):
            pass
        return False

    def stage_package(self) -> None:
        tools = self.state["done"]["tools"]
        cmd = [sys.executable, "-m", "ember.package", "--base", self.pretrain_dir / "merged",
               "--adapter", self.ft_dir / "adapter", "--out", self.package_dir, "--llama-cpp", tools["llama_cpp"],
               "--name", self.s.name, "--outtype", self.outtype]
        if tools.get("quantize") and self.outtype != "q8_0":
            cmd += ["--llama-quantize", tools["quantize"]]
        ollama = self.ollama_ok()
        if not ollama:
            cmd.append("--skip-create")
            self.say("  Ollama is not installed or not running: writing the GGUF and Modelfile only "
                     "(install from https://ollama.com/download, then run again to add the model)")
        self.run(cmd, "packaging")
        # The exact file this run wrote (package.build_gguf names it <name>.<outtype>.gguf), not any
        # .gguf a stopped or fallback run may have left in the folder.
        gguf = self.package_dir / f"{self.s.name}.{self.outtype}.gguf"
        if not gguf.exists():
            raise SystemExit(f"packaging finished but {gguf} is missing; run again to repackage")
        self.mark("package", gguf=str(gguf), ollama=ollama)

    def test_file(self) -> Path:
        """Every held-out test example (test.<source>.jsonl; the older combined test.baseline file is
        not a source, and the out-of-distribution test.ood_* files are scored on their own), in one
        file, the same for Ember and the plain base model."""
        files = sorted(f for f in (self.data / "splits").glob("test.*.jsonl")
                       if not f.name.startswith(("test.baseline", "test.ood_")))
        out = self.dir / "test.eval.jsonl"
        out.write_text("".join(f.read_text(encoding="utf-8") for f in files), encoding="utf-8")
        return out

    def stage_evaluate(self) -> None:
        if not self.ollama_ok():
            self.say("  Ollama is not available: scoring skipped (install Ollama and run again to score)")
            return
        from . import ollama_client as oc
        from .evaluate import build_prompt, load_examples, score

        if not self.state["done"]["package"].get("ollama"):
            self.run(["ollama", "create", self.s.name, "-f", "Modelfile"], "adding the model to Ollama",
                     cwd=self.package_dir)
        test = self.test_file()
        examples = load_examples(test)
        self.say(f"  test set: {len(examples)} held-out examples from {test.name}")
        self.run(["ollama", "pull", self.s.ollama_base], f"downloading {self.s.ollama_base} for the comparison")
        results = {}
        for model in (self.s.ollama_base, self.s.name):
            t0, n = time.time(), [0]

            def ask(job: str, text: str, model=model, t0=t0, n=n) -> str:
                n[0] += 1
                if n[0] % 25 == 0:
                    per = (time.time() - t0) / n[0]
                    self.say(f"    {model}: {n[0]}/{len(examples)}  ETA {fmt_duration(per * (len(examples) - n[0]))}")
                return oc.chat([{"role": "user", "content": build_prompt(job, text)}], model=model,
                               options={"temperature": 0})

            self.say(f"  scoring {model}")
            r = score(examples, ask)
            r["_meta"] = {"model": model, "examples": len(examples), "seconds": round(time.time() - t0, 1)}
            results[model] = r
        scores = {"test_file": test.name,  # a file name, not a local path: scores.json is published
                   "examples": len(examples), "base": self.s.ollama_base,
                  "ember": self.s.name, "results": results, "verdict": verdict(results, self.s.ollama_base, self.s.name)}
        (self.dir / "scores.json").write_text(json.dumps(scores, indent=2), encoding="utf-8")
        self.say("  " + scores["verdict"]["text"])
        self.mark("evaluate", verdict=scores["verdict"])

    def stage_output(self) -> None:
        self.output.mkdir(parents=True, exist_ok=True)
        gguf = Path(self.state["done"]["package"]["gguf"])
        dest = self.output / gguf.name
        for old in self.output.glob("*.gguf"):
            if old.name != gguf.name:
                old.unlink()
        if not (dest.exists() and dest.stat().st_size == gguf.stat().st_size):
            self.say(f"  copying {gguf.name} ({gguf.stat().st_size / 2**30:.1f} GB)")
            shutil.copyfile(gguf, dest)
        shutil.copyfile(self.package_dir / "Modelfile", self.output / "Modelfile")
        if (self.dir / "scores.json").exists():
            shutil.copyfile(self.dir / "scores.json", self.output / "scores.json")
        # The training logs are published with the model; their paths are made relative to the repository.
        for src, name in ((self.pretrain_dir / "train_log.jsonl", "pretrain_log.jsonl"),
                          (self.ft_dir / "train_log.jsonl", "finetune_log.jsonl")):
            if src.exists():
                (self.output / name).write_text(repo_relative_jsonl(src.read_text(encoding="utf-8")), encoding="utf-8")
        info = {"name": self.s.name, "size": self.size, "mode": self.mode, "base": self.s.hf_id,
                "quant": self.outtype.upper() if self.outtype != "q8_0" else "Q8_0", "plan": self.p,
                "built": datetime.now().isoformat(timespec="seconds")}
        (self.output / "build_info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
        (self.output / "report.md").write_text(self.report(info), encoding="utf-8")
        if self.log_path.exists() and self.log_path.parent != self.output:
            shutil.copyfile(self.log_path, self.output / "build.log")
        if self.done("evaluate"):  # without scores the output is written again on the next run
            self.mark("output", folder=str(self.output))

    # --- report
    def report(self, info: dict) -> str:
        """report.md, which is also the GitHub release notes: the layout in release_notes.py."""
        scores = json.loads((self.dir / "scores.json").read_text(encoding="utf-8")) if (self.dir / "scores.json").exists() else None
        pre = read_log(self.pretrain_dir / "train_log.jsonl")
        ft = read_log(self.ft_dir / "train_log.jsonl")
        gguf = Path(self.state["done"].get("package", {}).get("gguf", ""))
        gguf_bytes = gguf.stat().st_size if gguf.is_file() else 0
        gpu = getattr(self, "gpu", {}) or {}
        skipped = self.state["done"].get("data", {}).get("skipped") or []
        meta = {"size": self.size, "name": self.s.name, "base": self.s.hf_id, "quant": info["quant"],
                "date": info["built"][:10], "gguf_bytes": gguf_bytes, "gguf": gguf.name if gguf.is_file() else None, "parts": max(1, -(-gguf_bytes // PART_BYTES)),
                "hardware": gpu.get("name") or "CPU", "mode": self.mode, "four_bit": bool(getattr(self, "use_4bit", False)),
                "pretrain": {"tokens": pre.get("tokens", 0), "val_first": pre.get("val_first"),
                             "val_last": pre.get("val_last"), "seconds": pre.get("seconds", 0)} if pre else None,
                "finetune": {"examples": self.p["sft_examples"], "max_per_job": self.p["max_per_job"],
                             "epochs": self.p["epochs"], "val_first": ft.get("val_first"), "val_last": ft.get("val_last"),
                             "seconds": ft.get("seconds", 0)},
                "extra_notes": [f"Labelled sources skipped for lack of a GitHub sign-in: {', '.join(skipped)}."]
                if skipped else []}
        return release_notes.notes(meta, scores)

    # --- driver
    def github_ok(self) -> bool:
        return bool(github_status().get("gh"))

    def refresh_for_new_data(self) -> list[str]:
        """When the code now has newer data converters or a newer corpus builder than the ones that made
        this build's data, forget the data stage and every stage trained on that data, so the next run
        rebuilds the data (only the changed sources) and trains on it. Returns what changed."""
        d = self.state["done"].get("data")
        if not d:
            return []
        old, new = d.get("versions") or {}, data_versions()
        changed = []
        old_conv = old.get("converters") or {}
        stale = [s for s in new["converters"] if old_conv.get(s) != new["converters"][s]]
        if stale and all(s in (d.get("skipped") or []) for s in stale) and not self.github_ok():
            stale = []  # only sources that still cannot be built without GitHub sign-in: nothing would change
        if stale:
            changed.append("labelled examples")
        if old.get("corpus") != new["corpus"]:
            changed.append("pre-training corpus")
        if not changed:
            return []
        redo = ["data", "sft", "finetune", "package", "evaluate", "output"]
        if "pre-training corpus" in changed:
            redo.append("pretrain")
        for stage in redo:
            self.state["done"].pop(stage, None)
        if "pretrain" in redo and self.pretrain_dir.exists():
            # the adapter and merged model were trained on the old corpus; pretrain.py would reuse them
            shutil.rmtree(self.pretrain_dir)
        self.state_path.write_text(json.dumps(self.state, indent=2), encoding="utf-8")
        self.say(f"  the data rules changed since this build ({' and '.join(changed)}): the data is refreshed and "
                 f"the stages trained on it run again ({', '.join(s for s in STAGES if s in redo)})")
        return changed

    def build(self, restart: bool = False) -> None:
        if restart:
            self.state = {"done": {}}
        self.refresh_for_new_data()
        est = estimate(self.size, self.mode, data_ready=(self.data / "pretrain" / "manifest.json").exists())
        total = sum(v for k, v in est.items() if k != "setup")
        self.say(f"Building {self.s.name} ({self.size}, {self.mode}) from {self.s.hf_id}")
        self.say(f"  pre-training {self.p['pretrain_tokens'] / 1e6:.0f} M tokens, fine-tune {self.p['sft_examples']} "
                 f"examples x {self.p['epochs']} epoch(s), GGUF {self.s.quant}")
        self.say(f"  estimated time on an RTX 5070 Ti: about {fmt_duration(total)} (real progress and ETA are printed below)")
        stage_est = {"data": est["data"], "base": est["base"], "pretrain": est["pretrain"],
                     "finetune": est["finetune"], "package": est["package"], "evaluate": est["evaluate"]}
        for i, stage in enumerate(STAGES, 1):
            if stage != "check" and self.done(stage):
                self.say(f"[{i}/{len(STAGES)}] {stage}: already done")
                continue
            hint = f" (about {fmt_duration(stage_est[stage])})" if stage_est.get(stage) else ""
            self.say(f"[{i}/{len(STAGES)}] {stage}{hint}  - {fmt_duration(time.time() - self.t0)} elapsed")
            getattr(self, f"stage_{stage}")()
        self.say(f"Finished in {fmt_duration(time.time() - self.t0)}. Output: {self.output}")


def missing_shards(folder: Path) -> list[str]:
    """Weight files the checkpoint's index lists but the folder lacks ([] = complete)."""
    folder = Path(folder)
    if not (folder / "config.json").exists():
        return ["config.json"]
    idx = folder / "model.safetensors.index.json"
    if idx.exists():
        files = sorted(set(json.loads(idx.read_text(encoding="utf-8"))["weight_map"].values()))
        return [f for f in files if not (folder / f).exists()]
    return [] if list(folder.glob("*.safetensors")) else ["*.safetensors"]


def plain_failure(e: Exception, log: Path) -> str:
    """A short message for the screen; the full traceback is appended to the log."""
    import traceback

    try:
        with open(log, "a", encoding="utf-8") as f:
            f.write("".join(traceback.format_exception(e)))
    except OSError:
        pass
    first = (str(e).strip().splitlines() or [""])[0][:300]
    network = isinstance(e, (OSError, ConnectionError, TimeoutError)) or "HTTP" in type(e).__name__ \
        or "Connection" in type(e).__name__ or "Timeout" in type(e).__name__
    hint = "This looks like a network problem: check the internet connection. " if network else ""
    return (f"The build stopped: {type(e).__name__}: {first}\n{hint}Run the same command again to resume; "
            f"finished work is kept. Details: {log}")


def verdict(results: dict, base: str, ember: str) -> dict:
    b, e = results[base]["overall"], results[ember]["overall"]
    better = e["accuracy"] > b["accuracy"]
    text = (f"{ember} scores better than plain {base} on the overall safe/unsafe call "
            f"({e['accuracy']:.1%} vs {b['accuracy']:.1%})." if better else
            f"{ember} does NOT score better than plain {base} on the overall safe/unsafe call "
            f"({e['accuracy']:.1%} vs {b['accuracy']:.1%}); keep the current model.")
    return {"better": better, "ember_accuracy": e["accuracy"], "base_accuracy": b["accuracy"], "text": text}


def pct(v) -> str:
    return "-" if v is None else f"{v:.0%}"


def score_table(scores: dict) -> str:
    rows = ["| Model | Job | Tests | Valid JSON | Right safe/unsafe call | Catches real problems (recall) | "
            "Right when it raises an alarm (precision) | Names the right weakness |", "|---|---|---|---|---|---|---|---|"]
    for model in (scores["base"], scores["ember"]):
        r = scores["results"][model]
        for job, label in (("code", "Code review"), ("agent", "Agent security"), ("overall", "Both")):
            if job in r:
                m = r[job]
                rows.append(f"| {model} | {label} | {m['n']} | {pct(m['format_ok'])} | {pct(m['accuracy'])} | "
                            f"{pct(m['recall'])} | {pct(m['precision'])} | {pct(m['category_hit'])} |")
    return "\n".join(rows)


def read_log(path: Path) -> dict:
    """First/last validation loss, tokens and seconds from a train_log.jsonl."""
    out: dict = {}
    if not Path(path).exists():
        return out
    vals = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if rec.get("event") == "eval" and rec.get("val_loss") is not None:
            vals.append(rec["val_loss"])
        if rec.get("event") == "done":
            out["tokens"] = rec.get("tokens", 0)
            out["seconds"] = rec.get("seconds", 0)
    if vals:
        out["val_first"], out["val_last"] = vals[0], vals[-1]
    return out


def fmt_loss(v) -> str:
    return "-" if v is None else f"{v:.3f}"


ANOTHER_BUILD_RUNNING = (
    "Another Ember build is already running on this computer. One graphics card trains one model at a "
    "time: two builds at once run out of GPU memory or slow each other down badly. Let the other window "
    "finish (or close it), then run the build again. Finished stages are kept.")


def build_lock_path() -> Path:
    """Per user, not per folder: two extracted copies of the repo still share one GPU."""
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / ".cache")
    return Path(base) / "ember" / "one-build-at-a-time.lock"


class BuildLock:
    """One build per computer. An OS file lock, not a marker file: Windows and Linux release it the moment
    the process ends, even after a crash or a closed window, so a stale lock can never block a build."""

    def __init__(self, path: Path):
        self.path, self.fh = Path(path), None

    def acquire(self) -> bool:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fh = open(self.path, "a+b")
        try:
            if os.name == "nt":
                import msvcrt
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            return False
        self.fh = fh
        return True

    def release(self) -> None:
        if self.fh is None:
            return
        try:
            if os.name == "nt":
                import msvcrt
                self.fh.seek(0)
                msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
        finally:
            self.fh.close()
            self.fh = None


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m ember.build_model", description=__doc__.split("\n\n")[0])
    p.add_argument("--size", required=True, choices=list(SIZES))
    g = p.add_mutually_exclusive_group()
    g.add_argument("--quick", action="store_true", help="the default: a pre-training slice, the balanced set")
    g.add_argument("--full", action="store_true", help="the whole corpus and more epochs")
    p.add_argument("--output", default="", help="folder for the final .gguf, Modelfile and report "
                                                "(default output/<size> in the repo)")
    p.add_argument("--plan", action="store_true", help="print the settings and time estimates, do nothing")
    p.add_argument("--restart", action="store_true", help="forget finished stages (downloads and data are kept)")
    p.add_argument("--allow-cpu", action="store_true", help="run without an NVIDIA GPU (only for tiny tests)")
    a = p.parse_args(argv)
    mode = "full" if a.full else "quick"
    if a.plan:
        print(json.dumps({"plan": plan(a.size, mode),
                          "estimate_seconds": {k: round(v) for k, v in estimate(a.size, mode).items()}}, indent=2))
        print(estimate_table())
        return 0
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    output = Path(a.output) if a.output else ROOT / "output" / a.size
    output.mkdir(parents=True, exist_ok=True)
    log = output / "build.log"
    lock = BuildLock(build_lock_path())
    if not lock.acquire():
        print(ANOTHER_BUILD_RUNNING, file=sys.stderr, flush=True)
        return 3
    try:
        Builder(a.size, mode, output, allow_cpu=a.allow_cpu, log_file=log).build(a.restart)
    except (SystemExit, KeyboardInterrupt):
        raise
    except Exception as e:  # noqa: BLE001 - shown in plain words; the traceback goes to the log
        print(plain_failure(e, log), file=sys.stderr, flush=True)
        return 1
    finally:
        lock.release()
    return 0


if __name__ == "__main__":
    sys.exit(main())
