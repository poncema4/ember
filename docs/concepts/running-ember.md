# Running Ember

This page explains the pieces that work together when Ember runs and the choices that affect privacy, cost and speed. Step-by-step installation is in [SETUP.md](../SETUP.md), and the provider settings in [MODELS.md](../MODELS.md#using-ember-with-other-models).

## The pieces

| Piece | What it is | Analogy |
|---|---|---|
| **The Ember terminal** | The app: a terminal program (in the `agent` folder) that reads files, builds the prompt for each check, sends it to a model, and shows the answer as a SAFE or UNSAFE card | The body: hands and eyes |
| **The model** | The trained parameters that decide the answer: an Ember size, a plain Qwen3.5 model, or a cloud model | The brain |
| **Ollama** | A free program that loads a model file and runs it on the local computer, answering requests from the terminal | The engine the brain runs on |

Two points are often confused:

- **Ollama is a program, not a model.** It does not know anything about security by itself; it runs whichever model it is given. Ember's models are installed into Ollama, and the terminal talks to Ollama at `http://127.0.0.1:11434` on the same computer.
- **Ollama is not related to Meta's Llama models.** The names are similar, but Ollama is a separate project that can run many model families. Ember's models are built on Alibaba's Qwen3.5, not on Llama.

## Local or cloud

The terminal can send its prompts either to a model in Ollama on the local computer or to a cloud provider's model over the internet:

```
                       +-------------------+
                       |  Ember terminal   |   reads the file, builds the prompt,
                       |   (the app)       |   shows the SAFE / UNSAFE card
                       +---------+---------+
                                 |
                 +---------------+----------------+
                 |                                |
          local (default)                   cloud (optional)
                 |                                |
        +--------v---------+            +---------v-----------+
        |  Ollama          |            |  a provider's API   |
        |  on this computer|            |  over the internet  |
        +--------+---------+            +---------+-----------+
                 |                                |
        +--------v---------+            +---------v-----------+
        | ember-mini, ember|            | ChatGPT, Claude,    |
        | ember-pro,       |            | Gemini, Kimi, Qwen, |
        | ember-max, or a  |            | DeepSeek, models on |
        | plain Qwen3.5    |            | OpenRouter or Groq  |
        +------------------+            +---------------------+
          trained by Ember                Ember's instructions only,
                                          not Ember's training
```

The cloud providers the setup screen offers are OpenAI (ChatGPT), Anthropic (Claude), Google (Gemini), Moonshot AI (Kimi), Alibaba Cloud Model Studio (Qwen), DeepSeek, OpenRouter and Groq, plus any other server that speaks the OpenAI-compatible protocol ([MODELS.md](../MODELS.md#using-ember-with-other-models)).

**What a cloud model gets and does not get.** A cloud model receives exactly the same prompt an Ember model receives: the same instructions for the job, the same answer format and the same input. It does **not** receive Ember's training. Ember's training changes the parameters of the Qwen3.5 models it is built on; a cloud model's parameters belong to its provider and are not changed. So a cloud model follows Ember's instructions with whatever skill its own training gave it. A large cloud model may well do the jobs well; Ember's tests do not cover cloud models, so how well is not measured here.

### Trade-offs

| | Local (Ember in Ollama) | Cloud provider |
|---|---|---|
| **Privacy** | The code, prompts and keys being checked stay on the computer | The input is sent to the provider and handled under that provider's terms |
| **Cost** | Free after the download | Billed per use by the provider (some have free tiers) |
| **Offline** | Works without internet once the model is installed | Needs an internet connection |
| **Accuracy** | Measured: each Ember size publishes its scores against its base model | Not measured by Ember; large models may be stronger, smaller ones weaker |
| **Speed** | Depends on the computer; a small size on a laptop CPU can take seconds to a minute per answer | Usually fast, depending on the provider and network |
| **Setup** | Ollama and a model download (about 0.8 to 2.8 GB for the published sizes) | An API key from the provider |

Keys are kept apart: each saved key is only ever sent to the provider it belongs to ([MODELS.md](../MODELS.md#using-ember-with-other-models)). Answers from cloud models are never used as Ember training data.

## Quick and Deep mode

Some models, Qwen3.5 among them, can **think** before they answer: they write out hidden reasoning first and then give the answer. Thinking can help on hard inputs but costs time, because every word of the reasoning is generated one token at a time.

| | Quick (the default) | Deep |
|---|---|---|
| Thinking | Off: the model answers straight away | On: the model reasons first |
| Room for the answer | 2,048 tokens | 8,192 tokens (room for the reasoning too) |
| Speed | Fast | Slower, often much slower on a CPU |
| Best for | Checking many inputs | A tricky file or a long prompt |

Ember is trained with thinking switched off, to answer directly in JSON, so Quick mode matches how it was trained and tested. Switch with `/mode quick` and `/mode deep`. How each cloud provider handles the two modes is in [MODELS.md](../MODELS.md#quick-and-deep-mode).

## Why checks are fast and plain chat is slower

A check (`/check`, `/review`, `/scan`, `/check-config`) and a plain chat message reach the model in very different ways:

| | A check | Plain chat |
|---|---|---|
| What is sent | One short system message, the job's instructions and the input: exactly the prompt Ember was trained on | A longer system message, the whole conversation so far and a list of tools the model may call |
| Tools | None offered, so the model can only answer | The model may list, read and search files, which means several round trips |
| Answer | A short JSON verdict, the shape Ember was trained to produce | Free text of any length |
| Memory | None: each check is independent | The conversation history grows with every turn |

A language model produces its answer one token at a time, so the time taken grows with the length of the answer and the amount of text it has to read first. A check is short in both directions and needs a single request. A chat turn reads more, may call tools and come back several times, and writes longer replies. That is also why Ember Mini answered the 335 tests about four times faster than its plain base model on the same laptop (1,113 s against 4,803 s): it learned to give short, direct answers ([EVALUATION.md](../EVALUATION.md#ember-mini-2026-12-21)).

## Where the models come from

Ember's models are not on Ollama's own model library. Each size is published as a GitHub Release of the Ember repository, with a manifest listing the SHA-256 checksum of every file. The terminal downloads a size only after a `y`, checks every checksum, installs it with `ollama create` and deletes the download, because Ollama keeps its own copy ([MODELS.md](../MODELS.md#where-ember-sizes-come-from)). A file that does not match its checksum is deleted, not installed.
