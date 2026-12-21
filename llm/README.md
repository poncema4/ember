# llm/: the model side of Ember

## Phase 1: a baby GPT from scratch (`baby/`)

A complete, tiny language model written from scratch, to learn how models like Qwen and Claude work inside. It trains on a laptop CPU in about half an hour. It is a learning model: it learns the style of its training text, not facts or reasoning.

| File | What it teaches |
|---|---|
| `baby/tokenizer.py` | Text becomes numbers (one token per character here; real models use sub-word tokens) |
| `baby/model.py` | The transformer: embeddings, causal self-attention, MLP, residuals, LayerNorm, the output head, and text generation |
| `baby/train.py` | The training loop: next-token prediction, cross-entropy loss, AdamW, train/validation split, checkpoints |
| `baby/sample.py` | Generating text, with temperature and top-k |

### Setup (Windows)
```
cd llm
py -3.12 -m venv .venv
.venv/Scripts/python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/Scripts/python.exe -m pip install numpy pytest
```

### Train and sample
Put a plain text file at `data/baby/input.txt` (we used the public-domain Tiny Shakespeare, about 1 MB).
```
.venv/Scripts/python.exe -m baby.train                 # about 35 minutes on the CPU, 3000 steps
.venv/Scripts/python.exe -m baby.sample --prompt "ROMEO:" --tokens 400
.venv/Scripts/python.exe -m pytest -q tests            # unit tests (about 10 s)
```
`--quick --steps 50` runs a tiny smoke test. Checkpoints go to `models/baby/` (kept off GitHub).

### How to read the training log
- Loss starts near `ln(vocab size)`, about 4.17 for 65 characters: random guessing.
- Lower is better. Watch train and validation loss together: if validation stops falling while train keeps falling, the model is memorizing instead of learning.

### Results so far
| Run | Steps | Time (laptop CPU) | Best validation loss |
|---|---|---|---|
| Random guessing | 0 | | 4.17 |
| Short run | 800 | about 10 min | 1.99 |
| Full run | 3000 | about 43 min | **1.62** (train 1.41) |

Validation loss over the full run: 4.23 (step 0) → 2.17 (500) → 1.92 (1000) → 1.71 (2000) → 1.62 (3000). It was still improving slowly at the end, and train and validation stayed close (gap about 0.2), so the model is learning rather than memorizing. A bigger model or more steps would go lower.

Sample after 800 steps (prompt `ROMEO:`). It has learned the shape of a play (speaker names in capitals, line breaks, real words) but not spelling or meaning yet:
```
ROMEO:
God, my be swall, know!

QUEES EN ELETH:

Reche my thy frost me bord to wild, and is a chall.
```

Sample after 3000 steps. Real character names from the plays (ESCALUS, PRINCE EDWARD, POMPEY), mostly real words and Shakespeare-like phrasing, still no meaning. This is about what a 0.8M-parameter character model can do; Ember itself builds on a 2-billion-parameter pretrained model instead:
```
ROMEO:
Good my lord: lord, let see with the mouthst be my stamful to throw?

Clown:
I'll why have play?

ESCALUS:
No, here behold think the secrently and many loves
```

## Ember's retrieval and CLI (`ember/`)

| File | What it does |
|---|---|
| `ember/ollama_client.py` | Talks to the local Ollama server: `/api/embed` for search vectors, `/api/chat` for answers |
| `ember/memory_store.py` | Splits the reference notes in `data/reference/` into chunks, embeds them with `nomic-embed-text`, and finds the closest ones to a question (cosine similarity) |
| `ember/cli.py` | `python -m ember.cli index`, `ask "..."`, `chat`; `--no-memory` to compare, `--show` to see what was retrieved |
| `ember/findings.py` | Ember's one output format for both jobs (`verdict` + `findings`) and a forgiving parser for model replies |
| `ember/evaluate.py` | Scores a model on a held-out test file: format, accuracy, precision, recall, category hits, per job |
| `ember/datasets.py` | Converts approved datasets (see `docs/DATA.md`) into Ember's example format; strips comments like `// Vulnerable` that would give the answer away |

Build the code-review splits (after downloading SecureCodePairs into `data/raw/securecodepairs/`):

```
.venv/Scripts/python.exe -m ember.datasets securecodepairs ../data/raw/securecodepairs ../data/splits
```

## Reference library (`ember/reference.py`)

