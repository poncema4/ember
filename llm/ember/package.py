"""Package a fine-tuned Ember into an Ollama model (used by the laptop commands and by `ember.build_model`).

Route (checked on Ollama 0.40.21 on Windows with Qwen3.5):
1. Merge the LoRA adapter INTO A COPY OF THE ORIGINAL Hugging Face checkpoint files. The base
   checkpoint is multimodal (vision tower, multi-token-prediction head, `model.language_model.*`
   weights); training loads only the text model, so the adapter keys are re-mapped onto the
   original names. Every other tensor, the config and the tokenizer files are copied unchanged.
2. Convert that folder to GGUF with llama.cpp's `convert_hf_to_gguf.py` (text model only, q8_0 by
   default, like Ollama's own qwen3.5:0.8b). For k-quants (`--outtype Q4_K_M`) it converts to bf16
   first and then runs llama.cpp's `llama-quantize` binary. Direct safetensors import (`FROM <folder>`) does NOT
   work here: Ollama 0.40.21 hands qwen3_5 safetensors to its MLX engine, which does not exist on
   Windows ("MLX runtime is not available"; `--force` imports it but it cannot run).
3. Write a Modelfile: FROM the GGUF, Ollama's own qwen3.5 renderer/parser (the same chat format the
   model was trained on; with `think: false` it emits the empty think block), temperature 0,
   Ember's system prompt. Then `ollama create <name> -f Modelfile`.

Usage (from llm/; llama.cpp only needs convert_hf_to_gguf.py, conversion/ and gguf-py/):
    .venv/Scripts/python.exe -m ember.package --base ../models/hf/Qwen3.5-0.8B \
        --adapter ../models/ft-0.8b/adapter --out ../models/ember-0.8b-test \
        --llama-cpp ../models/tools/llama.cpp --name ember-0.8b-test
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

from .sft import SYSTEM

WEIGHT_SUFFIXES = (".safetensors",)


def lora_scale(cfg: dict) -> float:
    r = cfg["r"]
    alpha = cfg.get("lora_alpha", r)
    return alpha / (r ** 0.5) if cfg.get("use_rslora") else alpha / r


def module_path(adapter_key: str) -> tuple[str, str] | None:
    """'base_model.model.model.layers.3.mlp.up_proj.lora_A.weight' -> ('model.layers.3.mlp.up_proj', 'A')."""
    for part in ("A", "B"):
        tag = f".lora_{part}.weight"
        if adapter_key.endswith(tag):
            path = adapter_key[: -len(tag)]
            if path.startswith("base_model.model."):
                path = path[len("base_model.model."):]
            return path, part
    return None


def match_base_key(path: str, base_keys: list[str]) -> str:
    """Find the checkpoint tensor an adapter module belongs to.

    The text-only model calls it 'model.layers.3.mlp.up_proj'; the multimodal checkpoint calls it
    'model.language_model.layers.3.mlp.up_proj.weight'. Match on the part after 'model.', never
    on the MTP head or the vision tower.
    """
    rest = path[len("model."):] if path.startswith("model.") else path
    want = rest + ".weight"
    hits = [k for k in base_keys if (k == want or k.endswith("." + want))
            and not k.startswith(("mtp.", "model.visual.", "visual."))]
    if len(hits) > 1:
        lm = [k for k in hits if ".language_model." in k or k.startswith("language_model.")]
        hits = lm if len(lm) == 1 else hits
    if len(hits) != 1:
        raise KeyError(f"adapter module {path!r} matches {len(hits)} checkpoint tensors: {hits[:3]}")
    return hits[0]


def lora_pairs(adapter_tensors: dict, base_keys: list[str]) -> dict:
    """{checkpoint key: (A, B)}: the small LoRA factors per adapted weight (no deltas built yet)."""
    pairs: dict[str, dict] = {}
    for k, t in adapter_tensors.items():
        mp = module_path(k)
        if mp is None:
            raise ValueError(f"unexpected adapter tensor {k!r} (only LoRA A/B weights can be merged)")
        pairs.setdefault(mp[0], {})[mp[1]] = t
    out = {}
    for path, ab in pairs.items():
        if set(ab) != {"A", "B"}:
            raise ValueError(f"adapter module {path!r} is missing lora_A or lora_B")
        out[match_base_key(path, base_keys)] = (ab["A"], ab["B"])
    return out


def lora_delta(a, b, scale: float):
    return (b.float() @ a.float()) * scale


def lora_deltas(adapter_tensors: dict, cfg: dict, base_keys: list[str]) -> dict:
    """{checkpoint key: delta tensor (float32)} where delta = scale * B @ A. Builds every delta at
    once; merge_checkpoint builds them one at a time instead (a 9B model's deltas in float32 would
    need about 32 GB)."""
    scale = lora_scale(cfg)
    return {k: lora_delta(a, b, scale) for k, (a, b) in lora_pairs(adapter_tensors, base_keys).items()}


def merge_checkpoint(base_dir: Path, adapter_dir: Path, out_dir: Path) -> dict:
    """Copy the base checkpoint to out_dir with the LoRA deltas added. Returns a small report."""
    from safetensors import safe_open
    from safetensors.torch import load_file, save_file

    base_dir, adapter_dir, out_dir = Path(base_dir), Path(adapter_dir), Path(out_dir)
    cfg = json.loads((adapter_dir / "adapter_config.json").read_text(encoding="utf-8"))
    shards = sorted(p for p in base_dir.iterdir() if p.suffix in WEIGHT_SUFFIXES)
    if not shards:
        raise FileNotFoundError(f"no .safetensors weights in {base_dir}")
    key_to_shard = {}
    for s in shards:
        with safe_open(str(s), framework="pt") as f:
            for k in f.keys():
                key_to_shard[k] = s
    pairs = lora_pairs(load_file(str(adapter_dir / "adapter_model.safetensors")), list(key_to_shard))
    scale = lora_scale(cfg)

    out_dir.mkdir(parents=True, exist_ok=True)
    for p in base_dir.iterdir():  # config, tokenizer, chat template, license, index ...
        if p.is_file() and p.suffix not in WEIGHT_SUFFIXES:
            shutil.copy2(p, out_dir / p.name)
    merged = 0
    for s in shards:  # one shard in memory at a time
        tensors = load_file(str(s))
        meta = None
        with safe_open(str(s), framework="pt") as f:
            meta = f.metadata()
        for k in list(tensors):
            if k in pairs:
                w = tensors[k]
                delta = lora_delta(*pairs[k], scale)
                if tuple(w.shape) != tuple(delta.shape):
                    raise ValueError(f"{k}: weight {tuple(w.shape)} vs delta {tuple(delta.shape)}")
                tensors[k] = (w.float() + delta).to(w.dtype).contiguous()
                del delta
                merged += 1
        save_file(tensors, str(out_dir / s.name), metadata=meta or {"format": "pt"})
        del tensors
    if merged != len(pairs):
        raise RuntimeError(f"merged {merged} of {len(pairs)} adapter modules")
    return {"merged_modules": merged, "scale": lora_scale(cfg), "rank": cfg["r"], "out": str(out_dir)}


def modelfile(source: str, system: str = SYSTEM, renderer: str = "qwen3.5", num_ctx: int = 4096) -> str:
    """Modelfile text: Ember's defaults on top of the converted weights."""
    lines = [f"FROM {source}"]
    if renderer:
        lines += [f"RENDERER {renderer}", f"PARSER {renderer}"]
    lines += ["PARAMETER temperature 0", "PARAMETER top_k 1", f"PARAMETER num_ctx {num_ctx}",
              f'SYSTEM """{system}"""']
    return "\n".join(lines) + "\n"


