"""Continued pre-training (domain-adaptive): keep training the base model on plain security text.

Input:  data/pretrain/<source>/<source>-NNNNN.txt from `ember.corpus build` (one document per
        blank-line-separated block; the first block of every shard is the license notice, which
        is skipped).
Output: <out>/adapter/            the LoRA adapter
        <out>/merged/             with --merge: the original checkpoint with the adapter added in,
                                  a full Hugging Face model that `ember.finetune --base` accepts
        <out>/train_log.jsonl     one JSON line per step / evaluation
        <out>/data/               the packed token blocks (reused on a rerun with the same settings)
        <out>/checkpoint/         the latest resumable checkpoint (removed when training finishes)

How it trains:
- Documents are picked in a random order fixed by --seed until --token-budget tokens are reached
  (0 = the whole corpus), tokenized, joined with an end-of-text token between documents and cut
  into blocks of --block-size tokens (the last partial block is dropped). A small share of the
  blocks is held out for validation loss.
- Standard causal language-model loss on every token. The 248k-token vocabulary makes full logits
  big (1024 tokens x 248k x 4 bytes = 1 GB per block), so the output layer and the loss run in
  chunks of --loss-chunk positions with recomputation in the backward pass.
- LoRA on all linear layers; the base stays frozen. --load-4bit keeps the frozen base in 4-bit
  NF4 (QLoRA, bitsandbytes, NVIDIA GPU only).
- --device auto picks the GPU when PyTorch sees one; --dtype auto picks bfloat16 on GPUs that
  support it and float32 elsewhere (the laptop CPU has no bf16 hardware).
- Resumable: a checkpoint (adapter, optimizer, scheduler, random state, step) is written every
  --save-every steps and every --save-minutes minutes. Rerun the same command to continue.

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.pretrain --base ../models/hf/Qwen3.5-2B --data ../data/pretrain \\
        --out ../models/pretrain-2b --token-budget 10000000 --merge
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import shutil
import sys
import time
from pathlib import Path

from .corpus import iter_shard_docs
from .finetune import add_lora, fmt_duration, load_base, prepare_for_training, resolve_device_dtype

CHARS_PER_TOKEN = 4.0  # rough, used only to decide how many documents to tokenize
SELECT_MARGIN = 1.15   # tokenize a little more than the budget, then cut to the exact budget


# ----------------------------------------------------------------------------- corpus -> blocks (no torch)

def list_shards(data_dir: Path, sources: list[str] | None = None) -> list[Path]:
    """Shard files in a fixed order: source folders sorted by name, shards sorted inside each."""
    data_dir = Path(data_dir)
    dirs = sorted(p for p in data_dir.iterdir() if p.is_dir()) if data_dir.is_dir() else []
    if sources:
        unknown = set(sources) - {d.name for d in dirs}
        if unknown:
            raise SystemExit(f"--sources {sorted(unknown)} not found in {data_dir} "
                             f"(have: {', '.join(d.name for d in dirs) or 'nothing'})")
        dirs = [d for d in dirs if d.name in sources]
    shards = [s for d in dirs for s in sorted(d.glob("*.txt"))]
    if not shards:
        raise SystemExit(f"no corpus shards in {data_dir}; build them with `python -m ember.corpus build`")
    return shards


def scan_docs(shards: list[Path]) -> list[tuple[int, int, int]]:
    """(shard index, document index, characters) for every document."""
    out = []
    for si, s in enumerate(shards):
        for di, doc in enumerate(iter_shard_docs(s)):
            out.append((si, di, len(doc)))
    return out


def choose_docs(index: list[tuple[int, int, int]], token_budget: int, seed: int,
                chars_per_token: float = CHARS_PER_TOKEN, margin: float = SELECT_MARGIN) -> list[tuple[int, int]]:
    """A seeded random order of documents, cut once the estimated tokens pass budget x margin.
    token_budget 0 = every document (still in the seeded order)."""
    order = [(si, di, n) for si, di, n in index]
    random.Random(seed).shuffle(order)
    if not token_budget:
        return [(si, di) for si, di, _ in order]
    want = token_budget * margin * chars_per_token
    out, chars = [], 0
    for si, di, n in order:
        out.append((si, di))
        chars += n
        if chars >= want:
            break
    return out


def separator_id(tok) -> int:
    """The token placed between documents: <|endoftext|> when the vocabulary has it (Qwen's
    pre-training separator), else the tokenizer's end-of-sequence token."""
    vocab = tok.get_vocab() if hasattr(tok, "get_vocab") else {}
    if "<|endoftext|>" in vocab:
        return vocab["<|endoftext|>"]
    if getattr(tok, "eos_token_id", None) is None:
        raise ValueError("tokenizer has no end-of-text or eos token")
    return tok.eos_token_id


