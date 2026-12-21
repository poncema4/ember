"""Character-level tokenizer: the simplest possible way to turn text into numbers.

A language model only sees integers. A tokenizer maps text to a list of integer ids
("tokens") and back. Real models (Qwen, Claude) use sub-word tokenizers with tens of
thousands of pieces; here every distinct character is one token, so the vocabulary is
tiny (about 65 for Shakespeare) and the code fits on one screen.
"""
from __future__ import annotations

import json
from pathlib import Path


class CharTokenizer:
    def __init__(self, chars: list[str]):
        if len(set(chars)) != len(chars):
            raise ValueError("characters must be unique")
        self.chars = chars
        self.stoi = {ch: i for i, ch in enumerate(chars)}  # string -> id
        self.itos = {i: ch for i, ch in enumerate(chars)}  # id -> string

    @classmethod
    def from_text(cls, text: str) -> "CharTokenizer":
        """Build the vocabulary from every character that appears in the text."""
        if not text:
            raise ValueError("cannot build a tokenizer from empty text")
        return cls(sorted(set(text)))

    @property
    def vocab_size(self) -> int:
        return len(self.chars)

    def encode(self, text: str) -> list[int]:
        unknown = sorted({ch for ch in text if ch not in self.stoi})
        if unknown:
            raise ValueError(f"characters not in the vocabulary: {unknown!r}")
        return [self.stoi[ch] for ch in text]

    def decode(self, ids: list[int]) -> str:
        return "".join(self.itos[i] for i in ids)

    def save(self, path: Path) -> None:
        Path(path).write_text(json.dumps({"chars": self.chars}), encoding="utf-8")

    @classmethod
    def load(cls, path: Path) -> "CharTokenizer":
        return cls(json.loads(Path(path).read_text(encoding="utf-8"))["chars"])
