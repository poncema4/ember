"""Train the baby GPT on a text file, on the CPU.

Usage (from llm/):
    .venv/Scripts/python.exe -m baby.train --data ../data/baby/input.txt --out ../models/baby
    .venv/Scripts/python.exe -m baby.train --steps 50 --quick      # a fast smoke run

What happens:
- The text is encoded to token ids and split 90% train / 10% validation.
- Each step takes a random batch of windows from the train set. Each window's target is
  the same window shifted by one character (predict the next character everywhere).
- AdamW adjusts the weights to lower the loss.
- Every eval_interval steps we measure loss on held-out validation text. If validation loss
  stops falling while training loss keeps falling, the model is memorizing (overfitting).
- The best checkpoint (lowest validation loss) is saved with its config and tokenizer.
"""
from __future__ import annotations

import argparse
import json
import time
from dataclasses import asdict
from pathlib import Path

import torch

from .model import GPT, GPTConfig, estimate_random_loss
from .tokenizer import CharTokenizer

HERE = Path(__file__).resolve().parent
DEFAULT_DATA = HERE.parent.parent / "data" / "baby" / "input.txt"
DEFAULT_OUT = HERE.parent.parent / "models" / "baby"


def get_batch(data: torch.Tensor, block_size: int, batch_size: int, gen: torch.Generator):
    if len(data) <= block_size + 1:
        raise ValueError("not enough text for one training window; use more data or a smaller block_size")
    ix = torch.randint(len(data) - block_size - 1, (batch_size,), generator=gen)
    x = torch.stack([data[i:i + block_size] for i in ix])
    y = torch.stack([data[i + 1:i + 1 + block_size] for i in ix])
    return x, y


@torch.no_grad()
def estimate_loss(model: GPT, splits: dict[str, torch.Tensor], block_size: int, batch_size: int,
                  iters: int, gen: torch.Generator) -> dict[str, float]:
    model.eval()
    out = {}
    for name, data in splits.items():
        losses = torch.zeros(iters)
        for k in range(iters):
            x, y = get_batch(data, block_size, batch_size, gen)
            _, loss = model(x, y)
            losses[k] = loss.item()
        out[name] = losses.mean().item()
    model.train()
    return out


def train(args: argparse.Namespace) -> dict:
    torch.manual_seed(args.seed)
    gen = torch.Generator().manual_seed(args.seed)
    if args.threads:
        torch.set_num_threads(args.threads)

    text = Path(args.data).read_text(encoding="utf-8")
    tok = CharTokenizer.from_text(text)
    data = torch.tensor(tok.encode(text), dtype=torch.long)
    n = int(0.9 * len(data))
    splits = {"train": data[:n], "val": data[n:]}

    cfg = GPTConfig(vocab_size=tok.vocab_size, block_size=args.block_size, n_layer=args.n_layer,
                    n_head=args.n_head, n_embd=args.n_embd, dropout=args.dropout)
    model = GPT(cfg)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.1)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    print(f"vocab {tok.vocab_size} chars | {len(data):,} tokens | model {model.num_params()/1e6:.2f}M params")
    print(f"loss of random guessing: {estimate_random_loss(tok.vocab_size):.3f} (training should go well below this)")

    best_val = float("inf")
    history = []
    t0 = time.time()
    for step in range(args.steps + 1):
        if step % args.eval_interval == 0 or step == args.steps:
            losses = estimate_loss(model, splits, cfg.block_size, args.batch_size, args.eval_iters, gen)
            history.append({"step": step, **losses})
            print(f"step {step:5d} | train {losses['train']:.3f} | val {losses['val']:.3f} | {time.time()-t0:6.1f}s",
                  flush=True)
            if losses["val"] < best_val:
                best_val = losses["val"]
                torch.save({"model": model.state_dict(), "config": asdict(cfg), "step": step,
                            "val_loss": best_val}, out_dir / "ckpt.pt")
                tok.save(out_dir / "tokenizer.json")
        if step == args.steps:
            break
        x, y = get_batch(splits["train"], cfg.block_size, args.batch_size, gen)
        _, loss = model(x, y)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)  # stop rare huge updates
        opt.step()

    summary = {"best_val_loss": best_val, "steps": args.steps, "seconds": round(time.time() - t0, 1),
               "params": model.num_params(), "history": history}
    (out_dir / "train_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(f"done: best val loss {best_val:.3f}, saved to {out_dir}")
    return summary


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Train the baby GPT on the CPU")
    p.add_argument("--data", default=str(DEFAULT_DATA))
    p.add_argument("--out", default=str(DEFAULT_OUT))
    p.add_argument("--steps", type=int, default=3000)
    p.add_argument("--batch-size", type=int, default=32)
    p.add_argument("--block-size", type=int, default=128)
    p.add_argument("--n-layer", type=int, default=4)
    p.add_argument("--n-head", type=int, default=4)
    p.add_argument("--n-embd", type=int, default=128)
    p.add_argument("--dropout", type=float, default=0.1)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--eval-interval", type=int, default=250)
    p.add_argument("--eval-iters", type=int, default=20)
    p.add_argument("--threads", type=int, default=6, help="CPU threads (leave some free for the laptop)")
    p.add_argument("--seed", type=int, default=1337)
    p.add_argument("--quick", action="store_true", help="tiny model and few steps, for a smoke test")
    args = p.parse_args(argv)
    if args.quick:
        args.n_layer, args.n_head, args.n_embd, args.block_size = 2, 2, 32, 32
        args.eval_interval, args.eval_iters = max(1, args.steps // 2), 5
    return args


if __name__ == "__main__":
    train(parse_args())
