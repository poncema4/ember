"""The Files table in the release notes names the files exactly as they are uploaded."""

from ember.release_notes import default_files

META = {"size": "pro", "name": "ember-pro", "quant": "Q4_K_M", "parts": 2}


def test_uses_the_real_gguf_name_when_known():
    names = [f for f, _ in default_files({**META, "gguf": "ember-pro.Q4_K_M.gguf"})]
    assert names[:2] == ["ember-pro.Q4_K_M.gguf.part001", "ember-pro.Q4_K_M.gguf.part002"]


def test_falls_back_to_the_lowercase_name():
    names = [f for f, _ in default_files({**META, "parts": 1})]
    assert names[0] == "ember-pro.q4_k_m.gguf"
