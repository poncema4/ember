"""ember.evaluate --cache: a scoring run stopped part-way keeps the replies it already has."""

from ember.evaluate import cached_asker


def test_cached_asker_reuses_replies_after_a_stop(tmp_path):
    calls = []

    def ask(job, text):
        calls.append(text)
        return f"reply to {text}"

    cache = tmp_path / "replies.jsonl"
    first = cached_asker(cache, "m", ask, {})
    assert first("code", "a") == "reply to a"
    with cache.open("a", encoding="utf-8") as f:
        f.write('{"key": "cut sho')  # a line cut short by a kill
    counter = {}
    second = cached_asker(cache, "m", ask, counter)
    assert second("code", "a") == "reply to a" and second("code", "b") == "reply to b"
    assert calls == ["a", "b"] and counter["hits"] == 1
    third = cached_asker(cache, "m", ask, {})
    assert third("code", "b") == "reply to b" and calls == ["a", "b"], "b was kept after the cut line"
    # Another model never reuses these replies.
    assert cached_asker(cache, "other-model", ask, {})("code", "a") == "reply to a" and calls == ["a", "b", "a"]
