# How Ember is trained

This page explains the ideas behind Ember's training. The exact settings, commands and data counts are in [TRAINING.md](../TRAINING.md), how the published models were built in [TRAINING.md](../TRAINING.md#how-the-published-models-were-built), and every data source in [DATA.md](../DATA.md).

## The pipeline at a glance

```
  Qwen3.5 base model            (general language and code, from Hugging Face)
          |
          v
  1. Continued pre-training     reads security text: CVE records, advisories,
          |                     MITRE CWE, CAPEC and ATT&CK
          v
  2. Fine-tuning (LoRA)         learns the two jobs from labelled examples,
          |                     answering in Ember's JSON format
          v
  3. Packaging                  one GGUF model file + an Ollama Modelfile
          |
          v
  4. Exam                       held-out tests, scored against the plain base model
          |
          v
  GitHub Release                model file, checksums, Modelfile, report, scores
```

On a GPU computer one command, `python -m ember.build_model`, runs all of it ([TRAINING.md](../TRAINING.md#building-on-a-gpu)).

## Step 1: continued pre-training

**What it is.** Pre-training is how a language model learns language in the first place: it reads text and, at every position, tries to predict the next token. Each wrong guess nudges its parameters. The Qwen team has already done this on a very large amount of general text. *Continued* pre-training does more of the same, but only on text from one field, so the model picks up that field's vocabulary and facts.

**What Ember reads.** Plain security text from five public sources, about 71.6 million tokens in total ([TRAINING.md](../TRAINING.md#step-1-continued-pre-training), [DATA.md](../DATA.md#pre-training-text)):

| Source | What it teaches |
|---|---|
| NVD CVE records | Real vulnerabilities: which products, which weakness (CWE), what happened |
| GitHub Advisory Database (reviewed) | Vulnerabilities in open-source packages, with summaries and details |
| MITRE CWE | Every weakness type: description, consequences, detection, mitigations, code examples |
| MITRE CAPEC | Attack patterns: how attacks are carried out and how to stop them |
| MITRE ATT&CK Enterprise | Attacker techniques and their mitigations |

There are no questions and answers here, only text. The goal is knowledge, not behaviour: after this step the model knows more about security but still does not know Ember's jobs or answer format.

**Quick and full builds.** A quick build reads a fixed random slice of the corpus; a full build reads all of it.

| | Quick build | Full build |
|---|---|---|
| Pre-training text | 10 M tokens for Ember, Pro and Max; 2 M for Mini | the whole corpus, about 72 M tokens |
| Fine-tuning examples per job (at most) | 400 to 1,000, by size | 1,000 to 1,800, by size |
| Passes over the fine-tuning data | 1 to 3, by size | 2 to 4, by size |
| Measured on one RTX 5070 Ti | pre-training from 1 h 13 min (Ember) to 3 h 43 min (Max); the whole Max build took 4 h 18 min | not used for the published models |

The published models are quick builds; their measured times are in [TRAINING.md](../TRAINING.md#how-the-published-models-were-built). The trade-off is simple: the full build sees about seven times more security text and more examples, so it can learn more, but it takes several times longer. Whether the extra time buys a better score is decided by the exam, not assumed.

## Step 2: fine-tuning with LoRA

**What fine-tuning is.** Supervised fine-tuning teaches behaviour by example. Each training example is a short conversation:

1. a system message: "You are Ember, a security checker. Answer with only the requested JSON. Do not call tools."
2. the user message: exactly the prompt the terminal sends for `/check` or `/review`, with the input to check,
3. the assistant message: the correct answer, as JSON with the verdict and findings.

The model is trained to produce the third message given the first two. Only the answer counts toward the training signal, so the model learns to answer rather than to repeat the question. Because the user message is the very prompt the terminal sends, what the model learns carries over directly to real use.

**Balanced examples.** The labelled data comes from four sources ([DATA.md](../DATA.md#labelled-examples-fine-tuning-and-testing)): vulnerable and fixed code pairs for the code job, and prompt-injection attacks plus real MCP tool descriptions for the agent job. The build takes the same number of examples from each job (up to a cap per size) and, within each job, splits them as evenly as the data allows between safe and unsafe answers. This matters because a model shown mostly "unsafe" answers learns to say "unsafe" to everything, and a model shown mostly one job learns the other one poorly. An early laptop run showed exactly this problem, which is why balancing was added ([EVALUATION.md](../EVALUATION.md#first-fine-tuned-ember-08b-2026-12-21)).

**What LoRA is.** Changing all of a model's billions of parameters needs a great deal of memory. **LoRA** (Low-Rank Adaptation) avoids that. The original parameters are frozen, and a small set of extra parameters is added beside the model's layers and trained instead. The extra parameters learn a correction to what the frozen layers do. For the 0.8B model, the LoRA layer had 10.8 million trainable parameters next to 763 million frozen ones, about 1.4% ([TRAINING.md](../TRAINING.md#training-on-a-laptop-cpu)).

LoRA has two useful effects:

- **Training fits on one consumer GPU,** or, for the smallest size, even on a laptop CPU.
- **The base model's general knowledge is kept.** The original parameters are never changed, so what Qwen3.5 learned about language and code is still there. The LoRA correction steers behaviour toward the two jobs without overwriting the rest.

Ember uses LoRA for both training steps. After each step the LoRA layer is merged into a copy of the model, so the result is again one ordinary model.

**QLoRA (4-bit base).** For Ember Max, and for Ember Pro on a GPU with less than 12 GB of memory, the frozen base is held in memory in a 4-bit form while the small LoRA layer trains at full precision. This is called QLoRA and lets a 9B model train in 16 GB of GPU memory ([TRAINING.md](../TRAINING.md#step-2-supervised-fine-tuning-with-lora)).

## Step 3: packaging

The fine-tuned model is converted into a **GGUF** file, the single-file model format that llama.cpp and Ollama run, and quantized (Q8_0 or Q4_K_M; see [models and sizes](models-and-sizes.md#quantization-q8_0-and-q4_k_m)). Next to it goes a **Modelfile**, Ollama's recipe for the model: which GGUF file to load, the chat format, temperature 0 (so the same input always gets the same answer) and Ember's system prompt. `ollama create` turns the two into an installed model ([TRAINING.md](../TRAINING.md#step-3-packaging-for-ollama)).

For publishing, the GGUF file is cut into parts under 2 GB when needed, and a `manifest.json` records the size and SHA-256 checksum of every part and of the whole file. The terminal checks all of them before it installs a model ([MODELS.md](../MODELS.md#where-ember-sizes-come-from)).

## Step 4: the exam

Finally the new model and the plain Qwen3.5 model of the same size answer the same held-out test examples, which were never used in training, and the build writes a side-by-side report. This exam, not the training loss, decides whether a model is any good. It is explained in [how Ember is tested](how-ember-is-tested.md).

## What loss is

While a model trains, the build prints a number called the **loss**. Loss measures how surprised the model is by the correct next token: if the model gave the right token a high probability, the loss is low; if the right token seemed unlikely to it, the loss is high. Training turns the parameters to make the loss smaller. Lower is better, and a loss falling over time means the model is learning.

There are two kinds:

- **Training loss** is measured on the examples the model is learning from right now.
- **Validation loss** is measured on a small set of examples held aside and never trained on. It is the more honest number: a model can lower its training loss by memorising, but only real learning lowers the validation loss too. When training loss keeps falling and validation loss rises, the model is memorising (overfitting).

Loss has limits as a measure of quality:

- **Losses from different steps are not comparable.** Pre-training loss is measured on free-flowing advisory text, which is hard to predict word for word. Fine-tuning loss is measured only on short JSON answers, which follow a fixed pattern and are much easier to predict. A fine-tuning loss of 0.1 next to a pre-training loss of 1.5 does not mean the model got fifteen times better.
- **Losses from different fine-tuning runs are not directly comparable either.** Each run measures its validation loss on its own set of examples (24, 40 or up to 100 of them, with a different mix of jobs and lengths), so two runs can show different losses for reasons that have nothing to do with which model is better.
- **Low loss does not mean right answers.** The JSON answer is mostly fixed wording (`{"verdict": "unsafe", "findings": [...`). A model can predict all of that perfectly, and so reach a low loss, while still getting the one word that matters, `safe` or `unsafe`, wrong. That is exactly what happened in the first laptop fine-tune: its validation loss fell from 1.042 to 0.173, yet it caught only 3 of 30 vulnerable code examples ([EVALUATION.md](../EVALUATION.md#first-fine-tuned-ember-08b-2026-12-21)).

That is why the exam on held-out tests, not the loss, decides quality.

## Recorded losses per size

| Size | Built on | Continued pre-training: validation loss, first to last | Fine-tuning: validation loss, first to last | Source |
|---|---|---|---|---|
| Ember Mini | laptop CPU | not done (fine-tune only) | final 0.179 (measured once, at the end, on 40 validation examples); training loss 0.702 at the first step, 0.164 at the last | release `ember-mini-20261221`; `results/training/2026-12-21_ember-mini_train_log.jsonl` |
| Ember | NVIDIA GPU (RTX 5070 Ti), quick build | 2.429 to 1.546 (9,928,704 tokens, 1 h 13 min) | 0.624 to 0.099 (1,200 examples, 2 epochs, 14 min) | release `ember-20261221` |
| Ember Pro | NVIDIA GPU (RTX 5070 Ti), quick build | 1.972 to 1.318 (9,928,704 tokens, 2 h 43 min) | 0.461 to 0.072 (1,456 examples, 2 epochs, 24 min) | release `ember-pro-20261221`; `results/training/2026-12-21_ember-pro_*_log.jsonl` |
| Ember Max | NVIDIA GPU (RTX 5070 Ti), quick build, 4-bit base (QLoRA) | 1.847 to 1.258 (9,928,704 tokens, 3 h 43 min) | 0.583 to 0.069 (1,656 examples, 1 epoch, 17 min) | release `ember-max-20261222`; `results/training/2026-12-22_ember-max_*_log.jsonl` |

The release notes are shown by `gh release view <tag> --repo poncema4/ember`. Remember the limits above when reading this table: the numbers say each run learned, not which model is better.

## Why Ember Mini differs from the other sizes

Ember Mini was built differently from the sizes built on a GPU:

| | Ember Mini (release `ember-mini-20261221`) | Ember, Ember Pro, Ember Max |
|---|---|---|
| Hardware | a laptop CPU (Intel Core i5-1335U), no GPU | an NVIDIA GPU |
| Continued pre-training | none | yes (10 M tokens in a quick build) |
| Fine-tuning | 1,358 balanced examples (at most 700 per job), 1,342 of them within the 768-token length limit, one pass, 5 h 10 min | balanced examples per the size's plan, 1 to 4 passes |
| Number format while training | 32-bit floats (the laptop's CPU has no bfloat16 hardware) | bfloat16, or a 4-bit base (QLoRA) |

A CPU is many times slower than a GPU for this work, so on a laptop only the fine-tune was practical. Ember Mini therefore learned Ember's jobs and answer format but did not get the extra security reading of step 1. Its scores are still measured the same way as every other size's. A GPU build of Mini (`--size mini`) follows the full pipeline, with 2 M tokens of pre-training in a quick build ([TRAINING.md](../TRAINING.md#how-the-published-models-were-built)).

## The data rules behind all of this

Every training and test source is public, has a license that allows commercial use and has a documented origin. No AI-generated data and no output of an AI assistant is used, in training or in testing; where a source mixes human text with model output, only the human part is read. The full rules and the register of every source are in [DATA.md](../DATA.md#rules).
