"""Tiny client for the local Ollama server (no extra dependencies).

Ollama runs models on this laptop at http://127.0.0.1:11434. We use two endpoints:
- /api/embed  turns text into a vector of numbers (for searching facts by meaning)
- /api/chat   sends a conversation to a chat model (Qwen now, Ember after fine-tuning)
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
EMBED_MODEL = os.environ.get("EMBER_EMBED_MODEL", "nomic-embed-text")
CHAT_MODEL = os.environ.get("EMBER_CHAT_MODEL", "qwen3.5:2b")


class OllamaError(RuntimeError):
    pass


def _post(path: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        OLLAMA_URL + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise OllamaError(f"Ollama {path} returned {e.code}: {detail}") from e
    except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
        raise OllamaError(f"cannot reach Ollama at {OLLAMA_URL} ({e}); is Ollama running?") from e


def embed(texts: list[str], model: str = EMBED_MODEL, timeout: float = 120) -> list[list[float]]:
    if not texts:
        return []
    data = _post("/api/embed", {"model": model, "input": texts}, timeout)
    vectors = data.get("embeddings")
    if not isinstance(vectors, list) or len(vectors) != len(texts):
        raise OllamaError("unexpected /api/embed response")
    return vectors


def chat(messages: list[dict], model: str = CHAT_MODEL, timeout: float = 300,
         options: dict | None = None) -> str:
    payload = {"model": model, "messages": messages, "stream": False, "think": False}
    if options:
        payload["options"] = options
    data = _post("/api/chat", payload, timeout)
    msg = data.get("message") or {}
    content = msg.get("content")
    if not isinstance(content, str):
        raise OllamaError("unexpected /api/chat response")
    return content.strip()
