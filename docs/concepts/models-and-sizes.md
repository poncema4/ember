# Models and sizes

This page explains what a language model is made of and why Ember comes in four sizes. The exact figures for each size, how setup picks one and the memory needed to train are in [MODELS.md](../MODELS.md).

## What a model is

A language model is a very large mathematical function. It takes a piece of text, broken into tokens, and outputs a score for every possible next token. Picking a likely next token, adding it to the text and repeating produces an answer one token at a time.

What the function does is decided entirely by its **parameters**. The program that runs a model (Ollama, for Ember) is the same for every model; the parameters are what make one model different from another. A "model file" is, for the most part, a long list of parameters plus a description of how they are wired together.

## What a parameter is

A parameter is one adjustable number inside the model. A useful picture is a mixing desk with billions of knobs: each knob on its own does almost nothing, but together their positions decide which next token the model prefers in every situation. Training is the process of turning the knobs, a tiny amount at a time, so that the model's predictions match the training text and examples better.

The size of a model is the number of its parameters, written with B for billion:

| Size label | Parameters, roughly | Ember size built on it |
|---|---|---|
| 0.8B | 0.8 billion | Ember Mini |
| 2B | 2 billion | Ember |
| 4B | 4 billion | Ember Pro |
| 9B | 9 billion | Ember Max |

