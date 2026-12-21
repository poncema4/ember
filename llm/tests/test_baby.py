import sys
from pathlib import Path

import pytest
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from baby.model import GPT, GPTConfig, estimate_random_loss  # noqa: E402
from baby.sample import load, sample  # noqa: E402
from baby.tokenizer import CharTokenizer  # noqa: E402
from baby.train import get_batch, parse_args, train  # noqa: E402

TINY = GPTConfig(vocab_size=10, block_size=8, n_layer=1, n_head=2, n_embd=16, dropout=0.0)


def test_tokenizer_round_trip_and_unknown_chars(tmp_path):
    tok = CharTokenizer.from_text("hello world")
    assert tok.decode(tok.encode("hello")) == "hello"
    with pytest.raises(ValueError):
        tok.encode("xyz!")
    tok.save(tmp_path / "t.json")
    assert CharTokenizer.load(tmp_path / "t.json").chars == tok.chars
    with pytest.raises(ValueError):
        CharTokenizer.from_text("")


def test_model_shapes_and_loss():
    model = GPT(TINY)
    x = torch.randint(0, 10, (2, 8))
    logits, loss = model(x, x)
    assert logits.shape == (2, 8, 10)
    assert abs(loss.item() - estimate_random_loss(10)) < 0.5  # untrained ~ random guessing
    with pytest.raises(ValueError):
        model(torch.randint(0, 10, (1, 9)))  # longer than block_size


def test_attention_is_causal():
    """Changing a LATER token must not change predictions at EARLIER positions."""
    torch.manual_seed(0)
    model = GPT(TINY).eval()
    a = torch.tensor([[1, 2, 3, 4, 5, 6, 7, 8]])
    b = a.clone()
    b[0, 6] = 9
    la, _ = model(a)
    lb, _ = model(b)
    assert torch.allclose(la[0, :6], lb[0, :6], atol=1e-6)
    assert not torch.allclose(la[0, 6:], lb[0, 6:])


def test_generate_grows_sequence_past_block_size():
    model = GPT(TINY).eval()
    out = model.generate(torch.zeros((1, 1), dtype=torch.long), max_new_tokens=20, top_k=3)
    assert out.shape == (1, 21)
    with pytest.raises(ValueError):
        model.generate(torch.zeros((1, 1), dtype=torch.long), 1, temperature=0)


def test_batches_are_shifted_by_one():
    data = torch.arange(100)
    x, y = get_batch(data, 8, 4, torch.Generator().manual_seed(0))
    assert torch.equal(x[:, 1:], y[:, :-1])
    with pytest.raises(ValueError):
        get_batch(torch.arange(5), 8, 1, torch.Generator())


def test_quick_training_lowers_loss_and_saves_a_loadable_model(tmp_path):
    data = tmp_path / "t.txt"
    data.write_text("abcabcabcabc " * 400, encoding="utf-8")
    args = parse_args(["--data", str(data), "--out", str(tmp_path / "m"), "--steps", "60", "--quick",
                       "--threads", "2"])
    summary = train(args)
    first, last = summary["history"][0], summary["history"][-1]
    assert last["val"] < first["val"] - 0.5  # it actually learned the pattern
    model, tok = load(tmp_path / "m")
    text = sample(model, tok, "abc", 12, 0.8, 5, 1)
    assert text.startswith("abc") and len(text) == 15
