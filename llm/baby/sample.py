"""Generate text from a trained baby GPT.

Usage (from llm/):
    .venv/Scripts/python.exe -m baby.sample --prompt "ROMEO:" --tokens 400
Temperature: lower (0.5) = safer and more repetitive, higher (1.2) = wilder.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import torch

from .model import GPT, GPTConfig
from .tokenizer import CharTokenizer
from .train import DEFAULT_OUT


def load(model_dir: Path) -> tuple[GPT, CharTokenizer]:
    model_dir = Path(model_dir)
    ckpt_path = model_dir / "ckpt.pt"
    if not ckpt_path.exists():
        raise FileNotFoundError(f"no trained model at {ckpt_path}; run baby.train first")
    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=True)
    model = GPT(GPTConfig(**ckpt["config"]))
    model.load_state_dict(ckpt["model"])
    model.eval()
    return model, CharTokenizer.load(model_dir / "tokenizer.json")


def sample(model: GPT, tok: CharTokenizer, prompt: str, tokens: int, temperature: float,
           top_k: int | None, seed: int) -> str:
    torch.manual_seed(seed)
    if not prompt:
        prompt = "\n"
    idx = torch.tensor([tok.encode(prompt)], dtype=torch.long)
    out = model.generate(idx, max_new_tokens=tokens, temperature=temperature, top_k=top_k)
    return tok.decode(out[0].tolist())


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Generate text from the baby GPT")
    p.add_argument("--model-dir", default=str(DEFAULT_OUT))
    p.add_argument("--prompt", default="\n")
    p.add_argument("--tokens", type=int, default=300)
    p.add_argument("--temperature", type=float, default=0.8)
    p.add_argument("--top-k", type=int, default=40)
    p.add_argument("--seed", type=int, default=7)
    a = p.parse_args(argv)
    model, tok = load(Path(a.model_dir))
    print(sample(model, tok, a.prompt, a.tokens, a.temperature, a.top_k, a.seed))


if __name__ == "__main__":
    main()