Ember looks up reference notes before answering. `ember/reference.py` builds them from MITRE's CWE list (approved for retrieval with attribution, see `docs/DATA.md`): one short note per weakness, `CWE-<id>.md`, with the description, common consequences, the top mitigations, a short example and related CWEs, each under 4 KB, with MITRE's attribution and copyright line. Deprecated entries are skipped. Download `cwec_latest.xml.zip` from https://cwe.mitre.org/data/downloads.html into `data/raw/cwe/`, then:

```
.venv/Scripts/python.exe -m ember.reference cwe ../data/raw/cwe/cwec_latest.xml.zip ../data/reference/cwe
```

It also writes `data/reference/cwe/README.md` with the CWE version, the date and the CWE Terms of Use. The download is treated as untrusted data (parsed with `xml.etree` only; DOCTYPE/ENTITY declarations are refused).

`memory_store.build_index` reads `data/reference/` including subfolders (folder `README.md` files are skipped), so after building the notes run `python -m ember.cli index` to make them searchable.

## Fine-tuning (`ember/finetune.py`, `ember/package.py`)

Phase 6 teaches a small base model Ember's two jobs and its one JSON answer format with LoRA (a small set of extra weights trained on top of a frozen base model). The same two scripts run on the laptop CPU (a short proof with the 0.8B model) and on a free Colab GPU (the real run with the 2B model).

How it trains:
- Data: `data/sft/{train,val}.jsonl` from `ember.sft` (system + user + assistant chats; the user turn is exactly the prompt the agent sends).
- The chat template comes from the base model's tokenizer with thinking switched off, so training sees the same prompt Ollama builds with `think: false`.
- Loss only on the assistant answer and its end-of-turn token: system and user tokens get label -100. Logits are computed only at answer positions (the vocabulary is 248k tokens).
- Examples longer than `--max-len` are skipped and counted, never cut (a cut answer would teach broken JSON).
- Qwen3.5 checkpoints are multimodal (`Qwen3_5ForConditionalGeneration`). `AutoModelForCausalLM` maps them to the text-only `Qwen3_5ForCausalLM` and loads only the language-model weights; the vision tower is never built.
- Fixed seed. Logs one JSON line per step and per validation pass to `<out>/train_log.jsonl`.

Setup (on top of the phase 1 setup):
```
.venv/Scripts/python.exe -m pip install -r requirements-finetune.txt
.venv/Scripts/python.exe -m ember.sft ../data/splits ../data/sft
.venv/Scripts/python.exe -c "from huggingface_hub import snapshot_download as d; d('Qwen/Qwen3.5-0.8B', local_dir='../models/hf/Qwen3.5-0.8B')"
```

### Laptop proof (CPU, Qwen3.5 0.8B)
Take the shared heavy-job lock first (one heavy job at a time on this laptop).
```
.venv/Scripts/python.exe -m ember.finetune --base ../models/hf/Qwen3.5-0.8B --data ../data/sft \
    --out ../models/ft-0.8b --limit 300 --epochs 1 --max-len 768 --grad-accum 8 --threads 8 \
    --val-limit 24 --eval-every 10 --eval-at-start
```
Use `--dtype float32` (the default) on this CPU: the i5-1335U has no bfloat16 hardware, and a bf16 run did not finish one 4-example step in 20 minutes. Measure first with `--limit 20 --grad-accum 4 --max-steps 5`.

Proof run (2026-12-21): 298 examples (2 skipped as longer than 768 tokens), 1 epoch, 38 steps of 8 examples, LoRA rank 16 on all linear layers (10.8M trainable of 763M), lr 2e-4. About 110 s per step (13.8 s per example), 77 minutes in total, peak RAM 3.9 GB. Validation loss on 24 examples: 1.042 (before) → 0.199 (step 10) → 0.183 (step 20) → 0.174 (step 30) → 0.173 (end).

Scored on the first 60 examples of `test.securecodepairs.jsonl` (30 unsafe, 30 safe), against the same base model from Ollama:

| Model | format_ok | accuracy | precision | recall | category_hit | time for 60 |
|---|---|---|---|---|---|---|
| `qwen3.5:0.8b` (base) | 0.917 | 0.483 | 0.527 | 0.967 | 0.0 | 697 s |
| `ember-0.8b-test` (300-example proof) | **1.000** | 0.533 | 0.750 | 0.100 | 0.0 | 152 s |

What this shows: the pipeline works end to end, and the fine-tune learned the answer format (every reply parses, answers are short, 4.6x faster). It does NOT show a better reviewer. The base model calls almost everything unsafe; the proof model calls almost everything safe. Only about 105 of its 300 training examples were code reviews, and SecureCodePairs examples come in near-identical vulnerable/fixed pairs, which a 0.8B model cannot learn to tell apart from so few. Neither model names the right CWE. The real run needs all the data, more epochs and the 2B model (below).

