# Ember models

## Sizes and base models

Ember comes in four sizes. Each one is a Qwen3.5 model from Alibaba's Qwen team (license Apache-2.0, which allows commercial use) trained further for Ember's two jobs, then run through Ollama.

| Ollama name | Base model (Hugging Face) | Parameters in the checkpoint | Model file | Memory to run (approximate) |
|---|---|---|---|---|
| `ember-mini` | `Qwen/Qwen3.5-0.8B` | 0.87 billion | Q8_0 | about 1 GB |
| `ember` | `Qwen/Qwen3.5-2B` | 2.27 billion | Q8_0 | about 2 GB |
| `ember-pro` | `Qwen/Qwen3.5-4B` | 4.66 billion | Q4_K_M | about 3 GB |
| `ember-max` | `Qwen/Qwen3.5-9B` | 9.65 billion | Q4_K_M | about 6 GB |

- **Parameters in the checkpoint** counts the whole download, including a vision part that Ember never trains or uses. Only the text model is packaged.
- **Model file** is the compression used for the packaged model. Q8_0 stores each weight in about 8 bits; Q4_K_M in about 4 to 5 bits, which roughly halves the memory again for a small loss in accuracy. When the build cannot find llama.cpp's `llama-quantize` tool, it packages Ember Pro and Ember Max as Q8_0 instead and says so.
- **Memory to run** is the approximate figure the setup screen shows. It is not a measurement; the real use also depends on how long the input is.

No Ember size is published as a download. A size is built with the steps in [TRAINING.md](TRAINING.md), usually with the one-click PC build ([PC_TRAINING.md](PC_TRAINING.md)), which installs it in Ollama on that computer. A build can also be uploaded to this repository's GitHub Releases, and `python -m ember.fetch_release --size <size>` downloads it on another computer, checks every part against SHA-256 checksums and installs it in Ollama.

## Memory to run versus memory to train

Running a model only reads its weights. Training also keeps gradients, optimizer state and intermediate results, so it needs much more memory and, in practice, an NVIDIA GPU.

| Size | GPU memory the build requires | How the frozen base is held while training | Free disk space the build requires |
|---|---|---|---|
| Mini | 6 GB | 16-bit (bf16) | 15 GB |
| Ember | 8 GB | 16-bit (bf16) | 30 GB |
| Pro | 12 GB, or 8 GB with a 4-bit base | 16-bit; 4-bit (QLoRA) on a card under 12 GB | 60 GB |
| Max | 12 GB | 4-bit (QLoRA) | 110 GB |

These are the limits the build checks before it starts (`llm/ember/build_model.py`). The data and Python packages need about 8 GB more, once, shared by every size. The build warns when the computer has less than 15 GB of RAM, because merging the model copies it in memory; 32 GB is recommended.

On a GPU without bfloat16 support the build trains in 32-bit floats, which is slower and uses more memory.

Measured on a laptop CPU (no GPU, 2026-12-21): fine-tuning the 0.8B model in 32-bit floats on 300 examples peaked at 3.9 GB of RAM and took 77 minutes. See [TRAINING.md](TRAINING.md#training-on-a-laptop-cpu).

## How setup recommends a size

When you pick a local model, setup reads the total RAM and asks `nvidia-smi` for the memory of each NVIDIA GPU (if `nvidia-smi` is missing, fails or takes longer than 3 seconds, Ember treats the computer as having no GPU). The rules, from `agent/src/device.ts`:

| RAM as the operating system reports it | Size from RAM |
|---|---|
| under 7 GiB | `ember-mini` |
| 7 to under 20 GiB | `ember` |
| 20 to under 29 GiB | `ember-pro` |
| 29 GiB or more | `ember-max` |

| Largest NVIDIA GPU memory | Size from the GPU |
|---|---|
| under 6 GB | none |
| 6 to under 12 GB | `ember-pro` |
| 12 GB or more | `ember-max` |

The larger of the two wins. The RAM limits sit a little below the round numbers on purpose: a laptop sold with 8 GB can report about 7.3 GiB when it shares memory with built-in graphics, and one sold with 32 GB reports about 30.

The recommendation is only the first entry in the list. You can pick any other size or model.

## Quick and Deep mode

| | Quick (the default) | Deep |
|---|---|---|
| Thinking | Off on local models: the model answers straight away | On: the model reasons before it answers |
| Room for the answer | 2,048 tokens | 8,192 tokens |
| Best for | Checking many inputs fast | Tricky code or long prompts |

- Start in Deep mode with `npm run dev -- --deep` or `EMBER_MODE=deep` in `agent/.env`. Switch at any time with `/mode deep` and `/mode quick`. The current mode is shown in the header, and `/check`, `/review` and chat all use it.
- On Ollama models (Ember and Qwen) Quick mode switches thinking off. On an OpenAI-compatible server on your own computer, Quick sends `reasoning_effort: none` and Deep leaves it out, so a thinking model can reason. Any other `OPENAI_REASONING_EFFORT` you set is kept in both modes. Gemini requests are the same in both modes.

## Using Ember with other models

The agent works with any of these providers. Pick one in setup, with `/model`, with `--provider` and `--model` on the command line, or with `EMBER_PROVIDER` in `agent/.env`.

| Provider | `EMBER_PROVIDER` | Settings |
|---|---|---|
| Local Ollama (default; no key; nothing leaves the computer) | `local` | `EMBER_MODEL`, `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`) |
| OpenAI, or any OpenAI-compatible server (OpenRouter, Groq, LM Studio, vLLM, Ollama's `/v1`) | `openai` | `OPENAI_API_KEY`, `OPENAI_BASE_URL` (default `https://api.openai.com/v1`), `OPENAI_MODEL` (default `gpt-5-mini`) |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` |
| Google Gemini | `gemini` | `GEMINI_API_KEY`, `GEMINI_MODEL` |

Example: `npm run dev -- --provider openai --model gpt-5-mini`.

- **Keys stay safe in transit.** `OPENAI_BASE_URL` must use `https://`, except for a server on your own computer (`localhost`, `127.0.0.1` or `::1`), which also needs no key. A key saved for OpenAI is never sent to a different address typed in setup.
- **Only `agent/.env` is read**, never a `.env` in the folder you start Ember from. `EMBER_ENV_FILE` points to a different settings file.
- **Other settings:** `EMBER_MODE` (quick or deep), `EMBER_REFERENCE_DIR` (where the reference notes are; MITRE's CWE notes are in its `cwe` folder, default `data/reference`), `EMBER_SHELL_TIMEOUT_MS` (the shell time limit, default 60 seconds), `EMBER_ALLOW_TOOLS=1` (same as `--allow-tools`).
- **Claude-format proxies.** `npm run proxy:ollama` and `npm run proxy:compat` let clients that speak the Claude Messages API use a local or OpenAI-compatible model. They listen only on `127.0.0.1` and always need a session token: set `ANTHROPIC_AUTH_TOKEN`, or use the random token they print at start. Clients send it as `x-api-key` or `Authorization: Bearer`.
- Answers from hosted models are never used as Ember training data.