def tokenize_docs(tok, shards: list[Path], chosen: list[tuple[int, int]], batch: int = 512,
                  log=print) -> dict[tuple[int, int], list[int]]:
    """Token ids for the chosen documents, read shard by shard."""
    want: dict[int, set[int]] = {}
    for si, di in chosen:
        want.setdefault(si, set()).add(di)
    out: dict[tuple[int, int], list[int]] = {}
    t0 = time.time()
    for si in sorted(want):
        keys, texts = [], []
        for di, doc in enumerate(iter_shard_docs(shards[si])):
            if di in want[si]:
                keys.append((si, di))
                texts.append(doc)
        for i in range(0, len(texts), batch):
            ids = tok(texts[i:i + batch], add_special_tokens=False)["input_ids"]
            out.update(zip(keys[i:i + batch], ids))
        log(f"tokenized {shards[si].parent.name}/{shards[si].name}: {len(texts)} documents "
            f"({len(out)}/{len(chosen)} done, {fmt_duration(time.time() - t0)})")
    return out


def pack(docs: list[list[int]], sep: int, block_size: int, token_budget: int = 0) -> list[list[int]]:
    """Join documents with `sep` after each one and cut into full blocks; the last partial block is
    dropped. With a budget, keep only budget // block_size blocks."""
    blocks, cur = [], []
    limit = token_budget // block_size if token_budget else None
    for ids in docs:
        cur.extend(ids)
        cur.append(sep)
        while len(cur) >= block_size:
            blocks.append(cur[:block_size])
            cur = cur[block_size:]
            if limit is not None and len(blocks) >= limit:
                return blocks
    return blocks


def split_blocks(n_blocks: int, seed: int, val_fraction: float = 0.01, max_val: int = 64) -> tuple[list[int], list[int]]:
    """(train indices, val indices), seeded. At least one validation block when there are 2+."""
    idx = list(range(n_blocks))
    random.Random(seed + 1).shuffle(idx)
    n_val = min(max_val, max(1 if n_blocks > 1 else 0, int(n_blocks * val_fraction)))
    return sorted(idx[n_val:]), sorted(idx[:n_val])


def data_signature(shards: list[Path], tokenizer_name: str, token_budget: int, block_size: int, seed: int) -> dict:
    files = [{"file": f"{s.parent.name}/{s.name}", "bytes": s.stat().st_size} for s in shards]
    h = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:16]
    return {"tokenizer": tokenizer_name, "token_budget": token_budget, "block_size": block_size, "seed": seed,
            "shards": len(shards), "shards_hash": h}