### Package into Ollama
Ollama 0.40.21 on Windows cannot run Qwen3.5 imported straight from safetensors (`FROM <folder>` goes to its MLX engine: "MLX runtime is not available"). The working route is GGUF:
1. merge the adapter into a copy of the original checkpoint (vision and MTP tensors kept, names unchanged),
2. convert with llama.cpp's `convert_hf_to_gguf.py` to q8_0 (text model only),
3. `ollama create` with Ollama's own `qwen3.5` renderer and parser, temperature 0 and Ember's system prompt.

`ember.package` does all three. It only needs three parts of llama.cpp:
```
git clone --depth 1 --filter=blob:none --sparse https://github.com/ggml-org/llama.cpp ../models/tools/llama.cpp
git -C ../models/tools/llama.cpp sparse-checkout set --no-cone /convert_hf_to_gguf.py /gguf-py/ /conversion/
.venv/Scripts/python.exe -m ember.package --base ../models/hf/Qwen3.5-0.8B --adapter ../models/ft-0.8b/adapter \
    --out ../models/ember-0.8b-test --llama-cpp ../models/tools/llama.cpp --name ember-0.8b-test
.venv/Scripts/python.exe -m ember.evaluate ../data/splits/test.securecodepairs.jsonl --model ember-0.8b-test --limit 60
```
(Checked with llama.cpp at commit 6a72ead. numpy may print "overflow encountered in divide" while quantizing; that comes from all-zero blocks and is harmless.)

### The real run on a free Colab GPU (Qwen3.5 2B, not run yet)
Runtime > Change runtime type > T4 GPU. Upload `llm/ember/` and `data/sft/` (data stays private: upload it to the Colab session, never to GitHub), then:
```
!pip install -q transformers==5.27.1 peft==0.22.0 accelerate==1.16.0
%cd /content/llm
!python -m ember.finetune --base Qwen/Qwen3.5-2B --data /content/data/sft --out /content/ft-2b \
    --epochs 2 --max-len 1024 --grad-accum 8 --dtype float32 --val-limit 100 --eval-every 50 --eval-at-start
!cd /content/ft-2b && zip -r adapter.zip adapter
```
`--device auto` (the default) uses the GPU when PyTorch sees one; on a T4 use `--dtype float32` (the T4 has no bf16; float16 training is not supported by the script). Download `adapter.zip`, unzip it to `models/ft-2b/adapter`, download `Qwen/Qwen3.5-2B` to `models/hf/Qwen3.5-2B` and run `ember.package` on the laptop as above with `--name ember`.

## Continued pre-training corpus (`ember/corpus.py`)

