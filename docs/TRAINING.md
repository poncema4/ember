# How Ember is trained

Ember starts from a Qwen3.5 base model ([MODELS.md](MODELS.md)) and is trained in two steps, then packaged for Ollama and scored:

1. **Continued pre-training** on plain security text (CVE records, advisories, MITRE's weakness and attack catalogs), so the model picks up security vocabulary and facts.
2. **Supervised fine-tuning** on labelled examples of both jobs, so it answers in Ember's JSON format with a safe/unsafe verdict and findings.
3. **Packaging** into a GGUF model file and an Ollama model.
4. **Scoring** against the plain base model on held-out tests ([EVALUATION.md](EVALUATION.md)).

All four run in one command, `python -m ember.build_model` ([Building on a GPU](#building-on-a-gpu)). How the published models were built, on what hardware and how long it took, is at the [end of this page](#how-the-published-models-were-built). Each step can also be run on its own; the commands are below and in [llm/README.md](../llm/README.md).

Both training steps use **LoRA**: the base model's weights stay frozen and a small set of extra weights is trained on top of them (rank 32 for pre-training, rank 16 for fine-tuning, on every linear layer). That keeps training within the memory of one consumer GPU.

## The training data rules

- Every source is public, has a license that allows commercial use, and has a documented origin. Each one is recorded with its license, where it came from and when it was checked in [DATA.md](DATA.md).
- **No AI-generated data.** A dataset produced by an AI model is not used, and no output of an AI assistant or hosted model is ever used as training data. Where a source mixes human text with model output (Lakera's Gandalf data has a model-answer column), only the human-written part is read.
- **No personal data collected on purpose.** Email addresses in the advisory text of the pre-training corpus (NVD, GitHub advisories) are replaced with `<email>` when the corpus is built ([DATA.md](DATA.md#rules)).
- Licenses that require attribution get it: MITRE's copyright notice is in every MITRE document and every corpus shard, and each GitHub advisory links back to its page.
- Data is downloaded and built locally and is never committed; the processed data whose licenses allow it is published as a GitHub Release ([DATA.md](DATA.md#data-release)). The labelled sources are pinned to exact versions in `llm/ember/data_pins.json`, so a rebuild on another computer produces the same training, validation and test splits.

## Step 1: continued pre-training

**The corpus.** `python -m ember.corpus` downloads and cleans five sources into plain-text shards in `data/pretrain/`:

| Source | What goes in | Documents | Approximate tokens |
|---|---|---|---|
| NVD CVE records | id, date, affected products, CWE ids and names, English description | 410,872 | 53.2 M |
| GitHub Advisory Database (reviewed) | id, CVE, severity, packages, CWEs, summary, details, link | 35,874 | 16.8 M |
| MITRE CWE | every weakness in full: description, consequences, detection, mitigations, code examples, observed CVEs | 957 | 0.93 M |
| MITRE CAPEC | every attack pattern: description, execution flow, prerequisites, mitigations, examples, related CWEs | 557 | 0.40 M |
| MITRE ATT&CK Enterprise | techniques, sub-techniques and mitigations | 750 | 0.28 M |
| **Total** (built 2026-12-20) | | **449,010** | **about 71.6 M** |

Token counts here are characters divided by 4, a rough rule for English text. Cleaning removes HTML formatting (but not inside code, so attack payloads stay as written), drops documents under 100 characters and drops exact duplicates; rejected CVEs and CVE descriptions repeated word for word are dropped too.

**How it trains** (`python -m ember.pretrain`):

- Documents are shuffled in an order fixed by a seed and taken until the size's token budget is reached, joined with an end-of-text token and cut into blocks of 1,024 tokens. About 1% of the blocks (at most 64) is held out to measure validation loss.
- The model learns to predict the next token of the text, with the loss on every token.
- Each optimizer step sees 16 blocks (16,384 tokens). Learning rate 1e-4.
- A checkpoint is saved every 100 steps and at least every 15 minutes, so an interrupted run continues where it stopped.
- At the end, the adapter is merged into a copy of the base model, which becomes the starting point for fine-tuning.

**Token budgets per size.** A quick build trains on a random slice of the corpus (the same slice every time); a full build trains on all of it.

| Size | Quick build | Full build |
|---|---|---|
| Mini | 2 M tokens | whole corpus (about 71.6 M) |
| Ember | 10 M tokens | whole corpus |
| Pro | 10 M tokens | whole corpus |
| Max | 10 M tokens | whole corpus |

## Step 2: supervised fine-tuning with LoRA

**The examples.** `python -m ember.sft` turns the labelled splits ([DATA.md](DATA.md)) into chats of three turns:

- a short system message ("You are Ember, a security checker. Answer with only the requested JSON. Do not call tools."),
- the user turn: **exactly the prompt the agent sends** for `/check` or `/review`, with the input to check,
- the assistant turn: the correct answer as compact JSON (verdict and findings).

Training on the same prompt the product sends is what makes the fine-tune carry over to real use.

**A balanced mix (`--max-per-job`).** The two jobs have different amounts of data: 656 training examples for code review and 1,854 for agent security (splits of 2026-12-21). Without a cap the larger job dominates and a small model learns the smaller job poorly. `--max-per-job N` takes at most N training examples per job, split as evenly as the data allows between safe and unsafe answers. Building the set fails when a job has only safe or only unsafe training examples, because a model trained that way learns to always give the same answer.

**How it trains** (`python -m ember.finetune`):

- The chat is laid out with the base model's own chat template, with thinking switched off, so training sees the same prompt Ollama builds at run time.
- **The loss is computed only on the answer.** The system and user tokens are masked out, so the model learns to answer, not to repeat the prompt.
- Examples longer than the length limit (1,024 tokens in the build) are skipped and counted, never cut, because a cut answer would teach broken JSON.
- 8 examples per optimizer step, learning rate 2e-4, LoRA rank 16, fixed seed. Validation loss is measured at the start and every 50 steps on up to 100 validation examples.

**Examples and passes per size:**

| Size | Quick: examples per job | Quick: passes over the data | Full: examples per job | Full: passes over the data |
|---|---|---|---|---|
| Mini | 400 | 3 | 1,000 | 4 |
| Ember | 600 | 2 | 1,400 | 3 |
| Pro | 800 | 2 | 1,800 | 3 |
| Max | 1,000 | 1 | 1,800 | 2 |

When a job has fewer examples than the cap, all of them are used (code review has 656).

**4-bit base (QLoRA).** Ember Max, and Ember Pro on a GPU with less than 12 GB, keep the frozen base in 4-bit form while the LoRA weights train in full precision, so a 9B model fits in 16 GB of GPU memory.

## Step 3: packaging for Ollama

`python -m ember.package`:

1. merges the fine-tuned adapter into a copy of the original base checkpoint (file layout and names unchanged),
2. converts it to a GGUF model file with llama.cpp's converter (text model only): Q8_0 for Mini and Ember, Q4_K_M for Pro and Max (with llama.cpp's `llama-quantize`),
3. writes a Modelfile with Ollama's own Qwen3.5 chat format, temperature 0 and Ember's system prompt, and runs `ollama create`.

GGUF is used because Ollama on Windows cannot run Qwen3.5 imported directly from the Hugging Face files (checked with Ollama 0.40.21). The llama.cpp converter is pinned to commit `6a72ead` in `data_pins.json`.

## Step 4: scoring

The build scores the new model and the plain base model from Ollama's library (for example `qwen3.5:4b` for Ember Pro) on every held-out test example, writes `scores.json` and `report.md`, and states plainly whether the new model makes the right safe/unsafe call more often than the base. Details: [EVALUATION.md](EVALUATION.md).

## Laptop or GPU

| | Laptop CPU | Computer with an NVIDIA GPU |
|---|---|---|
| How | The individual commands below | One command, `python -m ember.build_model` ([Building on a GPU](#building-on-a-gpu)) |
| Steps | Fine-tuning, packaging and scoring (no continued pre-training) | All four steps |
| Sizes | Measured with Mini (0.8B) | All four |
| Number format | 32-bit floats (on the measured laptop, a bfloat16 run did not finish one step in 20 minutes; its CPU has no bfloat16 hardware) | bfloat16 when the GPU supports it, 4-bit base for Max |
| Measured | Fine-tune of 300 examples on the 0.8B model: 77 minutes, 3.9 GB peak RAM (2026-12-21) | Pre-training 10 M tokens in 1 h 13 min (2B) to 3 h 43 min (9B) on an RTX 5070 Ti, see [How the published models were built](#how-the-published-models-were-built) |

### Training on a laptop CPU

The measured run (2026-12-21, laptop with an Intel Core i5-1335U, 8 threads): 298 examples (2 skipped as longer than 768 tokens), one pass, 38 steps of 8 examples, LoRA rank 16 on all linear layers (10.8 M trainable weights out of 763 M), learning rate 2e-4. About 110 seconds per step, 77 minutes in total, peak RAM 3.9 GB. Validation loss on 24 examples: 1.042 before training, 0.199 after 10 steps, 0.183 after 20, 0.174 after 30 and 0.173 at the end. Its scores are in [EVALUATION.md](EVALUATION.md#results).

The commands, from the `llm` folder (Windows paths; on macOS or Linux use `.venv/bin/`):

```
.venv/Scripts/python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/Scripts/python.exe -m pip install -r requirements.txt -r requirements-finetune.txt pyarrow
.venv/Scripts/python.exe -m ember.fetch_data splits                 # labelled data -> data/splits
.venv/Scripts/python.exe -m ember.sft ../data/splits ../data/sft
.venv/Scripts/python.exe -c "from huggingface_hub import snapshot_download as d; d('Qwen/Qwen3.5-0.8B', local_dir='../models/hf/Qwen3.5-0.8B')"
.venv/Scripts/python.exe -m ember.finetune --base ../models/hf/Qwen3.5-0.8B --data ../data/sft \
    --out ../models/ft-0.8b --limit 300 --epochs 1 --max-len 768 --grad-accum 8 --threads 8 \
    --val-limit 24 --eval-every 10 --eval-at-start
.venv/Scripts/python.exe -m ember.package --base ../models/hf/Qwen3.5-0.8B --adapter ../models/ft-0.8b/adapter \
    --out ../models/ember-mini --llama-cpp ../models/tools/llama.cpp --name ember-mini
.venv/Scripts/python.exe -m ember.evaluate ../data/splits/test.securecodepairs.jsonl --model ember-mini
```

These are the settings of the measured run; add `--max-per-job N` to `ember.sft` for a balanced mix. `ember.fetch_data splits` needs the GitHub CLI signed in (`gh auth login`), because the MCP tool descriptions and repository licenses are read through it. `ember.package` needs three parts of llama.cpp; [llm/README.md](../llm/README.md#packaging) shows how to fetch only those. `--limit 20 --max-steps 5` makes a short timing run first.

### Building on a GPU

```
python -m ember.build_model --size {mini,ember,pro,max} [--quick | --full]
```

It runs ten stages: check the computer, data, base model download, continued pre-training, fine-tuning set, fine-tune, llama.cpp tools, packaging, scoring and output. Finished stages are skipped on a rerun, so a stopped build continues. `--plan` prints the settings and time estimates without doing anything.

## How the published models were built

Ember, Ember Pro and Ember Max were built with `python -m ember.build_model` (quick builds) on one desktop computer: an NVIDIA RTX 5070 Ti with 16 GB of GPU memory, an AMD Ryzen 9 9950X3D and 32 GB of RAM. Ember Mini was built on a laptop CPU with the individual commands ([Training on a laptop CPU](#training-on-a-laptop-cpu)).

**Measured times** on that GPU, from the training logs of Ember Pro and Ember Max ([results/training](../results/README.md#training-logs-training)) and, for Ember, its release report (Ember's losses and times are recorded there only):

| Size | Pre-training (10 M tokens) | Speed | Fine-tune | Whole build, data already downloaded |
|---|---|---|---|---|
| Ember | 1 h 13 min | about 2,270 tokens/s | 14 min | not recorded |
| Pro | 2 h 43 min | about 1,020 tokens/s | 24 min | not recorded |
| Max | 3 h 43 min | about 740 tokens/s | 17 min (1 epoch) | 4 h 18 min |

**Quick and full settings.** The published releases are quick builds. A full build (`--full`) trains on the whole corpus with more examples and epochs.

| Size | Mode | Pre-training text | Fine-tuning examples (at most per job) | Epochs | Model file | Trains with |
|---|---|---|---|---|---|---|
| Mini | quick | 2 M tokens | 400 | 3 | Q8_0 | bf16 LoRA |
| Ember | quick | 10 M tokens | 600 | 2 | Q8_0 | bf16 LoRA |
| Pro | quick | 10 M tokens | 800 | 2 | Q4_K_M | bf16 LoRA |
| Max | quick | 10 M tokens | 1,000 | 1 | Q4_K_M | 4-bit base (QLoRA) |
| Mini | full | whole corpus (about 72 M tokens) | 1,000 | 4 | Q8_0 | bf16 LoRA |
| Ember | full | whole corpus | 1,400 | 3 | Q8_0 | bf16 LoRA |
| Pro | full | whole corpus | 1,800 | 3 | Q4_K_M | bf16 LoRA |
| Max | full | whole corpus | 1,800 | 2 | Q4_K_M | 4-bit base (QLoRA) |

**QLoRA for Max.** Ember Max uses a 4-bit base (QLoRA) so that a 9B model fits in 16 GB of GPU memory: the frozen base weights are stored in 4 bits and only the small LoRA weights are trained in full precision. Ember Pro switches to the same method by itself on a card with less than 12 GB.

**Building a size yourself.** On a computer with an NVIDIA GPU (6 GB or more for Mini, 8 GB for Ember and Pro, 12 GB for Max) and Python 3.12, from the `llm` folder: install PyTorch with CUDA from https://download.pytorch.org/whl/ for your driver, then `pip install -r requirements.txt -r requirements-finetune.txt -r requirements-gpu.txt`. Sign in to the GitHub CLI once (`gh auth login`), because the safe agent-security examples (real MCP tool descriptions) are read through it. Then run `python -m ember.build_model --size <mini|ember|pro|max>`. The model, its Modelfile, `report.md`, `scores.json` and the training logs land in `output/<size>/`, and the model is added to Ollama when Ollama is installed. `python -m ember.release prepare ../output/<size>` cuts the model into parts with a manifest for a GitHub release.
