"""LoRA supervised fine-tuning (phase 6): teach a small base model Ember's two jobs and its JSON format.

Input:  data/sft/{train,val}.jsonl from `ember.sft` (rows: {"messages": [system, user, assistant], ...})
Output: <out>/adapter/   the LoRA adapter (small, a few MB)
        <out>/merged/    optional (--merge): base + adapter as one Hugging Face model
        <out>/train_log.jsonl   one JSON line per logged step / evaluation

Training details:
- The chat template comes from the base model's tokenizer, with thinking switched off, so the
  prompt the model trains on is the prompt Ollama sends (`think: false`).
- Loss is computed ONLY on the assistant answer (and its end-of-turn token). System and user tokens
  get label -100, so the model is never trained to reproduce the prompt.
- Examples longer than --max-len tokens are skipped (and counted), never cut: a cut answer would
  teach broken JSON.
- Logits are computed only at the answer positions. The vocabulary is 248k tokens, so full logits
  for a 768-token example would cost about 760 MB on their own.
- Fixed seed for shuffling, LoRA init and dropout.

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.finetune --base Qwen/Qwen3.5-0.8B --data ../data/sft \\
        --out ../models/ft-0.8b --limit 300 --epochs 1 --max-len 768 --threads 8 --merge
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys
import time
from pathlib import Path

IGNORE = -100


# ----------------------------------------------------------------------------- data (no torch needed)

def load_chats(path: Path, limit: int = 0) -> list[list[dict]]:
    """Read an SFT file into a list of message lists. Each must end with an assistant turn."""
    chats = []
    for n, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        row = json.loads(line)
        msgs = row.get("messages")
        if not isinstance(msgs, list) or len(msgs) < 2 or msgs[-1].get("role") != "assistant":
            raise ValueError(f"{path} line {n}: needs messages ending with an assistant turn")
        for m in msgs:
            if m.get("role") not in ("system", "user", "assistant") or not isinstance(m.get("content"), str):
                raise ValueError(f"{path} line {n}: bad message {m!r:.80}")
        chats.append(msgs)
        if limit and len(chats) >= limit:
            break
    return chats


def _render(tokenizer, messages: list[dict], add_generation_prompt: bool) -> str:
    kwargs = dict(tokenize=False, add_generation_prompt=add_generation_prompt)
    try:
        return tokenizer.apply_chat_template(messages, enable_thinking=False, **kwargs)
    except TypeError:  # templates without a thinking switch
        return tokenizer.apply_chat_template(messages, **kwargs)


def split_prompt_answer(tokenizer, messages: list[dict]) -> tuple[str, str]:
    """(prompt text, answer text) from the tokenizer's chat template.

    prompt = everything before the assistant answer, including the generation header the server
             adds at inference time (for Qwen3.5 with thinking off: an empty <think></think> block).
    answer = the assistant content plus whatever the template closes the turn with (<|im_end|>...).
    """
    content = messages[-1]["content"]
    prompt = _render(tokenizer, messages[:-1], add_generation_prompt=True)
    full = _render(tokenizer, messages, add_generation_prompt=False)
    at = full.rfind(content)
    if at < 0:
        raise ValueError("chat template dropped the assistant content")
    tail = full[at + len(content):]
    return prompt, content + tail


def encode(tokenizer, messages: list[dict], max_len: int) -> dict | None:
    """Token ids and labels for one chat; labels are -100 on every prompt token. None if too long."""
    prompt, answer = split_prompt_answer(tokenizer, messages)
    p_ids = tokenizer(prompt, add_special_tokens=False)["input_ids"]
    a_ids = tokenizer(answer, add_special_tokens=False)["input_ids"]
    if not a_ids:
        raise ValueError("empty answer")
    ids = p_ids + a_ids
    if len(ids) > max_len:
        return None
    return {"input_ids": ids, "labels": [IGNORE] * len(p_ids) + list(a_ids)}


def encode_all(tokenizer, chats: list[list[dict]], max_len: int) -> tuple[list[dict], int]:
    out, skipped = [], 0
    for msgs in chats:
        ex = encode(tokenizer, msgs, max_len)
        if ex is None:
            skipped += 1
        else:
            out.append(ex)
    return out, skipped


# ----------------------------------------------------------------------------- model

def resolve_device_dtype(device: str = "auto", dtype: str = "float32") -> tuple[str, str]:
    """'auto' device -> cuda when PyTorch sees an NVIDIA GPU, else cpu. 'auto' dtype -> bfloat16 on a
    CUDA GPU that supports it (RTX 30xx and newer), float32 everywhere else (CPUs without bf16
    hardware, and older GPUs such as the T4)."""
    import torch

    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else "cpu"
    if dtype == "auto":
        dtype = "bfloat16" if device.startswith("cuda") and torch.cuda.is_bf16_supported() else "float32"
    return device, dtype


def load_base(base: str, dtype: str = "float32", device: str = "cpu", load_4bit: bool = False):
    """Load the base model text-only.

    Qwen3.5 checkpoints are multimodal (Qwen3_5ForConditionalGeneration: a vision tower plus the
    language model). AutoModelForCausalLM maps the qwen3_5 config to the text-only causal LM and
    loads just the language-model weights; the vision tower is never built, which saves RAM.

    load_4bit: QLoRA. The frozen base weights are stored in 4-bit NF4 (bitsandbytes, CUDA only) and
    computed in `dtype`; the LoRA weights stay in full precision. A 9B model then needs about 6 GB
    of GPU memory for its weights instead of 18 GB.
    """
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    tok = AutoTokenizer.from_pretrained(base)
    if load_4bit:
        if not device.startswith("cuda"):
            raise SystemExit("--load-4bit needs an NVIDIA GPU (bitsandbytes 4-bit runs on CUDA only)")
        from transformers import BitsAndBytesConfig

        q = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_use_double_quant=True,
                               bnb_4bit_compute_dtype=getattr(torch, dtype))
        model = AutoModelForCausalLM.from_pretrained(base, dtype=getattr(torch, dtype), quantization_config=q,
                                                     device_map={"": torch.device(device).index or 0})
        return tok, model
    model = AutoModelForCausalLM.from_pretrained(base, dtype=getattr(torch, dtype)).to(device)
    return tok, model


def prepare_for_training(model, grad_checkpoint: bool, load_4bit: bool):
    """Gradient checkpointing (recompute activations in the backward pass: much less memory for a
    little more time). For a 4-bit base the frozen weights are only frozen, not upcast: peft's
    prepare_model_for_kbit_training would turn the bf16 embeddings and output layer into float32,
    which for the 9B model (248k-token vocabulary, untied) adds about 8 GB of GPU memory."""
    if load_4bit:
        for param in model.parameters():
            param.requires_grad_(False)
    if grad_checkpoint:
        model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
        model.enable_input_require_grads()
    return model


def fmt_duration(seconds: float) -> str:
    """Plain-language duration: '45 s', '12 min', '3 h 05 min'."""
    seconds = max(0, int(round(seconds)))
    if seconds < 90:
        return f"{seconds} s"
    minutes = seconds // 60
    if minutes < 90:
        return f"{minutes} min"
    return f"{minutes // 60} h {minutes % 60:02d} min"


def add_lora(model, rank: int, alpha: int | None = None, dropout: float = 0.05):
    from peft import LoraConfig, get_peft_model

    cfg = LoraConfig(r=rank, lora_alpha=alpha or 2 * rank, lora_dropout=dropout,
                     target_modules="all-linear", task_type="CAUSAL_LM")
    return get_peft_model(model, cfg)


def answer_loss(model, ex: dict):
    """Mean cross-entropy over the answer tokens only, computing logits only where needed."""
    import torch
    import torch.nn.functional as F

    dev = next(model.parameters()).device
    ids = torch.tensor([ex["input_ids"]], device=dev)
    labels = torch.tensor(ex["labels"], device=dev)
    # position t predicts token t+1: keep positions whose NEXT token is an answer token
    targets = labels[1:]
    keep = torch.nonzero(targets != IGNORE).squeeze(-1)
    out = model(input_ids=ids, logits_to_keep=keep, use_cache=False)
    logits = out.logits[0]
    if logits.shape[0] != keep.shape[0]:  # model ignored logits_to_keep: slice ourselves
        logits = logits[keep]
    return F.cross_entropy(logits.float(), targets[keep])


def evaluate_loss(model, examples: list[dict]) -> float | None:
    import torch

    if not examples:
        return None
    model.eval()
    with torch.no_grad():
        total = sum(float(answer_loss(model, ex)) for ex in examples)
    model.train()
    return total / len(examples)


# ----------------------------------------------------------------------------- training

def train(a) -> dict:
    import torch

    random.seed(a.seed)
    torch.manual_seed(a.seed)
    if a.threads:
        torch.set_num_threads(a.threads)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    log_f = (out / "train_log.jsonl").open("a", encoding="utf-8")

    def log(rec: dict):
        rec = {"time": round(time.time() - t0, 1), **rec}
        line = json.dumps(rec)
        print(line, flush=True)
        log_f.write(line + "\n")
        log_f.flush()

    t0 = time.time()
    device, dtype = resolve_device_dtype(a.device, a.dtype)
    tok, model = load_base(a.base, dtype, device, a.load_4bit)
    model = prepare_for_training(model, a.grad_checkpoint, a.load_4bit)
    model = add_lora(model, a.rank, a.alpha, a.dropout)
    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    total = sum(p.numel() for p in model.parameters())

    data = Path(a.data)
    train_ex, skipped = encode_all(tok, load_chats(data / "train.jsonl", a.limit), a.max_len)
    val_ex, val_skipped = encode_all(tok, load_chats(data / "val.jsonl", a.val_limit), a.max_len)
    random.Random(a.seed).shuffle(train_ex)
    log({"event": "start", "base": a.base, "device": device, "dtype": dtype, "train": len(train_ex),
         "train_skipped_too_long": skipped,
         "val": len(val_ex), "val_skipped_too_long": val_skipped, "trainable_params": trainable,
         "total_params": total, "args": vars(a)})

    steps_per_epoch = math.ceil(len(train_ex) / a.grad_accum)
    total_steps = steps_per_epoch * a.epochs
    if a.max_steps:
        total_steps = min(total_steps, a.max_steps)
    opt = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad], lr=a.lr, weight_decay=0.0)
    warmup = max(1, int(total_steps * 0.05))
    sched = torch.optim.lr_scheduler.LambdaLR(
        opt, lambda s: min((s + 1) / warmup, 0.5 * (1 + math.cos(math.pi * min(s, total_steps) / total_steps))))

    if a.eval_at_start:
        log({"event": "eval", "step": 0, "val_loss": evaluate_loss(model, val_ex)})
    model.train()
    step, done = 0, False
    step_times: list[float] = []
    for epoch in range(a.epochs):
        order = list(range(len(train_ex)))
        random.Random(a.seed + epoch).shuffle(order)
        for i in range(0, len(order), a.grad_accum):
            ts = time.time()
            batch = [train_ex[j] for j in order[i:i + a.grad_accum]]
            loss_sum = 0.0
            for ex in batch:
                loss = answer_loss(model, ex) / len(batch)
                loss.backward()
                loss_sum += float(loss)
            torch.nn.utils.clip_grad_norm_([p for p in model.parameters() if p.requires_grad], 1.0)
            opt.step()
            sched.step()
            opt.zero_grad(set_to_none=True)
            step += 1
            step_times.append(time.time() - ts)
            avg = sum(step_times[-20:]) / len(step_times[-20:])
            log({"event": "step", "step": step, "of": total_steps, "epoch": epoch, "train_loss": round(loss_sum, 4),
                 "lr": sched.get_last_lr()[0], "sec": round(step_times[-1], 2),
                 "eta": fmt_duration(avg * (total_steps - step))})
            if a.eval_every and step % a.eval_every == 0 and step < total_steps:
                log({"event": "eval", "step": step, "val_loss": evaluate_loss(model, val_ex)})
            if step >= total_steps:
                done = True
                break
        if done:
            break

    log({"event": "eval", "step": step, "val_loss": evaluate_loss(model, val_ex)})
    model.save_pretrained(out / "adapter")
    tok.save_pretrained(out / "adapter")
    if a.merge:
        merged = model.merge_and_unload()
        merged.save_pretrained(out / "merged")
        tok.save_pretrained(out / "merged")
    result = {"event": "done", "steps": step, "seconds": round(time.time() - t0, 1), "out": str(out)}
    log(result)
    log_f.close()
    return result


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="ember-finetune", description="LoRA SFT on Ember's chat data")
    p.add_argument("--base", default="Qwen/Qwen3.5-0.8B", help="Hugging Face id or local path")
    p.add_argument("--data", default="../data/sft", help="folder with train.jsonl and val.jsonl")
    p.add_argument("--out", required=True)
    p.add_argument("--epochs", type=int, default=1)
    p.add_argument("--lr", type=float, default=2e-4)
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=int, default=0, help="LoRA alpha (default 2 x rank)")
    p.add_argument("--dropout", type=float, default=0.05)
    p.add_argument("--max-len", type=int, default=1024)
    p.add_argument("--limit", type=int, default=0, help="use only the first N training examples")
    p.add_argument("--val-limit", type=int, default=40)
    p.add_argument("--grad-accum", type=int, default=8, help="examples per optimizer step")
    p.add_argument("--max-steps", type=int, default=0, help="stop after N optimizer steps (timing runs)")
    p.add_argument("--eval-every", type=int, default=0)
    p.add_argument("--eval-at-start", action="store_true")
    p.add_argument("--threads", type=int, default=0)
    p.add_argument("--dtype", default="float32", choices=["float32", "bfloat16", "auto"],
                   help="float32 on CPUs without bf16 hardware (bf16 was >100x slower on the i5-1335U); bfloat16 on GPU; "
                        "auto = bfloat16 on a GPU that supports it, else float32")
    p.add_argument("--load-4bit", action="store_true",
                   help="QLoRA: keep the frozen base in 4-bit NF4 (bitsandbytes, NVIDIA GPU only)")
    p.add_argument("--device", default="auto", help="auto (cuda if available), cpu or cuda")
    p.add_argument("--no-grad-checkpoint", dest="grad_checkpoint", action="store_false")
    p.add_argument("--merge", action="store_true", help="also save base + adapter merged")
    p.add_argument("--seed", type=int, default=13)
    return p


def main(argv: list[str] | None = None) -> int:
    a = build_parser().parse_args(argv)
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    train(a)
    return 0


if __name__ == "__main__":
    sys.exit(main())
