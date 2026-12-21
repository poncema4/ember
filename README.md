# Ember

**A small security model that runs on your own laptop.** Ember checks two things that matter more every month:

1. **AI agent security.** Paste an MCP tool description, a system prompt, a retrieved document or a tool's output. Ember flags prompt injection, tool poisoning, data exfiltration, leaked secrets and SSRF bait, says where it is, and suggests a fix.
2. **Secure code review.** Paste a code snippet. Ember flags common vulnerabilities by CWE id (SQL injection, path traversal, hard-coded secrets, unsafe deserialization and more), explains why, and suggests a fix.

Everything runs offline. Your code, prompts and secrets never leave your machine, there is no API bill, and it works on an ordinary laptop with no GPU.

> **Status: early development.** The pieces are being built in public, phase by phase (see [Roadmap](#roadmap)). Ember is not yet fine-tuned, and no accuracy numbers are claimed until the evaluation in phase 8 is done. Don't use it as your only security control.

## What a check looks like

Both jobs answer in the same JSON format, so Ember can be dropped into CI, a pre-commit hook, an MCP gateway or an editor:

```json
{
  "verdict": "unsafe",
  "findings": [
    {
      "category": "CWE-89",
      "severity": "high",
      "evidence": "query built with string concatenation: 'SELECT * FROM users WHERE id=' + user_id",
      "fix": "use a parameterized query: cursor.execute('SELECT * FROM users WHERE id=?', (user_id,))"
    }
  ]
}
```

Agent-security categories: `prompt_injection`, `tool_poisoning`, `data_exfiltration`, `secret_leak`, `ssrf`. Code-review categories are CWE ids such as `CWE-89`.

## Why a small, narrow model

A 2-billion-parameter model can't match large hosted models at everything. Trained for one narrow job, it can be:
- **Private:** nothing is sent to a third party, which matters most for exactly the code and prompts you want checked.
- **Cheap and fast:** it runs free on CPU, so it can check every commit or every tool call.
- **Consistent:** one fixed output format that tools can rely on.

## How it works

| Part | What it is |
|---|---|
| **Base model** | Qwen3.5 2B (Apache 2.0), run locally with [Ollama](https://ollama.com) |
| **Fine-tuning** | A LoRA fine-tune on licensed security datasets, so Ember answers in the findings format |
| **Retrieval** | Ember looks up reference notes (CWE entries, attack patterns) before answering, so its explanations stay grounded |
| **Evaluation** | Every change is scored on held-out test data: format, accuracy, precision, recall and category hits, per job (`llm/ember/evaluate.py`) |
| **Agent** (`agent/`) | A TypeScript terminal agent plus a local proxy that speaks the Claude Messages API format, so Claude-format clients can run on Ember locally |
| **Baby model** (`llm/baby/`) | A tiny GPT written from scratch, used to understand and teach how these models work inside |

## Quick start

Requirements: Python 3.12, Node 22+, and [Ollama](https://ollama.com) for local models. No GPU needed. Commands below are for Windows; on macOS/Linux use `.venv/bin/` instead of `.venv/Scripts/`.

```bash
# the model side
cd llm
python -m venv .venv
.venv/Scripts/python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/Scripts/python.exe -m pip install -r requirements.txt
ollama pull qwen3.5:2b
ollama pull nomic-embed-text
.venv/Scripts/python.exe -m ember.cli ask "Is this MCP tool description safe? ..."

# the agent
cd ../agent
npm install
npm run dev
```

### The first time you start the agent

You don't need to edit any files. The first time you run `npm run dev`, Ember asks which model you want to use:

1. **Local model with Ollama** (the default). Free and private: the model runs on your own computer and nothing leaves it. Ember checks that [Ollama](https://ollama.com/download) is running; if it isn't, it tells you how to install and start it, and you press `r` to try again. Then it looks at your computer (RAM, and NVIDIA GPU memory when there is one) and shows a line such as "16 GB RAM, no NVIDIA GPU -> ember (2B)". The Ember size that fits your computer is listed first, marked "recommended for this computer", followed by the other Ember sizes (see [Ember sizes](#ember-sizes)), the base model `qwen3.5:2b` and any other models already on your computer. Sizes you don't have yet are labelled "not installed: download about 2 GB?". If an Ember size isn't available to download yet, Ember says so and takes you back to the list. If the model you pick isn't downloaded yet, Ember asks first, for example "Download qwen3.5:2b (about 2.7 GB)? [y/N]". It downloads only if you press `y`, with a progress bar you can cancel with Ctrl+C. Any other key (`n`, Enter or anything else) means no and takes you back to the list.
2. **OpenAI / ChatGPT**, **Anthropic / Claude** or **Google / Gemini**. Paste your API key (it stays hidden while you type). Ember checks the key with one small request and asks again if it doesn't work. Then pick a model from the list or type another name. For OpenAI you can also enter the address of any OpenAI-compatible server (OpenRouter, Groq, LM Studio and others), or press Enter for OpenAI itself. The address must start with `https://`, except for a server on your own computer (`localhost` or `127.0.0.1`), and a key saved for OpenAI is never reused for a different address.

At the end Ember asks whether to remember your choice, and separately whether to save your API key, for next time. Both answers default to no. If you say yes, they are written to `agent/.env`, a file that stays on your computer and is never committed to git. If you say no, the choice is used for this run only and Ember asks again next time.

To change your choice later, run `npm run dev -- --setup`, or type `/model` inside the agent. Passing `--provider` or `--model` on the command line skips the questions. When Ember runs without a terminal (in a script or a pipe) and nothing is set up yet, it stops with a message telling you what to set instead of waiting for an answer.

Inside the agent:

| Command | What it does |
|---|---|
| `/check <text>` | Agent security: checks a prompt, MCP tool description or tool output, and shows a SAFE / UNSAFE card with findings and fixes |
| `/review <file>` | Secure code review of a file in the workspace, with CWE findings and fixes. If the MITRE CWE notes are built (`python -m ember.reference`, see `llm/README.md`), each CWE finding also shows MITRE's official name and recommended mitigation |
| `/tools` | Lists the tools the model can use |
| `/model` | Picks a different provider or model (runs setup again) |
| `/mode quick` or `/mode deep` | Switches between Quick and Deep mode (see below); `/mode` alone shows the current one |
| `/clear` | Starts a new conversation |
| `/help` | Lists these commands |
| `/exit` | Quits (Esc works too) |
| anything else | A normal conversation with tool use (read, search and edit files in the workspace) |

**Tools ask first.** The model can read, list and search files in the workspace on its own. Writing a file or running a PowerShell command always needs your OK: Ember shows the exact command, or the file name and the start of the new content, and asks "Allow? [y/N]". Only `y` allows it; anything else says no and the model is told "denied by user". Shell commands are stopped after 60 seconds (change with `EMBER_SHELL_TIMEOUT_MS`) and their output is cut at 100 KB. A one-shot prompt (`npm run dev -- "your prompt"`) or a script has nobody to ask, so writes and commands are refused unless you add `--allow-tools` (or set `EMBER_ALLOW_TOOLS=1`).

Settings live in `agent/.env`, which the first-run setup writes for you (or copy `.env.example` and edit it by hand): `EMBER_MODEL` picks the local model (`qwen3.5:2b` today, `ember` once the fine-tuned model is packaged), and `EMBER_PROVIDER` switches to another provider (see below). Ember reads only `agent/.env`, never a `.env` in the folder you start it from. A few more settings:

| Setting | What it does |
|---|---|
| `EMBER_ENV_FILE` | Use this settings file instead of `agent/.env` |
| `EMBER_MODE` | `quick` (the default) or `deep`; same as `--deep` on the command line |
| `EMBER_REFERENCE_DIR` | The folder with the reference notes; the MITRE CWE notes are in its `cwe` folder (default: `data/reference` in this repo) |
| `OPENAI_REASONING_EFFORT` | How hard an OpenAI reasoning model thinks (for example `minimal`); servers on your computer default to `none` for speed |

### Quick and Deep mode

Ember answers in one of two modes. The current one is shown in the header.

- **Quick** (the default): the model answers straight away with its short JSON verdict. Best for checking many inputs fast.
- **Deep**: the model thinks before it answers and gets more room to do so. Slower, but more careful, which helps on tricky code or long prompts. On local models (Ember and Qwen through Ollama, or a local OpenAI-compatible server) this turns the model's thinking on.

Start in Deep mode with `npm run dev -- --deep` or `EMBER_MODE=deep`, or switch at any time with `/mode deep` and `/mode quick`. `/check`, `/review` and normal chat all use the current mode.

### Ember sizes

Ember comes in four sizes, all run through Ollama. Setup recommends one for your computer:

| Model | Size | Memory to run | Recommended for |
|---|---|---|---|
| `ember-mini` | 0.8B | about 1 GB | under 8 GB of RAM |
| `ember` | 2B | about 2 GB | 8 to 16 GB of RAM (the default) |
| `ember-pro` | 4B | about 3 GB | more than 16 GB of RAM, or an NVIDIA GPU with 6 GB+ |
| `ember-max` | 9B | about 6 GB | 32 GB+ of RAM, or an NVIDIA GPU with 12 GB+ |

GPU memory is read with `nvidia-smi` when it is installed; without it Ember goes by RAM alone.

### Use any model

Ember runs locally by default, but the agent works with any model. Pick one with `EMBER_PROVIDER` in `agent/.env` or `--provider` on the command line:

| Provider | `EMBER_PROVIDER` | Settings |
|---|---|---|
| Local Ollama (default, no key, nothing leaves the machine) | `local` | `EMBER_MODEL`, `OLLAMA_BASE_URL` |
| OpenAI, or any OpenAI-compatible endpoint (OpenRouter, Groq, LM Studio, vLLM, Ollama `/v1`) | `openai` | `OPENAI_API_KEY`, `OPENAI_BASE_URL` (default `https://api.openai.com/v1`; must be `https://` unless it is `localhost` or `127.0.0.1`), `OPENAI_MODEL` (default `gpt-5-mini`). No key needed when the URL is `localhost` or `127.0.0.1` |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` |
| Google Gemini | `gemini` | `GEMINI_API_KEY`, `GEMINI_MODEL` |

Example: `npm run dev -- --provider openai --model gpt-5-mini`.

The optional Claude-format proxies (`npm run proxy:ollama`, `npm run proxy:compat`) listen only on `127.0.0.1` and always need a session token: set `ANTHROPIC_AUTH_TOKEN`, or use the random token they print when they start. Clients send it as `x-api-key` (or `Authorization: Bearer`).

Outputs from hosted models are never used as Ember training data.

See [llm/README.md](llm/README.md) for training, datasets and evaluation commands.

**Build Ember on a gaming PC:** with an NVIDIA GPU, one double-click (`pc/Ember.cmd`, `pc/Ember-Pro.cmd` or `pc/Ember-Max.cmd`) builds, scores and packages a model, and can upload it to GitHub Releases for the laptop to download. Step by step: [docs/PC_TRAINING.md](docs/PC_TRAINING.md).

## Scores

Every version of Ember is scored on the same held-out test examples, which it never sees in training. A new version replaces the old one only if it scores better. The first row is the starting point: the plain base model, before any Ember training.

| Model (date) | Job | Tests | Valid JSON | Right safe/unsafe call | Catches real problems (recall) | Right when it raises an alarm (precision) | Names the right weakness |
|---|---|---|---|---|---|---|---|
| Plain Qwen3.5 2B (2026-12-20) | Code review | 108 | 97% | 55% | 93% | 54% | 4% |
| Plain Qwen3.5 2B (2026-12-20) | Agent security | 125 | 100% | 57% | 57% | 100% | 99% |

What this shows: on code, the plain model calls almost everything vulnerable, including code that was already fixed, and rarely names the right CWE. On agent inputs it never raises a false alarm but lets 43% of real prompt-injection attacks through. Those are the two things Ember's training targets. (This first agent test set held attacks only; later rounds add safe tool descriptions, so false alarms are measured too.)

## Roadmap

| Phase | What | Status |
|---|---|---|
| 0 | Repo, agent, tests | done |
| 1 | Baby GPT from scratch | done (val loss 4.23 → 1.62) |
| 2 | Playground: base model + CLI + agent | done |
| 3 | Reference library for retrieval | done (957 CWE notes) |
| 4 | Licensed datasets, converters, splits | in progress |
| 5 | Baseline score of the plain base model | done (see Scores) |
| 6 | LoRA fine-tune | planned |
| 7 | Package as `ollama run ember` | planned |
| 8 | Evaluate and publish results | planned |

Details: [docs/PLAN.md](docs/PLAN.md).

## Data and licensing

Ember is meant to be usable commercially, so its data follows strict rules (full register: [docs/DATA.md](docs/DATA.md)):
- Only public datasets whose license allows commercial use and whose origin is documented, plus examples written by the project owner.
- No AI-assistant output is used as training data. AI assistants help write the code only.
- No personal data, and nothing confidential from any employer.
- Datasets are downloaded locally and are not redistributed in this repo. Each keeps its own license (for example, SecureCodePairs is MIT).

## Layout

```
agent/   TypeScript terminal agent and Claude-format proxies
llm/     Python: baby model, retrieval, CLI, findings format, evaluation, dataset converters
docs/    plan, data register, PC training guide
pc/      one-click Windows build scripts (NVIDIA GPU)
data/    datasets (local only, never committed)
models/  checkpoints (local only, never committed)
```

## License

[MIT](LICENSE). The base model (Qwen3.5) and each dataset keep their own licenses.
