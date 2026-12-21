"""Light tests for continued pre-training: packing, budget slicing, the chunked loss, resume and merge.
No downloads: a character tokenizer and a tiny randomly initialized Qwen3.5 text model stand in."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember import pretrain as pt  # noqa: E402

EOT = 1


class CharTok:
    """One id per character (ids 2..127); id 1 is the end-of-text separator."""
    eos_token_id = EOT

    def get_vocab(self):
        return {"<|endoftext|>": EOT}

    def __call__(self, texts, add_special_tokens=False):
        one = isinstance(texts, str)
        ids = [[2 + ord(c) % 126 for c in t] for t in ([texts] if one else texts)]
        return {"input_ids": ids[0] if one else ids}


def write_corpus(root: Path, docs_per_source: dict[str, list[str]]) -> Path:
    for src, docs in docs_per_source.items():
        d = root / src
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{src}-00000.txt").write_text("LICENSE NOTICE BLOCK\n\n" + "\n\n".join(docs) + "\n", encoding="utf-8")
    return root


def corpus(tmp_path, n=40):
    return write_corpus(tmp_path / "pretrain", {
        "cwe": [f"CWE doc {i}: " + "weakness text " * (3 + i % 5) for i in range(n)],
        "nvd": [f"CVE-2024-{1000 + i} " + "vulnerability text " * (2 + i % 7) for i in range(n)],
    })


# ----------------------------------------------------------------------------- packing + slicing

def test_pack_puts_a_separator_after_every_doc_and_cuts_full_blocks():
    blocks = pt.pack([[5, 6, 7], [8, 9], [10]], sep=EOT, block_size=4)
    flat = [5, 6, 7, EOT, 8, 9, EOT, 10, EOT]
    assert blocks == [flat[0:4], flat[4:8]]  # the last partial block (just EOT) is dropped
    assert all(len(b) == 4 for b in blocks)


def test_pack_stops_at_the_token_budget():
    docs = [[i + 2] * 10 for i in range(20)]
    blocks = pt.pack(docs, sep=EOT, block_size=8, token_budget=40)
    assert len(blocks) == 5 and sum(map(len, blocks)) == 40


def test_shards_skip_the_license_block_and_filter_by_source(tmp_path):
    root = corpus(tmp_path, n=3)
    shards = pt.list_shards(root)
    assert [s.parent.name for s in shards] == ["cwe", "nvd"]
    index = pt.scan_docs(shards)
    assert len(index) == 6  # 3 docs per source, the license notice is not a document
    assert [s.parent.name for s in pt.list_shards(root, ["nvd"])] == ["nvd"]
    with pytest.raises(SystemExit):
        pt.list_shards(root, ["ghsa"])


def test_budget_slice_is_deterministic_and_seed_dependent(tmp_path):
    index = pt.scan_docs(pt.list_shards(corpus(tmp_path)))
    a = pt.choose_docs(index, token_budget=500, seed=13)
    b = pt.choose_docs(index, token_budget=500, seed=13)
    c = pt.choose_docs(index, token_budget=500, seed=14)
    assert a == b and a != c
    chars = {(si, di): n for si, di, n in index}
    picked = sum(chars[k] for k in a)
    assert picked >= 500 * pt.SELECT_MARGIN * pt.CHARS_PER_TOKEN  # enough text for the budget...
    assert picked - chars[a[-1]] < 500 * pt.SELECT_MARGIN * pt.CHARS_PER_TOKEN  # ...and no more than needed
    assert sorted(pt.choose_docs(index, 0, 13)) == sorted((si, di) for si, di, _ in index)  # 0 = everything


def test_build_blocks_exact_budget_cache_and_determinism(tmp_path):
    np = pytest.importorskip("numpy")
    root = corpus(tmp_path)
    tok = CharTok()
    arr1, meta1 = pt.build_blocks(tok, "char", root, tmp_path / "a", token_budget=512, block_size=64, seed=13,
                                  log=lambda m: None)
    assert arr1.shape == (8, 64) and meta1["tokens"] == 512
    assert int((np.asarray(arr1) == EOT).sum()) > 0  # documents are separated
    arr2, _ = pt.build_blocks(tok, "char", root, tmp_path / "b", 512, 64, 13, log=lambda m: None)
    assert np.array_equal(np.asarray(arr1), np.asarray(arr2))  # same seed, same blocks
    arr3, _ = pt.build_blocks(tok, "char", root, tmp_path / "c", 512, 64, 99, log=lambda m: None)
    assert not np.array_equal(np.asarray(arr1), np.asarray(arr3))
    msgs = []
    pt.build_blocks(tok, "char", root, tmp_path / "a", 512, 64, 13, log=msgs.append)
    assert any("reusing" in m for m in msgs)  # cached
    msgs.clear()
    pt.build_blocks(tok, "char", root, tmp_path / "a", 256, 64, 13, log=msgs.append)
    assert any("changed" in m for m in msgs)  # settings changed -> packed again


def test_split_blocks_is_seeded_and_disjoint():
    tr, va = pt.split_blocks(500, seed=13)
    assert len(va) == 5 and not set(tr) & set(va) and sorted(tr + va) == list(range(500))
    assert pt.split_blocks(500, 13) == (tr, va)
    assert pt.split_blocks(10_000, 13, max_val=64)[1].__len__() == 64


def test_batch_rows_cover_each_epoch_once():
    train = list(range(40))
    seen = [r for s in range(5) for r in pt.batch_rows(train, s, 8, seed=13)[1]]
    assert sorted(seen) == train
    assert pt.batch_rows(train, 5, 8, 13)[0] == 1  # step 5 is in the second epoch


# ----------------------------------------------------------------------------- model parts

def _tiny():
    torch = pytest.importorskip("torch")
    pytest.importorskip("peft")
    pytest.importorskip("transformers")
    from transformers.models.qwen3_5 import Qwen3_5ForCausalLM, Qwen3_5TextConfig

    torch.manual_seed(0)
    cfg = Qwen3_5TextConfig(vocab_size=128, hidden_size=32, intermediate_size=64, num_hidden_layers=2,
                            layer_types=["linear_attention", "full_attention"], num_attention_heads=2,
                            num_key_value_heads=1, head_dim=16, linear_num_key_heads=2, linear_num_value_heads=2,
                            linear_key_head_dim=8, linear_value_head_dim=8, max_position_embeddings=512)
    return torch, Qwen3_5ForCausalLM(cfg)


def test_chunked_loss_equals_the_standard_causal_lm_loss():
    torch, model = _tiny()
    model.eval()
    ids = torch.randint(2, 128, (2, 50))
    with torch.no_grad():
        ref = model(input_ids=ids, labels=ids).loss
        got = pt.block_loss(model, ids, chunk=7)  # chunk does not divide 49 positions evenly
    assert torch.allclose(got, ref, atol=1e-5)


def test_chunked_loss_backprops_into_lora_only():
    torch, model = _tiny()
    from ember.finetune import add_lora

    peft_model = add_lora(model, rank=4)
    peft_model.train()
    pt.block_loss(peft_model, torch.randint(2, 128, (2, 32)), chunk=8).backward()
    with_grad = {n for n, p in peft_model.named_parameters() if p.grad is not None}
    assert with_grad and all("lora_" in n for n in with_grad)


def _args(tmp_path, out, **kw):
    argv = ["--base", str(tmp_path / "base"), "--data", str(tmp_path / "pretrain"), "--out", str(out),
            "--token-budget", "2048", "--block-size", "32", "--batch-size", "2", "--grad-accum", "2",
            "--val-blocks", "4", "--eval-every", "0", "--save-every", "2", "--save-minutes", "0",
            "--rank", "4", "--lr", "1e-3", "--device", "cpu", "--dtype", "float32", "--threads", "2",
            "--max-steps", "4"]
    for k, v in kw.items():
        argv += [f"--{k.replace('_', '-')}", str(v)]
    return pt.build_parser().parse_args(argv)


def _loader_from(base_dir):
    def load(a, device, dtype):
        from transformers import AutoModelForCausalLM

        return CharTok(), AutoModelForCausalLM.from_pretrained(str(base_dir)), "char"
    return load


def _adapter(out):
    from safetensors.torch import load_file

    return load_file(str(Path(out) / "adapter" / "adapter_model.safetensors"))


def test_resume_continues_exactly_where_it_stopped(tmp_path, monkeypatch):
    torch, model = _tiny()
    corpus(tmp_path, n=60)
    model.save_pretrained(tmp_path / "base")
    load = _loader_from(tmp_path / "base")

    straight = pt.train(_args(tmp_path, tmp_path / "straight"), loader=load)
    assert straight["steps"] == 4

    real_save = pt.save_checkpoint

    def save_then_crash(model, opt, sched, step, out):
        real_save(model, opt, sched, step, out)
        raise KeyboardInterrupt  # the power goes out right after the step-2 checkpoint

    monkeypatch.setattr(pt, "save_checkpoint", save_then_crash)
    with pytest.raises(KeyboardInterrupt):
        pt.train(_args(tmp_path, tmp_path / "resumed"), loader=load)
    assert json.loads((tmp_path / "resumed" / "checkpoint" / "state.json").read_text())["step"] == 2
    monkeypatch.setattr(pt, "save_checkpoint", real_save)
    again = pt.train(_args(tmp_path, tmp_path / "resumed"), loader=load)
    assert again["steps"] == 4
    assert not (tmp_path / "resumed" / "checkpoint").exists()  # removed once finished

    a, b = _adapter(tmp_path / "straight"), _adapter(tmp_path / "resumed")
    assert a.keys() == b.keys()
    assert all(torch.allclose(a[k], b[k], atol=1e-6) for k in a)
    log = [json.loads(x) for x in (tmp_path / "resumed" / "train_log.jsonl").read_text().splitlines()]
    assert [r["event"] for r in log if r["event"] in ("start", "resume")] == ["start", "resume"]
    assert all("tokens_per_s" in r and "eta" in r for r in log if r["event"] == "step")

    # a finished run is not trained again
    assert pt.train(_args(tmp_path, tmp_path / "resumed"), loader=load).get("skipped")


def test_merge_writes_a_full_model_equal_to_base_plus_adapter(tmp_path):
    torch, model = _tiny()
    from peft import PeftModel
    from transformers import AutoModelForCausalLM

    corpus(tmp_path, n=60)
    model.save_pretrained(tmp_path / "base")
    pt.train(_args(tmp_path, tmp_path / "run", max_steps=2), loader=_loader_from(tmp_path / "base"))
    merged = pt.merge(tmp_path / "base", tmp_path / "run")
    assert (merged / "MERGED").exists() and (merged / "config.json").exists()

    ids = torch.randint(2, 128, (1, 20))
    ref_model = PeftModel.from_pretrained(AutoModelForCausalLM.from_pretrained(str(tmp_path / "base")),
                                          str(tmp_path / "run" / "adapter")).merge_and_unload().eval()
    got_model = AutoModelForCausalLM.from_pretrained(str(merged)).eval()  # what finetune --base loads
    with torch.no_grad():
        assert torch.allclose(got_model(input_ids=ids).logits, ref_model(input_ids=ids).logits, atol=1e-4)
        base = AutoModelForCausalLM.from_pretrained(str(tmp_path / "base")).eval()
        # the trained adapter really changed the weights (LoRA B starts at zero)
        assert not torch.allclose(got_model(input_ids=ids).logits, base(input_ids=ids).logits, atol=1e-6)
    assert pt.merge(tmp_path / "base", tmp_path / "run") == merged  # second call reuses it