The label is a rounded name. The downloaded Qwen3.5 checkpoints hold 0.87, 2.27, 4.66 and 9.65 billion parameters, which includes a vision part (for images) that Ember never trains or uses ([MODELS.md](../MODELS.md#sizes-and-base-models)). For the 0.8B model, the text part that Ember runs has about 763 million parameters, according to the training log in `results/training/`.

## What a token is

Models do not read letters or whole words. They read **tokens**: pieces of words from a fixed vocabulary. A common word is usually one token; a rare word, a variable name or a file path is split into several. In English text a token is on average about 3 to 4 characters, and Ember's documentation estimates token counts as the number of characters divided by 4.

Tokens matter for three reasons:

- **Training data is measured in tokens.** "10 M tokens of security text" means about 40 million characters.
- **Answers are limited in tokens.** In Quick mode the terminal allows 2,048 tokens for an answer, in Deep mode 8,192 ([MODELS.md](../MODELS.md#quick-and-deep-mode)).
- **Speed is measured in tokens.** A model produces its answer one token at a time, so a short answer is a fast answer.

## The base models: Qwen3.5

Ember does not start from nothing. Training a useful language model from scratch takes far more text and computing power than a single project has, so Ember starts from a **base model**: a model that has already been trained on a very large amount of general text and can read and write language and code.

All four Ember sizes start from the **Qwen3.5** family, published by Alibaba's Qwen team:

| Base model (Hugging Face) | Ember size |
|---|---|
| `Qwen/Qwen3.5-0.8B` | Ember Mini |
| `Qwen/Qwen3.5-2B` | Ember |
| `Qwen/Qwen3.5-4B` | Ember Pro |
| `Qwen/Qwen3.5-9B` | Ember Max |

Why this family:

- **Small and open.** The weights can be downloaded, trained further and run locally, and the family comes in sizes small enough for a laptop.
- **A license that allows commercial use.** Qwen3.5 is released under Apache-2.0, so Ember (MIT) can be used, changed and shipped by anyone, including companies.
- **One family for every size.** Newer Qwen releases exist. Keeping all four sizes on one family means they share the same tokenizer, chat format and training recipe, so the sizes differ only in scale and their scores can be compared fairly. Each size is also compared against the plain Qwen3.5 model of the same size, which is only a fair test when the base is the same.

## The four Ember sizes

| Ember size | Ollama name | Base | Parameters (checkpoint) | Model file | Published file size | Memory to run (approximate) | Recommended for |
|---|---|---|---|---|---|---|---|
| Ember Mini | `ember-mini` | Qwen3.5 0.8B | 0.87 billion | Q8_0 | 834 MB (833,590,240 bytes) | about 1 GB | less than 8 GB of RAM |
| Ember | `ember` | Qwen3.5 2B | 2.27 billion | Q8_0 | 2.1 GB (2,076,672,544 bytes) | about 2 GB | 8 to 16 GB of RAM |
| Ember Pro | `ember-pro` | Qwen3.5 4B | 4.66 billion | Q4_K_M | 2.8 GB (2,815,891,616 bytes) | about 3 GB | more than 16 GB of RAM, or an NVIDIA GPU with 6 GB or more |
| Ember Max | `ember-max` | Qwen3.5 9B | 9.65 billion | Q4_K_M | 5.8 GB (5,831,999,712 bytes) | about 6 GB | 32 GB of RAM or more, or an NVIDIA GPU with 12 GB or more |

The published file sizes come from each release's `manifest.json` (`ember-mini-20261221`, `ember-20261221`, `ember-pro-20261221` and `ember-max-20261222`). The memory figures are the approximate values the setup screen shows, not measurements; real use also grows with the length of the input. The exact rules setup uses to recommend a size are in [MODELS.md](../MODELS.md#how-setup-recommends-a-size).

## Quantization: Q8_0 and Q4_K_M

During training, each parameter is stored as a 16-bit or 32-bit number. For running the model, that precision is more than needed. **Quantization** stores each parameter with fewer bits, which makes the file smaller, the memory use lower and the model faster, at the cost of a small loss in accuracy. It is like saving a photo at a lower quality setting: most of the picture survives, and the file shrinks a lot.

| Format | Bits per parameter, roughly | Used for | Why |
|---|---|---|---|
| Q8_0 | about 8 | Ember Mini, Ember | Small models lose more from rounding, and they are already small enough to run comfortably at 8 bits |
| Q4_K_M | about 4 to 5 | Ember Pro, Ember Max | Roughly halves the memory again, which brings the 4B and 9B models within reach of ordinary computers |

Both formats live in a GGUF file, the model file format Ollama runs (see [how Ember is trained](how-ember-is-trained.md#step-3-packaging)). When the build cannot find llama.cpp's quantize tool, it packages Ember Pro and Ember Max as Q8_0 instead and says so ([MODELS.md](../MODELS.md#sizes-and-base-models)).

## Why bigger is usually more accurate but slower

A model with more parameters has more knobs, so it can store more facts and finer distinctions, such as telling a real SQL injection from code that only looks like one. That usually means better answers. It also means more work per token: every token of every answer passes through all of the parameters, so a 9B model does roughly ten times the arithmetic of a 0.8B model for the same answer and needs several times the memory.

| | Smaller (Mini) | Larger (Max) |
|---|---|---|
| Memory to run | about 1 GB | about 6 GB |
| Speed on the same computer | faster | slower |
| Accuracy | lower, usually | higher, usually |
| Runs well on | almost any computer | a computer with lots of RAM or a GPU |

"Usually" is deliberate. A larger model is not guaranteed to score better; each size is trained and tested on its own, and its scores are published with its release. The tested numbers, not the size, say how good a model is ([how Ember is tested](how-ember-is-tested.md)).

Measured example: on the same laptop and the same 335 tests, Ember Mini took about 3.3 seconds per check ([EVALUATION.md](../EVALUATION.md#ember-mini-2026-12-21)). Speed also depends on the answer length, which is why Ember, trained to give short answers, ran about four times faster than its plain base model of the same size.

## Running versus training

Running a model only reads its parameters. Training also has to keep, for every parameter being trained, the direction it should move and the optimizer's history, so it needs far more memory and, in practice, an NVIDIA GPU. That is why Ember is built on a GPU computer and then downloaded and run on ordinary ones. The memory each size needs for training is in [MODELS.md](../MODELS.md#memory-to-run-versus-memory-to-train).