Before fine-tuning, Ember can keep training the base model (Qwen3.5) on plain security text with ordinary next-token prediction (domain-adaptive pre-training), so it picks up security vocabulary and facts. `ember/corpus.py` builds that text from licensed, human-written public sources (each one's license is recorded in `docs/DATA.md`):

| Source | What goes in |
|---|---|
| MITRE CWE | every non-deprecated weakness in full: description, extended description, background, consequences, detection methods, mitigations, demonstrative examples (with code), observed CVEs |
| MITRE CAPEC | every non-deprecated attack pattern: description, execution flow, prerequisites, skills, mitigations, examples, related CWEs |
| MITRE ATT&CK Enterprise | techniques and sub-techniques (description, tactics, platforms, detection) and mitigations; citation markers and links removed |
| NVD CVE records | id, publish date, affected products (from CPE), CWE ids with names, English description; rejected CVEs skipped |
| GitHub Advisory Database | reviewed advisories: id, CVE, severity, packages, CWEs, summary, details (Markdown), link to the advisory |

```
.venv/Scripts/python.exe -m ember.corpus collect capec            # MITRE CAPEC XML + terms
.venv/Scripts/python.exe -m ember.corpus collect attack           # ATT&CK Enterprise STIX JSON + license
.venv/Scripts/python.exe -m ember.corpus collect cwe              # MITRE CWE XML zip + terms
.venv/Scripts/python.exe -m ember.corpus collect nvd              # NVD API, 5 requests / 30 s, about an hour
GITHUB_TOKEN=... .venv/Scripts/python.exe -m ember.corpus collect ghsa   # GitHub REST API, about 15 minutes
.venv/Scripts/python.exe -m ember.corpus build                    # data/raw -> data/pretrain shards + manifest.json
.venv/Scripts/python.exe -m ember.corpus stats                    # docs, characters, rough tokens (chars / 4)
.venv/Scripts/python.exe -m ember.corpus leakscan                 # 13-word overlap with the held-out test splits
```

- **Resume-safe:** NVD and GHSA save one file per finished page and a `cursor.json`; rerun the same command to continue. CWE, CAPEC and ATT&CK files that are already downloaded are kept.
- **Output:** `data/pretrain/<source>/<source>-NNNNN.txt`, UTF-8, one document per blank-line-separated block (documents never contain a blank line), about 20 M characters per shard. The first block of every shard is the source's license notice, and every MITRE document also ends with MITRE's copyright line, as their terms require. `NOTICE.md` per folder; `manifest.json` lists source, license, where it was read, documents, characters, rough tokens and drops.
- **Cleaning:** HTML formatting tags and comments removed (but not inside code, so advisory payloads such as `<img onerror=...>` stay as written), whitespace collapsed outside code blocks, documents under 100 characters dropped, exact duplicates dropped (the whole document, or its main text: GitHub advisory details that repeat the NVD description keep only their summary).
- **Untrusted data:** only allow-listed HTTPS hosts, size-capped downloads, `json` / `xml.etree` parsing only, XML with DOCTYPE/ENTITY refused, nothing from the downloads is executed.
- **Size (built 2026-12-20):** 449,010 documents, 286.4 M characters, about 71.6 M tokens (chars / 4) in 18 shards: NVD 410,872 docs (~53.2 M tokens; 19,554 rejected CVEs and 20,247 repeated descriptions dropped), GitHub advisories 35,874 (~16.8 M; 1,413 duplicates dropped, mostly details that repeat NVD), CWE 957 (~0.93 M), CAPEC 557 (~0.40 M), ATT&CK 750 (~0.28 M).
- **Leak scan (2026-12-20):** none of the 496 held-out test examples in `data/splits/test.*.jsonl` shares a 13-word run with the corpus.
- **Not included:** OWASP Cheat Sheet Series (CC-BY-SA-4.0, share-alike: needs the owner's approval first) and GitHub's unreviewed advisories (mostly copies of NVD text).

## Continued pre-training (`ember/pretrain.py`)

Continued pre-training teaches the base model security text with plain next-token prediction, before the fine-tune teaches it Ember's answer format. It trains a LoRA adapter on the corpus above:

- Documents are taken in a random order fixed by `--seed` until `--token-budget` tokens are reached (0 = the whole corpus), joined with Qwen's `<|endoftext|>` token between documents and cut into blocks of `--block-size` tokens (1024). `--sources cwe capec` limits it to some corpus folders. The packed blocks are cached in `<out>/data/` and reused when the settings are the same.
- Loss on every token. The output layer and the loss run in chunks of 256 positions with recomputation, so the 248k-token vocabulary never needs full logits in memory.
- `--device auto`, `--dtype auto` (bfloat16 on GPUs that support it, float32 on the CPU), gradient checkpointing, and `--load-4bit` for a 4-bit base (QLoRA, NVIDIA GPU only; `ember.finetune` has the same switch).
- Logs train and validation loss, tokens per second and the time left to `<out>/train_log.jsonl`. Saves a resumable checkpoint every `--save-every` steps and every `--save-minutes` minutes; rerunning the same command continues from it.
- `--merge` writes `<out>/merged`: the original checkpoint with the adapter added in (same file layout as the download), which `ember.finetune --base` and `ember.package --base` accept.

```
.venv/Scripts/python.exe -m ember.pretrain --base ../models/hf/Qwen3.5-2B --data ../data/pretrain     --out ../models/pretrain-2b --token-budget 10000000 --merge
```

## One command for the whole build (`ember/build_model.py`)

`python -m ember.build_model --size {mini,ember,pro,max} [--quick | --full]` runs every step on an NVIDIA GPU computer: machine check, data (`ember/fetch_data.py`: labelled splits from the versions pinned in `ember/data_pins.json`, and the corpus), base model download, continued pre-training, the fine-tuning set, the fine-tune, GGUF packaging (Q8_0 for mini and ember; Q4_K_M via llama.cpp's `llama-quantize` for pro and max), scoring against the plain base model on every held-out test file, and the output folder. Finished stages are skipped on a rerun. `--plan` prints the settings and the time estimates. The Windows one-click scripts in `pc/` call it; see [docs/PC_TRAINING.md](../docs/PC_TRAINING.md). `ember/release.py` cuts the model into parts for GitHub Releases, and `ember/fetch_release.py` downloads, checks and installs it on another computer.
