# llm/: developer reference

The Python side of Ember: data, training, packaging, scoring and retrieval. How it all fits together is explained in [docs/TRAINING.md](../docs/TRAINING.md) and [docs/EVALUATION.md](../docs/EVALUATION.md); this page lists the modules and their commands. All commands run from the `llm` folder.

## Setup

Python 3.12. Windows paths are shown; on macOS or Linux use `.venv/bin/` instead of `.venv/Scripts/`.

```
py -3.12 -m venv .venv
.venv/Scripts/python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/Scripts/python.exe -m pip install -r requirements.txt                # torch, numpy, pytest
.venv/Scripts/python.exe -m pip install -r requirements-finetune.txt       # transformers, peft, accelerate (pinned)
.venv/Scripts/python.exe -m pytest -q tests
```

`requirements-gpu.txt` adds what the GPU build needs on top (bitsandbytes for the 4-bit base, pyarrow for the Gandalf parquet files, the llama.cpp converter's packages). For a GPU build, install PyTorch with CUDA (from https://download.pytorch.org/whl/ for your driver) instead of the CPU build, then all three files.

## Modules

| Module | What it does |
|---|---|
| `ember/findings.py` | Ember's answer format (`verdict` + `findings`) and a forgiving parser for model replies |
| `ember/evaluate.py` | The prompt for each job (`build_prompt`, mirrored in `agent/src/securityPrompts.ts`) and the scorer |
| `ember/fetch_data.py` | Downloads the approved sources at the versions pinned in `ember/data_pins.json` and builds the splits and the corpus |
| `ember/datasets.py` | Converters from each labelled source to Ember's example format, with the split and de-duplication rules |
| `ember/comments.py` | Finds the comments in a code example and removes the ones that would give its label away, without touching the code |
| `ember/ood_agent.py` | Builds the out-of-distribution agent test set (test only, never trained on) from the CTF attacks and OpenAssistant prompts |
| `ember/collect_mcp_tools.py` | Reads MCP tool descriptions from pinned commits of each repository through `gh api`; nothing is executed |
| `ember/corpus.py` | Collects and cleans the pre-training corpus; stats and leak scan |
| `ember/pretrain.py` | Continued pre-training with LoRA (resumable) |
| `ember/sft.py` | Builds the fine-tuning chats from the splits; `--max-per-job` balances the mix |
| `ember/finetune.py` | LoRA fine-tuning with the loss on the answer only |
| `ember/package.py` | Merge, convert to GGUF, write the Modelfile, `ollama create` |
| `ember/build_model.py` | The whole build in one command (`python -m ember.build_model`) |
| `ember/release.py`, `ember/fetch_release.py` | Cut a model into parts for GitHub Releases; download, check and install it elsewhere |
| `ember/release_notes.py` | Writes the `report.md` and GitHub release notes in one layout for every size (`python -m ember.release_notes --meta meta.json --scores scores.json`) |
| `ember/data_release.py` | Pack the license-cleared processed data for a GitHub Release with its license files and NOTICE.md; download, check and unpack it into `data/` elsewhere |
| `ember/reference.py` | Builds the MITRE CWE reference notes |
| `ember/memory_store.py`, `ember/ollama_client.py`, `ember/cli.py` | Retrieval over the reference notes and a terminal chat with Ollama |
| `baby/` | A tiny GPT written from scratch, for learning how these models work inside |

## Labelled data

```
.venv/Scripts/python.exe -m ember.fetch_data splits            # every labelled source -> ../data/splits
.venv/Scripts/python.exe -m ember.datasets <source> <raw_dir> <out_dir>
```

`<source>` is `securecodepairs`, `gandalf`, `mcp_tools`, `zenodo_vuln_fn` or `zenodo_clean`. The out-of-distribution agent test set is built on its own with `.venv/Scripts/python.exe -m ember.ood_agent build` (writes `../data/splits/test.ood_agent.jsonl`, which training and the combined score skip; see [../docs/EVALUATION.md](../docs/EVALUATION.md#out-of-distribution-agent-test)). `fetch_data splits` needs the GitHub CLI signed in (`gh auth login`) for the MCP tool descriptions and the repository licenses; the other sources download without it. Each split file is JSON Lines: `{"job": "agent" | "code", "input": ..., "label": {"verdict": ..., "findings": [...]}, "source": ...}`.

## Reference notes

`ember/reference.py` turns MITRE's CWE list into one short note per weakness, `CWE-<id>.md` (description, consequences, top mitigations, a short example, related CWEs; under 4 KB each; MITRE's attribution and copyright line in every note). Deprecated entries are skipped. Download `cwec_latest.xml.zip` from https://cwe.mitre.org/data/downloads.html into `data/raw/cwe/`, then:

```
.venv/Scripts/python.exe -m ember.reference cwe ../data/raw/cwe/cwec_latest.xml.zip ../data/reference/cwe
```

It also writes `data/reference/cwe/README.md` with the CWE version, the date and the CWE Terms of Use. The download is treated as untrusted: parsed with `xml.etree` only, DOCTYPE and ENTITY declarations refused, zip member size capped. The agent's `/review` reads these notes directly by CWE id.

For the Python CLI, `python -m ember.cli index` embeds the notes (including subfolders; folder `README.md` files are skipped) with `nomic-embed-text` in Ollama, and `ask "..."` or `chat` answers with the closest notes in the prompt. `--show` prints what was retrieved; `--no-memory` answers without it.

## Pre-training corpus

```
.venv/Scripts/python.exe -m ember.corpus collect cwe              # MITRE CWE XML zip + terms
.venv/Scripts/python.exe -m ember.corpus collect capec            # MITRE CAPEC XML + terms
.venv/Scripts/python.exe -m ember.corpus collect attack           # ATT&CK Enterprise STIX JSON + license
.venv/Scripts/python.exe -m ember.corpus collect nvd              # NVD API, 5 requests per 30 s
GITHUB_TOKEN=... .venv/Scripts/python.exe -m ember.corpus collect ghsa   # GitHub REST API
.venv/Scripts/python.exe -m ember.corpus build                    # ../data/raw -> ../data/pretrain shards + manifest.json
.venv/Scripts/python.exe -m ember.corpus stats                    # documents, characters, rough tokens (chars / 4)
.venv/Scripts/python.exe -m ember.corpus leakscan                 # 13-word overlap with the held-out test splits
```

- **Resume-safe:** NVD and GHSA save one file per finished page and a `cursor.json`; rerun the same command to continue. Files already downloaded are kept.
- **Output:** `data/pretrain/<source>/<source>-NNNNN.txt`, UTF-8, one document per blank-line-separated block, about 20 M characters per shard. The first block of every shard is the source's license notice. `NOTICE.md` per folder; `manifest.json` lists source, license, where it was read, documents, characters, rough tokens and drops.
- **Untrusted data:** only allow-listed HTTPS hosts, size-capped downloads, `json` and `xml.etree` parsing only, XML with DOCTYPE or ENTITY refused, nothing from the downloads is executed.

## Continued pre-training

```
.venv/Scripts/python.exe -m ember.pretrain --base ../models/hf/Qwen3.5-2B --data ../data/pretrain \
    --out ../models/pretrain-2b --token-budget 10000000 --merge
```

Main options: `--token-budget` (0 = the whole corpus), `--sources` (only some corpus folders), `--block-size` (1024), `--batch-size` and `--grad-accum`, `--rank` (32), `--lr` (1e-4), `--save-every` (100 steps) and `--save-minutes` (15), `--device auto`, `--dtype auto`, `--load-4bit` (QLoRA, NVIDIA GPU only). `--merge` writes `<out>/merged`, the original checkpoint with the adapter added in, which `ember.finetune --base` and `ember.package --base` accept. Logs go to `<out>/train_log.jsonl`; rerunning the same command continues from the last checkpoint.

## Fine-tuning

```
.venv/Scripts/python.exe -m ember.sft ../data/splits ../data/sft --max-per-job 600
.venv/Scripts/python.exe -m ember.finetune --base ../models/hf/Qwen3.5-0.8B --data ../data/sft \
    --out ../models/ft-0.8b --epochs 1 --max-len 768 --grad-accum 8 --threads 8 \
    --val-limit 24 --eval-every 10 --eval-at-start
```

Main options: `--epochs`, `--lr` (2e-4), `--rank` (16; alpha defaults to twice the rank), `--max-len` (longer examples are skipped, never cut), `--limit` (first N training examples), `--max-steps` (for timing runs), `--dtype` (`float32`, `bfloat16` or `auto`), `--load-4bit`, `--device`. Qwen3.5 checkpoints include a vision part; only the text model is loaded and trained. Logs go to `<out>/train_log.jsonl`, the adapter to `<out>/adapter`.

## Packaging

`ember.package` needs three parts of llama.cpp:

```
git clone --depth 1 --filter=blob:none --sparse https://github.com/ggml-org/llama.cpp ../models/tools/llama.cpp
git -C ../models/tools/llama.cpp sparse-checkout set --no-cone /convert_hf_to_gguf.py /gguf-py/ /conversion/
.venv/Scripts/python.exe -m ember.package --base ../models/hf/Qwen3.5-0.8B --adapter ../models/ft-0.8b/adapter \
    --out ../models/ember-mini --llama-cpp ../models/tools/llama.cpp --name ember-mini
```

`--outtype` picks the GGUF type (default `q8_0`); a k-quant such as `Q4_K_M` also needs `--llama-quantize <path to llama-quantize>`. `--skip-create` writes the files without calling Ollama. Checked with llama.cpp at commit `6a72ead`. numpy may print "overflow encountered in divide" while quantizing; that comes from all-zero blocks and is harmless.

## Scoring

```
.venv/Scripts/python.exe -m ember.evaluate ../data/splits/test.securecodepairs.jsonl --model ember-mini --limit 60 --out scores.json
```

## One command for the whole build

```
python -m ember.build_model --size {mini,ember,pro,max} [--quick | --full] [--output DIR] [--plan] [--restart]
```

Runs every stage on an NVIDIA GPU computer and skips finished stages on a rerun. `--plan` prints the settings and time estimates; `--restart` forgets finished stages but keeps downloads and data. How the published models were built with it: [docs/TRAINING.md](../docs/TRAINING.md#how-the-published-models-were-built).

```
python -m ember.fetch_release --size pro            # newest ember-pro-YYYYMMDD release: download, check, ollama create
python -m ember.fetch_release --tag ember-pro-20261221 --no-create
```

```
python -m ember.data_release fetch                  # newest ember-data-YYYYMMDD release of poncema4/ember-data into data/ (SHA-256 checked)
python -m ember.data_release fetch --only splits-gandalf,eval-baseline
python -m ember.data_release notices                # save third-party license files (needs gh signed in)
python -m ember.data_release prepare --out ../output/data-release
```

## The baby GPT (`baby/`)

A complete, tiny language model written from scratch: a character tokenizer (`baby/tokenizer.py`), the transformer with causal self-attention (`baby/model.py`), the training loop with next-token prediction, cross-entropy loss and AdamW (`baby/train.py`) and sampling with temperature and top-k (`baby/sample.py`). It is not part of Ember's models; it shows how such models work inside.

```
.venv/Scripts/python.exe -m baby.train                 # needs a plain text file at data/baby/input.txt
.venv/Scripts/python.exe -m baby.sample --prompt "ROMEO:" --tokens 400
```

`--quick --steps 50` is a smoke test. Checkpoints go to `models/baby/`.

Measured on a laptop CPU (2026-12-20), 0.8 M parameters on the public-domain Tiny Shakespeare text (about 1 MB): validation loss 4.23 at step 0, 2.17 at 500, 1.92 at 1,000, 1.71 at 2,000 and 1.62 at 3,000 (train loss 1.41), in about 43 minutes. Random guessing over its 65 characters gives about 4.17. Sample after 3,000 steps:

```
ROMEO:
Good my lord: lord, let see with the mouthst be my stamful to throw?

Clown:
I'll why have play?

ESCALUS:
No, here behold think the secrently and many loves
```
