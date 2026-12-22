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

## Where Ember sizes come from

Ember sizes are published as GitHub Releases of this repository, one release per build, tagged `<size>-YYYYMMDD` (for example `ember-mini-20261221`). They are not on the Ollama registry: `ollama pull ember` would fetch a model Ember does not control, so the agent never asks Ollama to pull an Ember size.

A release holds `manifest.json` (the model name, the .gguf file's size and SHA-256, and every part's size and SHA-256), the .gguf itself or its parts (GitHub release files must be under 2 GiB each, so a large model is cut into `.partNNN` files), the `Modelfile`, and the build's report and scores.

- **In the agent's setup**, the local model list asks GitHub which sizes have a release, with a 5-second limit. A published size that is not installed is offered as `download about N from GitHub?`, using the real size of the release's files. If a size's release cannot be found (for example GitHub was not reachable and the size is not installed), the largest installed size that is not bigger is recommended instead, and a line on screen says so. Offline or rate limited, nothing counts as published and the list says GitHub could not be checked.
- **After a yes**, the agent takes the newest non-draft release for that size, downloads into `%LOCALAPPDATA%\ember\models\<release>` on Windows (`~/.cache/ember/models/<release>` elsewhere), checks the manifest (it must name the size asked for, and every file name must be a plain name), checks each part's size and SHA-256, joins the parts and checks the whole file's SHA-256, deletes the parts, checks that the Modelfile's only `FROM` line is the downloaded .gguf, and runs `ollama create <size> -f Modelfile` in that folder. Once Ollama has the model, the download folder is deleted, since Ollama keeps its own copy of the weights; when `ollama create` fails, the checked files stay so a retry does not download them again. Downloads are accepted only over HTTPS from `api.github.com`, `github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com`, including after every redirect. A file that doesn't match is deleted and nothing is installed. Parts and a joined file already on disk with the right checksum are not downloaded again. Ctrl+C or Esc cancels.
- **From the training folder** (`llm/`), `py -3 -m ember.fetch_release --size <size>` on Windows or `python3 -m ember.fetch_release --size <size>` on macOS and Linux ([SETUP.md](SETUP.md#download-a-model-by-hand)) does the same download, checks and `ollama create` on any computer.

A size is built with the steps in [TRAINING.md](TRAINING.md), usually with the one-command GPU build `python -m ember.build_model` ([TRAINING.md](TRAINING.md#how-the-published-models-were-built)), which installs it in Ollama on that computer; `python -m ember.release prepare` splits it and writes the manifest for upload.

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

The recommendation is only the first entry in the list. When the size from these rules is neither installed nor published (see [Where Ember sizes come from](#where-ember-sizes-come-from)), the list recommends the largest installed or published size that is not bigger, or the base model `qwen3.5:2b` when there is none. You can pick any other listed size or model.

## Quick and Deep mode

| | Quick (the default) | Deep |
|---|---|---|
| Thinking | Off on local models: the model answers straight away | On: the model reasons before it answers |
| Room for the answer | 2,048 tokens | 8,192 tokens |
| Best for | Checking many inputs fast | Tricky code or long prompts |

- Start in Deep mode with `npm run dev -- --deep` or `EMBER_MODE=deep` in `agent/.env`. Switch at any time with `/mode deep` and `/mode quick`. The current mode is shown in the header, and `/check`, `/review`, `/scan`, `/check-config` and chat all use it.
- On Ollama models (Ember and Qwen) Quick mode switches thinking off. On DeepSeek and Qwen (Model Studio) Quick sends each provider's own switch (`thinking: {type: "disabled"}`, `enable_thinking: false`) and Deep leaves thinking on. Kimi K3 models always think, so both modes are the same there. On an OpenAI-compatible server on your own computer, Quick sends `reasoning_effort: none` and Deep leaves it out, so a thinking model can reason. Any other `OPENAI_REASONING_EFFORT` you set is kept in both modes. Gemini requests are the same in both modes.

## Using Ember with other models

The agent works with any of these providers. Pick one in setup or with `/model`; setup has a ready entry for each cloud provider below, so there is no address to type.

| Choice in setup | What you need | Default model | Key variable |
|---|---|---|---|
| Local model with Ollama | [Ollama](https://ollama.com/download) on this computer, no key | `qwen3.5:2b` (or the Ember size that fits) | none |
| Anthropic (Claude) | an API key from [platform.claude.com](https://platform.claude.com/keys/api-keys) | `claude-sonnet-5-5` | `ANTHROPIC_API_KEY` |
| DeepSeek | an API key from [platform.deepseek.com](https://platform.deepseek.com/api_keys) | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| Gemini (Google) | an API key from [Google AI Studio](https://aistudio.google.com/apikey) | `gemini-helium` | `GEMINI_API_KEY` |
| Groq | an API key from [console.groq.com](https://console.groq.com/keys) | `openai/gpt-oss-120b` | `GROQ_API_KEY` |
| Kimi (Moonshot AI) | an API key from [platform.kimi.ai](https://platform.kimi.ai/console/api-keys) | `kimi-k3.1-pro` | `MOONSHOT_API_KEY` |
| OpenAI (ChatGPT) | an API key from [platform.openai.com](https://platform.openai.com/api-keys) | `gpt-6.2-sol` | `OPENAI_API_KEY` |
| OpenRouter (Kimi, Qwen, DeepSeek, Llama and more with one key) | an API key from [openrouter.ai](https://openrouter.ai/settings/keys) | `moonshotai/kimi-k3.1-pro` | `OPENROUTER_API_KEY` |
| Qwen (Alibaba Cloud Model Studio) | an API key for the international (Singapore) region from [Model Studio](https://modelstudio.console.alibabacloud.com/) | `qwen3.7-plus` | `DASHSCOPE_API_KEY` |
| Other OpenAI-compatible server | its address (LM Studio, vLLM, a company gateway); a key unless it runs on this computer | you type it | `OPENAI_API_KEY` |

DeepSeek, Groq, Kimi, OpenAI, OpenRouter, Qwen and Other all run on Ember's OpenAI-compatible client: setup saves `EMBER_PROVIDER=openai`, the provider's address as `OPENAI_BASE_URL` and the model as `OPENAI_MODEL`. The key goes in the provider's own variable, so each key is only ever sent to its own provider: with `OPENAI_BASE_URL` set to Moonshot's address, Ember reads `MOONSHOT_API_KEY` and never `OPENAI_API_KEY`. The addresses are `https://api.deepseek.com`, `https://api.groq.com/openai/v1`, `https://api.moonshot.ai/v1`, `https://openrouter.ai/api/v1` and `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. Model Studio keys belong to one region; this address is the international (Singapore) one.

Thinking models (Kimi, DeepSeek, Qwen, many OpenRouter models) send their reasoning with each answer; Ember sends it back unchanged during a tool conversation, as those providers require.

You can also set things by hand, with `--provider` and `--model` on the command line or `EMBER_PROVIDER` in `agent/.env`:

| Provider | `EMBER_PROVIDER` | Settings |
|---|---|---|
| Local Ollama (default; no key; nothing leaves the computer) | `local` | `EMBER_MODEL`, `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`) |
| OpenAI, the presets above, or any OpenAI-compatible server (LM Studio, vLLM, Ollama's `/v1`) | `openai` | `OPENAI_BASE_URL` (default `https://api.openai.com/v1`), `OPENAI_MODEL` (default `gpt-6.2-sol`), and the key: the preset's variable for a preset address, `OPENAI_API_KEY` for OpenAI and any other server |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` |
| Google Gemini | `gemini` | `GEMINI_API_KEY`, `GEMINI_MODEL` |

Example: `npm run dev -- --provider openai --model gpt-6.2-sol`.

- **Keys stay safe in transit.** `OPENAI_BASE_URL` must use `https://`, except for a server on your own computer (`localhost`, `127.0.0.1` or `::1`), which also needs no key. A saved key is only offered for, and only sent to, the provider it belongs to.
- **Only `agent/.env` is read**, never a `.env` in the folder you start Ember from. `EMBER_ENV_FILE` points to a different settings file.
- **Other settings:** `EMBER_MODE` (quick or deep), `EMBER_REFERENCE_DIR` (where the reference notes are; MITRE's CWE notes are in its `cwe` folder, default `data/reference`), `EMBER_SHELL_TIMEOUT_MS` (the shell time limit, default 60 seconds), `EMBER_ALLOW_TOOLS=1` (same as `--allow-tools`).
- **Claude-format proxies.** `npm run proxy:ollama` and `npm run proxy:compat` let clients that speak the Claude Messages API use a local or OpenAI-compatible model. They listen only on `127.0.0.1` and always need a session token: set `ANTHROPIC_AUTH_TOKEN`, or use the random token they print at start. Clients send it as `x-api-key` or `Authorization: Bearer`. `proxy:compat` picks its upstream from `ANTHROPIC_COMPAT_PROVIDER` (or `EMBER_PROVIDER`): `openai` (the default), `gemini`, `groq`, `openrouter`, `ollama`, `copilot` or `zai`.
  - **GitHub Models (`copilot`):** set `COPILOT_TOKEN` (or `GITHUB_MODELS_TOKEN`) and optionally `COPILOT_MODEL` (default `openai/gpt-4.1-mini`).
  - **z.ai (`zai`):** set `ZAI_API_KEY` and optionally `ZAI_MODEL` (default `glm-5`).
- Answers from hosted models are never used as Ember training data.
