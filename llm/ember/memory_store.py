"""Ember's reference library, searchable by meaning (retrieval).

Reference notes (CWE entries, vulnerability classes, fixes) live as Markdown files in
data/reference/ (kept on the laptop). `build_index` splits them into chunks, turns each chunk
into a vector with the local embedding model, and saves data/reference_index.json. `search`
embeds a question the same way and returns the closest chunks (cosine similarity), which
Ember reads before answering.

Why retrieval: small models misremember details they were trained on (CWE numbers, exact
definitions). Looking them up keeps explanations accurate, and updating means editing a file.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[2]
FACTS_DIR = ROOT / "data" / "reference"
INDEX_PATH = ROOT / "data" / "reference_index.json"

Embedder = Callable[[list[str]], list[list[float]]]


@dataclass
class Hit:
    text: str
    source: str
    score: float


def chunk_markdown(text: str, max_chars: int = 600) -> list[str]:
    """Split on blank lines (paragraphs), merging small paragraphs up to max_chars."""
    paras = [p.strip() for p in text.replace("\r\n", "\n").split("\n\n") if p.strip()]
    chunks: list[str] = []
    cur = ""
    for p in paras:
        if len(p) > max_chars:  # a very long paragraph is split by sentences
            if cur:
                chunks.append(cur)
                cur = ""
            piece = ""
            for sentence in p.replace("\n", " ").split(". "):
                add = sentence if sentence.endswith(".") else sentence + "."
                if piece and len(piece) + len(add) + 1 > max_chars:
                    chunks.append(piece)
                    piece = add
                else:
                    piece = f"{piece} {add}".strip()
            if piece:
                chunks.append(piece)
            continue
        if cur and len(cur) + len(p) + 2 > max_chars:
            chunks.append(cur)
            cur = p
        else:
            cur = f"{cur}\n\n{p}" if cur else p
    if cur:
        chunks.append(cur)
    return chunks


def cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def build_index(embed: Embedder, facts_dir: Path = FACTS_DIR, index_path: Path = INDEX_PATH) -> int:
    facts_dir = Path(facts_dir)
    # Subfolders too (e.g. data/reference/cwe/); a folder's README.md is license/attribution text,
    # not reference content, so it is not indexed.
    files = sorted(f for f in facts_dir.rglob("*.md") if f.name.lower() != "readme.md")
    if not files:
        raise FileNotFoundError(f"no reference files (*.md) in {facts_dir}")
    items = []
    for f in files:
        for chunk in chunk_markdown(f.read_text(encoding="utf-8")):
            items.append({"text": chunk, "source": f.relative_to(facts_dir).as_posix()})
    vectors = embed([it["text"] for it in items])
    for it, v in zip(items, vectors):
        it["vector"] = v
    Path(index_path).parent.mkdir(parents=True, exist_ok=True)
    Path(index_path).write_text(json.dumps({"items": items}), encoding="utf-8")
    return len(items)


def load_index(index_path: Path = INDEX_PATH) -> list[dict]:
    p = Path(index_path)
    if not p.exists():
        raise FileNotFoundError(f"no reference index at {p}; run: python -m ember.cli index")
    return json.loads(p.read_text(encoding="utf-8"))["items"]


def search(question: str, embed: Embedder, items: list[dict], k: int = 4, min_score: float = 0.35) -> list[Hit]:
    if not question.strip() or not items:
        return []
    qv = embed([question])[0]
    scored = [Hit(it["text"], it["source"], cosine(qv, it["vector"])) for it in items]
    scored.sort(key=lambda h: h.score, reverse=True)
    return [h for h in scored[:k] if h.score >= min_score]
