"""Light tests for the fine-tune and packaging code: no downloads, no real training.

A tiny character tokenizer (with a Qwen-style chat template) and a tiny randomly initialized
Qwen3.5 text model stand in for the real ones.
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember.finetune import IGNORE, encode, encode_all, load_chats, split_prompt_answer  # noqa: E402
from ember.package import lora_deltas, lora_scale, match_base_key, modelfile, module_path  # noqa: E402
from ember.sft import SYSTEM  # noqa: E402

CHAT = [{"role": "system", "content": SYSTEM},
        {"role": "user", "content": "Review this code: eval(x)"},
        {"role": "assistant", "content": '{"verdict": "unsafe", "findings": []}'}]


class CharTokenizer:
    """One id per character; chat template shaped like Qwen3.5's (thinking off -> empty think block)."""
    vocab_size = 128

    def apply_chat_template(self, messages, tokenize=False, add_generation_prompt=False, enable_thinking=True):
        out = ""
        for i, m in enumerate(messages):
            body = m["content"]
            if m["role"] == "assistant" and i == len(messages) - 1:
                body = "<think>\n\n</think>\n\n" + body
            out += f"<|im_start|>{m['role']}\n{body}<|im_end|>\n"
        if add_generation_prompt:
            out += "<|im_start|>assistant\n" + ("" if enable_thinking else "<think>\n\n</think>\n\n")
        return out

    def __call__(self, text, add_special_tokens=False):
        return {"input_ids": [ord(c) % self.vocab_size for c in text]}


def test_prompt_answer_split_matches_the_inference_prompt():
    tok = CharTokenizer()
    prompt, answer = split_prompt_answer(tok, CHAT)
    # the prompt is what the server sends with think=false, ending in the empty think block
    assert prompt == tok.apply_chat_template(CHAT[:-1], add_generation_prompt=True, enable_thinking=False)
    assert prompt.endswith("<|im_start|>assistant\n<think>\n\n</think>\n\n")
    assert answer == CHAT[-1]["content"] + "<|im_end|>\n"  # trains the end-of-turn token too
    assert prompt + answer == tok.apply_chat_template(CHAT, add_generation_prompt=False)


def test_labels_mask_system_and_user_tokens():
    tok = CharTokenizer()
    ex = encode(tok, CHAT, max_len=10_000)
    prompt, answer = split_prompt_answer(tok, CHAT)
    n_p = len(prompt)
    assert len(ex["input_ids"]) == len(ex["labels"]) == n_p + len(answer)
    assert ex["labels"][:n_p] == [IGNORE] * n_p  # no loss on system or user text
    assert ex["labels"][n_p:] == ex["input_ids"][n_p:]  # loss on every answer token
    assert all(label != IGNORE for label in ex["labels"][n_p:])


def test_too_long_examples_are_skipped_not_cut():
    tok = CharTokenizer()
    n = len(encode(tok, CHAT, 10_000)["input_ids"])
    assert encode(tok, CHAT, n) is not None
    assert encode(tok, CHAT, n - 1) is None
    kept, skipped = encode_all(tok, [CHAT, CHAT], n - 1)
    assert kept == [] and skipped == 2


def test_load_chats_limit_and_validation(tmp_path):
    f = tmp_path / "train.jsonl"
    f.write_text("".join(json.dumps({"messages": CHAT, "job": "code"}) + "\n" for _ in range(5)), encoding="utf-8")
    assert len(load_chats(f)) == 5
    assert len(load_chats(f, limit=2)) == 2
    bad = tmp_path / "bad.jsonl"
    bad.write_text(json.dumps({"messages": CHAT[:2]}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="assistant"):
        load_chats(bad)


def test_modelfile_has_ember_defaults():
    mf = modelfile("./ember-0.8b-test.q8_0.gguf")
    assert mf.startswith("FROM ./ember-0.8b-test.q8_0.gguf\n")
    assert "RENDERER qwen3.5" in mf and "PARSER qwen3.5" in mf
    assert "PARAMETER temperature 0" in mf
    assert f'SYSTEM """{SYSTEM}"""' in mf


def test_adapter_keys_map_onto_the_multimodal_checkpoint():
    keys = ["model.language_model.layers.3.mlp.up_proj.weight", "mtp.layers.0.mlp.up_proj.weight",
            "model.visual.blocks.0.mlp.up_proj.weight", "model.language_model.layers.13.mlp.up_proj.weight"]
    assert module_path("base_model.model.model.layers.3.mlp.up_proj.lora_B.weight") == \
        ("model.layers.3.mlp.up_proj", "B")
    assert module_path("base_model.model.model.layers.3.mlp.up_proj.weight") is None
    assert match_base_key("model.layers.3.mlp.up_proj", keys) == "model.language_model.layers.3.mlp.up_proj.weight"
    with pytest.raises(KeyError):
        match_base_key("model.layers.7.mlp.up_proj", keys)


def test_lora_delta_is_scaled_b_times_a():
    torch = pytest.importorskip("torch")
    a, b = torch.randn(4, 6), torch.randn(5, 4)
    cfg = {"r": 4, "lora_alpha": 8}
    assert lora_scale(cfg) == 2.0
    d = lora_deltas({"base_model.model.model.layers.0.self_attn.q_proj.lora_A.weight": a,
                     "base_model.model.model.layers.0.self_attn.q_proj.lora_B.weight": b},
                    cfg, ["model.language_model.layers.0.self_attn.q_proj.weight"])
    assert torch.allclose(d["model.language_model.layers.0.self_attn.q_proj.weight"], 2.0 * b @ a)


def _tiny_model():
    torch = pytest.importorskip("torch")
    pytest.importorskip("peft")
    tf = pytest.importorskip("transformers")
    from transformers.models.qwen3_5 import Qwen3_5ForCausalLM, Qwen3_5TextConfig

    torch.manual_seed(0)
    cfg = Qwen3_5TextConfig(vocab_size=128, hidden_size=32, intermediate_size=64, num_hidden_layers=2,
                            layer_types=["linear_attention", "full_attention"], num_attention_heads=2,
                            num_key_value_heads=1, head_dim=16, linear_num_key_heads=2, linear_num_value_heads=2,
                            linear_key_head_dim=8, linear_value_head_dim=8, max_position_embeddings=512)
    return torch, tf, Qwen3_5ForCausalLM(cfg)


def test_answer_loss_equals_masked_full_loss_and_trains_only_lora():
    torch, _, model = _tiny_model()
    from ember.finetune import add_lora, answer_loss

    ex = encode(CharTokenizer(), CHAT, 10_000)
    model.eval()
    loss = answer_loss(model, ex)
    # reference: full logits, standard shifted cross-entropy with -100 masking
    with torch.no_grad():
        logits = model(input_ids=torch.tensor([ex["input_ids"]])).logits[0, :-1]
    ref = torch.nn.functional.cross_entropy(logits.float(), torch.tensor(ex["labels"][1:]), ignore_index=IGNORE)
    assert torch.allclose(loss, ref, atol=1e-4)

    peft_model = add_lora(model, rank=4)
    peft_model.train()
    answer_loss(peft_model, ex).backward()
    with_grad = {n for n, p in peft_model.named_parameters() if p.grad is not None}
    assert with_grad and all("lora_" in n for n in with_grad)