def convert_to_gguf(merged_dir: Path, llama_cpp: Path, outfile: Path, outtype: str = "q8_0") -> None:
    script = Path(llama_cpp) / "convert_hf_to_gguf.py"
    if not script.is_file():
        raise FileNotFoundError(f"{script} not found (clone llama.cpp; see llm/README.md)")
    cmd = [sys.executable, str(script), str(merged_dir), "--outfile", str(outfile), "--outtype", outtype]
    print(" ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


# Types convert_hf_to_gguf.py writes itself; anything else (Q4_K_M, Q5_K_M, ...) goes through llama-quantize.
CONVERT_TYPES = {"f32", "f16", "bf16", "q8_0", "tq1_0", "tq2_0", "auto"}


def needs_quantize(outtype: str) -> bool:
    return outtype.lower() not in CONVERT_TYPES


def quantize_gguf(llama_quantize: Path, src: Path, dst: Path, qtype: str) -> None:
    """bf16 GGUF -> a k-quant such as Q4_K_M with llama.cpp's llama-quantize binary."""
    exe = Path(llama_quantize)
    if not exe.is_file():
        raise FileNotFoundError(f"{exe} not found (llama.cpp release binaries; see llm/README.md#packaging)")
    cmd = [str(exe), str(src), str(dst), qtype]
    print(" ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


def build_gguf(merged: Path, llama_cpp: Path, out: Path, name: str, outtype: str,
               llama_quantize: Path | None = None) -> Path:
    """Merged checkpoint -> <out>/<name>.<outtype>.gguf. For k-quants: convert to bf16 first, then
    quantize and delete the bf16 file."""
    gguf = out / f"{name}.{outtype}.gguf"
    if not needs_quantize(outtype):
        convert_to_gguf(merged, llama_cpp, gguf, outtype)
        return gguf
    if llama_quantize is None:
        raise SystemExit(f"--outtype {outtype} needs --llama-quantize (path to llama-quantize.exe)")
    tmp = out / f"{name}.bf16.gguf"
    convert_to_gguf(merged, llama_cpp, tmp, "bf16")
    quantize_gguf(llama_quantize, tmp, gguf, outtype)
    tmp.unlink()
    return gguf


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-package")
    p.add_argument("--base", required=True, help="local folder with the original HF checkpoint")
    p.add_argument("--adapter", required=True, help="adapter folder written by ember.finetune")
    p.add_argument("--out", required=True, help="folder for the merged checkpoint, the GGUF and the Modelfile")
    p.add_argument("--llama-cpp", required=True, help="llama.cpp checkout (for convert_hf_to_gguf.py)")
    p.add_argument("--name", default="ember-0.8b-test", help="Ollama model name")
    p.add_argument("--outtype", default="q8_0",
                   help="GGUF type: q8_0 (default), bf16, f16, f32, or a k-quant such as Q4_K_M (needs --llama-quantize)")
    p.add_argument("--llama-quantize", default="", help="path to llama.cpp's llama-quantize binary (for k-quants)")
    p.add_argument("--no-renderer", action="store_true", help="omit RENDERER/PARSER (non-Qwen3.5 bases)")
    p.add_argument("--keep-merged", action="store_true", help="keep the merged safetensors after conversion")
    p.add_argument("--skip-create", action="store_true", help="write files only")
    a = p.parse_args(argv)

    out = Path(a.out).resolve()
    merged = out / "merged"
    print(json.dumps(merge_checkpoint(Path(a.base), Path(a.adapter), merged)), flush=True)
    gguf = build_gguf(merged, Path(a.llama_cpp), out, a.name, a.outtype,
                      Path(a.llama_quantize) if a.llama_quantize else None)
    if not a.keep_merged:
        shutil.rmtree(merged)
    mf = out / "Modelfile"
    mf.write_text(modelfile(f"./{gguf.name}", renderer="" if a.no_renderer else "qwen3.5"), encoding="utf-8")
    print(f"wrote {mf}", flush=True)
    if a.skip_create:
        return 0
    cmd = ["ollama", "create", a.name, "-f", str(mf)]
    print(" ".join(cmd), flush=True)
    return subprocess.run(cmd, cwd=str(out)).returncode


if __name__ == "__main__":
    sys.exit(main())