def build_blocks(tok, tokenizer_name: str, data_dir: Path, out_dir: Path, token_budget: int, block_size: int,
                 seed: int, sources: list[str] | None = None, log=print):
    """Packed blocks as a uint32 numpy array [n_blocks, block_size], cached in out_dir/data/."""
    import numpy as np

    shards = list_shards(data_dir, sources)
    sig = data_signature(shards, tokenizer_name, token_budget, block_size, seed)
    cache = Path(out_dir) / "data"
    meta_path, arr_path = cache / "meta.json", cache / "blocks.npy"
    if meta_path.exists() and arr_path.exists():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if meta.get("signature") == sig:
            arr = np.load(arr_path, mmap_mode="r")
            log(f"reusing {arr.shape[0]} packed blocks from {cache}")
            return arr, meta
        log("corpus or settings changed: packing the blocks again")
    index = scan_docs(shards)
    total_chars = sum(n for _, _, n in index)
    chosen = choose_docs(index, token_budget, seed)
    log(f"corpus: {len(index)} documents, {total_chars:,} characters (~{total_chars // 4:,} tokens); "
        f"using {len(chosen)} documents for a budget of {token_budget:,} tokens" if token_budget else
        f"corpus: {len(index)} documents, {total_chars:,} characters; using all of it")
    ids = tokenize_docs(tok, shards, chosen, log=log)
    blocks = pack([ids[k] for k in chosen], separator_id(tok), block_size, token_budget)
    if not blocks:
        raise SystemExit("not enough text for one block; lower --block-size or raise --token-budget")
    arr = np.asarray(blocks, dtype=np.uint32)
    cache.mkdir(parents=True, exist_ok=True)
    tmp = cache / "blocks.tmp.npy"
    np.save(tmp, arr)
    os.replace(tmp, arr_path)
    by_source: dict[str, int] = {}
    for si, _ in chosen:
        by_source[shards[si].parent.name] = by_source.get(shards[si].parent.name, 0) + 1
    meta = {"signature": sig, "blocks": int(arr.shape[0]), "tokens": int(arr.size),
            "documents": len(chosen), "documents_by_source": by_source}
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    if token_budget and arr.size < token_budget:
        log(f"note: the corpus gave {arr.size:,} tokens, less than the budget of {token_budget:,}")
    return arr, meta


# ----------------------------------------------------------------------------- loss

def chunked_lm_loss(hidden, lm_head, input_ids, chunk: int = 256):
    """Mean next-token cross-entropy over every position, computing the output layer `chunk`
    positions at a time. Each chunk is recomputed in the backward pass (checkpoint), so full
    logits are never held in memory."""
    import torch
    import torch.nn.functional as F
    from torch.utils.checkpoint import checkpoint

    h = hidden[:, :-1, :]
    targets = input_ids[:, 1:]
    n = targets.numel()

    def piece(hs, ts):
        logits = lm_head(hs).float()
        return F.cross_entropy(logits.reshape(-1, logits.shape[-1]), ts.reshape(-1), reduction="sum")

    total = hidden.new_zeros((), dtype=torch.float32)
    for i in range(0, h.shape[1], chunk):
        hs, ts = h[:, i:i + chunk, :], targets[:, i:i + chunk]
        if torch.is_grad_enabled() and hs.requires_grad:
            total = total + checkpoint(piece, hs, ts, use_reentrant=False)
        else:
            total = total + piece(hs, ts)
    return total / n


def _parts(model):
    """(decoder, lm_head) of a causal LM, also when wrapped by peft."""
    base = model.get_base_model() if hasattr(model, "get_base_model") else model
    return base.model, base.lm_head


def block_loss(model, batch, chunk: int = 256):
    decoder, head = _parts(model)
    out = decoder(input_ids=batch, use_cache=False)
    return chunked_lm_loss(out.last_hidden_state, head, batch, chunk)


def evaluate_loss(model, blocks, val_idx: list[int], device: str, batch_size: int, chunk: int) -> float | None:
    import torch

    if not val_idx:
        return None
    model.eval()
    total, n = 0.0, 0
    with torch.no_grad():
        for i in range(0, len(val_idx), batch_size):
            rows = val_idx[i:i + batch_size]
            batch = torch.as_tensor(blocks[rows].astype("int64"), device=device)
            total += float(block_loss(model, batch, chunk)) * len(rows)
            n += len(rows)
    model.train()
    return total / n


# ----------------------------------------------------------------------------- checkpoints

def save_checkpoint(model, opt, sched, step: int, out: Path) -> None:
    """Write out/checkpoint atomically (to a temp folder, then rename)."""
    import torch

    tmp, final = out / "checkpoint.tmp", out / "checkpoint"
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)
    model.save_pretrained(tmp / "adapter")
    state = {"step": step, "optimizer": opt.state_dict(), "scheduler": sched.state_dict(),
             "python_rng": random.getstate(), "torch_rng": torch.get_rng_state()}
    if torch.cuda.is_available():
        state["cuda_rng"] = torch.cuda.get_rng_state_all()
    torch.save(state, tmp / "trainer_state.pt")
    (tmp / "state.json").write_text(json.dumps({"step": step}), encoding="utf-8")
    if final.exists():
        old = out / "checkpoint.old"
        if old.exists():
            shutil.rmtree(old)
        os.replace(final, old)
        os.replace(tmp, final)
        shutil.rmtree(old)
    else:
        os.replace(tmp, final)


