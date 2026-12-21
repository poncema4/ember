import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember.cli import build_messages  # noqa: E402
from ember.memory_store import (Hit, build_index, chunk_markdown, cosine, load_index,  # noqa: E402
                                search)

WORDS = ["school", "study", "code", "python", "game", "roblox", "math", "teach"]


def fake_embed(texts):
    """Bag-of-keywords vectors: enough to test ranking without a real model."""
    return [[float(t.lower().count(w)) + 0.01 for w in WORDS] for t in texts]


def test_chunking_merges_short_and_splits_long():
    text = "a.\n\nb.\n\n" + ("This is a sentence. " * 60)
    chunks = chunk_markdown(text, max_chars=200)
    assert chunks[0].startswith("a.")
    assert all(len(c) <= 220 for c in chunks)
    assert chunk_markdown("") == []


def test_cosine_basics():
    assert cosine([1, 0], [1, 0]) == pytest.approx(1.0)
    assert cosine([1, 0], [0, 1]) == pytest.approx(0.0)
    assert cosine([0, 0], [1, 1]) == 0.0


def test_index_and_search_find_the_right_fact(tmp_path):
    facts = tmp_path / "facts"
    facts.mkdir()
    (facts / "school.md").write_text("Marco studies at school. School and study.", encoding="utf-8")
    (facts / "games.md").write_text("Marco makes Roblox game projects. Game game.", encoding="utf-8")
    idx = tmp_path / "index.json"
    assert build_index(fake_embed, facts, idx) == 2
    hits = search("what does he study at school", fake_embed, load_index(idx), k=1, min_score=0.1)
    assert hits and hits[0].source == "school.md"
    assert search("   ", fake_embed, load_index(idx)) == []


def test_missing_facts_and_index_give_clear_errors(tmp_path):
    with pytest.raises(FileNotFoundError):
        build_index(fake_embed, tmp_path / "nope", tmp_path / "i.json")
    with pytest.raises(FileNotFoundError):
        load_index(tmp_path / "missing.json")


def test_messages_include_notes_only_when_found():
    with_notes = build_messages("q", [Hit("SQL injection is CWE-89.", "x.md", 0.9)])
    assert "Reference notes" in with_notes[0]["content"] and "CWE-89" in with_notes[0]["content"]
    without = build_messages("q", [])
    assert "Reference notes" not in without[0]["content"]
    assert without[-1] == {"role": "user", "content": "q"}


def test_index_reads_subfolders_and_skips_readme(tmp_path):
    facts = tmp_path / "ref"
    (facts / "cwe").mkdir(parents=True)
    (facts / "cwe" / "CWE-89.md").write_text("# CWE-89: SQL injection\nUse parameterized queries.", encoding="utf-8")
    (facts / "cwe" / "README.md").write_text("# License\nMITRE terms of use.", encoding="utf-8")
    idx = tmp_path / "i.json"
    assert build_index(fake_embed, facts, idx) == 1
    assert load_index(idx)[0]["source"] == "cwe/CWE-89.md"