def load_checkpoint(model, opt, sched, out: Path) -> int:
    """Restore the latest checkpoint into model/opt/sched; returns the step to continue from (0 if none)."""
    import torch
    from peft import set_peft_model_state_dict
    from safetensors.torch import load_file

    ck = out / "checkpoint"
    if not (ck / "state.json").exists():
        return 0
    weights = load_file(str(ck / "adapter" / "adapter_model.safetensors"))
    set_peft_model_state_dict(model, weights)
    state = torch.load(ck / "trainer_state.pt", map_location="cpu", weights_only=False)
    opt.load_state_dict(state["optimizer"])
    sched.load_state_dict(state["scheduler"])
    random.setstate(state["python_rng"])
    torch.set_rng_state(state["torch_rng"])
    if "cuda_rng" in state and torch.cuda.is_available():
        torch.cuda.set_rng_state_all(state["cuda_rng"])
    return int(state["step"])


# ----------------------------------------------------------------------------- training

def schedule(total_steps: int, warmup_frac: float = 0.03):
    warmup = max(1, int(total_steps * warmup_frac))

    def f(s: int) -> float:
        if s < warmup:
            return (s + 1) / warmup
        return 0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * min(s - warmup, total_steps - warmup) / max(1, total_steps - warmup)))
    return f


def batch_rows(train_idx: list[int], step: int, per_step: int, seed: int) -> tuple[int, list[int]]:
    """(epoch, block rows) for optimizer step `step` (0-based). The order inside each epoch is a
    seeded shuffle, so a resumed run sees exactly the blocks the uninterrupted run would."""
    steps_per_epoch = max(1, len(train_idx) // per_step)
    epoch, pos = divmod(step, steps_per_epoch)
    order = list(train_idx)
    random.Random(seed + 100 + epoch).shuffle(order)
    return epoch, order[pos * per_step:(pos + 1) * per_step]


def train(a, loader=None) -> dict:
    """Run (or continue) continued pre-training. `loader(a, device, dtype)` -> (tokenizer, model,
    tokenizer name) can be injected by tests; by default the base is loaded from --base."""
    import torch

    random.seed(a.seed)
    torch.manual_seed(a.seed)
    if a.threads:
        torch.set_num_threads(a.threads)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    if (out / "adapter" / "DONE").exists():
        print(f"training already finished: {out / 'adapter'}", flush=True)
        return {"event": "done", "skipped": True, "out": str(out)}
    log_f = (out / "train_log.jsonl").open("a", encoding="utf-8")
    t0 = time.time()

    def log(rec: dict, text: str | None = None):
        rec = {"time": round(time.time() - t0, 1), **rec}
        log_f.write(json.dumps(rec) + "\n")
        log_f.flush()
        print(text or json.dumps(rec), flush=True)

    device, dtype = resolve_device_dtype(a.device, a.dtype)
    if a.load_4bit and not device.startswith("cuda"):
        raise SystemExit("--load-4bit needs an NVIDIA GPU (bitsandbytes 4-bit runs on CUDA only)")
    if loader:
        tok, model, tok_name = loader(a, device, dtype)
    else:
        tok, model = load_base(a.base, dtype, device, a.load_4bit)
        tok_name = str(a.base)
    blocks, meta = build_blocks(tok, tok_name, Path(a.data), out, a.token_budget, a.block_size, a.seed,
                                a.sources, log=lambda m: print(m, flush=True))
    train_idx, val_idx = split_blocks(len(blocks), a.seed, max_val=a.val_blocks)
    if a.val_blocks == 0:
        train_idx, val_idx = sorted(train_idx + val_idx), []

    model = prepare_for_training(model, a.grad_checkpoint, a.load_4bit)
    model = add_lora(model, a.rank, a.alpha, a.dropout)
    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    per_step = a.batch_size * a.grad_accum
    if len(train_idx) < per_step:
        raise SystemExit(f"only {len(train_idx)} training blocks for {per_step} blocks per step; "
                         "raise --token-budget or lower --batch-size / --grad-accum")
    steps_per_epoch = len(train_idx) // per_step
    total_steps = steps_per_epoch * a.epochs
    if a.max_steps:
        total_steps = min(total_steps, a.max_steps)
    params = [p for p in model.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=a.lr, weight_decay=0.0, betas=(0.9, 0.95))
    sched = torch.optim.lr_scheduler.LambdaLR(opt, schedule(total_steps))
    start = load_checkpoint(model, opt, sched, out)
    tokens_per_step = per_step * a.block_size
    log({"event": "start" if not start else "resume", "step": start, "base": str(a.base), "device": device,
         "dtype": dtype, "load_4bit": a.load_4bit, "blocks": len(blocks), "train_blocks": len(train_idx),
         "val_blocks": len(val_idx), "tokens_per_step": tokens_per_step, "total_steps": total_steps,
         "train_tokens": total_steps * tokens_per_step, "trainable_params": trainable, "data": meta,
         "args": {k: v for k, v in vars(a).items() if k != "func"}},
        f"{'resuming at step ' + str(start) if start else 'starting'}: {total_steps} steps of "
        f"{tokens_per_step:,} tokens ({total_steps * tokens_per_step:,} tokens), {device} {dtype}"
        f"{' 4-bit base' if a.load_4bit else ''}, {trainable:,} trainable parameters")

    if a.eval_at_start and start == 0:
        vl = evaluate_loss(model, blocks, val_idx, device, a.batch_size, a.loss_chunk)
        log({"event": "eval", "step": 0, "val_loss": vl}, f"validation loss before training: {vl}")
    model.train()
    last_save, recent = time.time(), []
    step = start
    while step < total_steps:
        ts = time.time()
        epoch, rows = batch_rows(train_idx, step, per_step, a.seed)
        loss_sum = 0.0
        for i in range(0, per_step, a.batch_size):
            batch = torch.as_tensor(blocks[rows[i:i + a.batch_size]].astype("int64"), device=device)
            loss = block_loss(model, batch, a.loss_chunk) / a.grad_accum
            loss.backward()
            loss_sum += float(loss.detach())
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        opt.step()
        sched.step()
        opt.zero_grad(set_to_none=True)
        step += 1
        recent = (recent + [time.time() - ts])[-20:]
        sec = sum(recent) / len(recent)
        tps = tokens_per_step / sec
        eta = fmt_duration(sec * (total_steps - step))
        log({"event": "step", "step": step, "of": total_steps, "epoch": epoch, "train_loss": round(loss_sum, 4),
             "lr": sched.get_last_lr()[0], "sec": round(recent[-1], 2), "tokens_per_s": round(tps), "eta": eta},
            f"step {step}/{total_steps}  loss {loss_sum:.4f}  {tps:,.0f} tokens/s  ETA {eta}")
        if a.eval_every and step % a.eval_every == 0 and step < total_steps:
            vl = evaluate_loss(model, blocks, val_idx, device, a.batch_size, a.loss_chunk)
            log({"event": "eval", "step": step, "val_loss": vl}, f"validation loss at step {step}: {vl}")
        if step < total_steps and ((a.save_every and step % a.save_every == 0)
                                   or (a.save_minutes and time.time() - last_save > a.save_minutes * 60)):
            save_checkpoint(model, opt, sched, step, out)
            last_save = time.time()
            print(f"checkpoint saved at step {step} (safe to stop now; rerun to continue)", flush=True)

    vl = evaluate_loss(model, blocks, val_idx, device, a.batch_size, a.loss_chunk)
    log({"event": "eval", "step": step, "val_loss": vl}, f"validation loss at the end: {vl}")
    model.save_pretrained(out / "adapter")
    if hasattr(tok, "save_pretrained"):
        tok.save_pretrained(out / "adapter")
    (out / "adapter" / "DONE").write_text(json.dumps({"steps": step, "tokens": step * tokens_per_step}),
                                          encoding="utf-8")
    if (out / "checkpoint").exists():
        shutil.rmtree(out / "checkpoint")
    result = {"event": "done", "steps": step, "tokens": step * tokens_per_step,
              "seconds": round(time.time() - t0, 1), "out": str(out)}
    log(result, f"done: {step} steps, {step * tokens_per_step:,} tokens in {fmt_duration(time.time() - t0)}")
    log_f.close()
    return result


def merge(base: Path, out: Path) -> Path:
    """out/adapter + the original checkpoint -> out/merged (a full model for `ember.finetune --base`)."""
    from .package import merge_checkpoint

    base, out = Path(base), Path(out)
    merged = out / "merged"
    if (merged / "MERGED").exists():
        print(f"merged model already there: {merged}", flush=True)
        return merged
    if not base.is_dir():
        raise SystemExit(f"--merge needs --base to be a local checkpoint folder, not {base}")
    if not (out / "adapter" / "DONE").exists():
        raise SystemExit(f"no finished adapter in {out / 'adapter'}; train first")
    if merged.exists():
        shutil.rmtree(merged)
    report = merge_checkpoint(base, out / "adapter", merged)
    (merged / "MERGED").write_text(json.dumps(report), encoding="utf-8")
    print(json.dumps(report), flush=True)
    return merged


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="ember-pretrain", description="LoRA continued pre-training on raw security text")
    p.add_argument("--base", default="Qwen/Qwen3.5-0.8B", help="Hugging Face id or local folder (local for --merge)")
    p.add_argument("--data", default="../data/pretrain", help="corpus folder from `ember.corpus build`")
    p.add_argument("--out", required=True)
    p.add_argument("--sources", nargs="*", default=None, help="only these corpus folders (e.g. cwe capec nvd)")
    p.add_argument("--token-budget", type=int, default=0, help="train on a seeded random slice of N tokens (0 = all)")
    p.add_argument("--block-size", type=int, default=1024)
    p.add_argument("--batch-size", type=int, default=4, help="blocks per forward pass")
    p.add_argument("--grad-accum", type=int, default=4, help="forward passes per optimizer step")
    p.add_argument("--epochs", type=int, default=1)
    p.add_argument("--max-steps", type=int, default=0, help="stop after N optimizer steps (timing runs)")
    p.add_argument("--lr", type=float, default=1e-4)
    p.add_argument("--rank", type=int, default=32)
    p.add_argument("--alpha", type=int, default=0, help="LoRA alpha (default 2 x rank)")
    p.add_argument("--dropout", type=float, default=0.05)
    p.add_argument("--val-blocks", type=int, default=64, help="most blocks held out for validation (1%% of blocks)")
    p.add_argument("--eval-every", type=int, default=100)
    p.add_argument("--eval-at-start", action="store_true")
    p.add_argument("--save-every", type=int, default=100, help="checkpoint every N steps")
    p.add_argument("--save-minutes", type=float, default=15, help="and at least every N minutes")
    p.add_argument("--loss-chunk", type=int, default=256, help="positions per output-layer chunk")
    p.add_argument("--threads", type=int, default=0)
    p.add_argument("--dtype", default="auto", choices=["auto", "float32", "bfloat16"])
    p.add_argument("--device", default="auto", help="auto (cuda if available), cpu or cuda")
    p.add_argument("--load-4bit", action="store_true", help="QLoRA: 4-bit NF4 base (bitsandbytes, NVIDIA GPU only)")
    p.add_argument("--no-grad-checkpoint", dest="grad_checkpoint", action="store_false")
    p.add_argument("--merge", action="store_true", help="after training, write out/merged (base + adapter)")
    p.add_argument("--seed", type=int, default=13)
    return p


def main(argv: list[str] | None = None) -> int:
    a = build_parser().parse_args(argv)
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "true")
    train(a)
    if a.merge:
        merge(Path(a.base), Path(a.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
