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

Requirements: Python 3.12, Node 22+, [Ollama](https://ollama.com). No GPU needed. Commands below are for Windows; on macOS/Linux use `.venv/bin/` instead of `.venv/Scripts/`.

```bash
# the model side
cd llm
python -m venv .venv
.venv/Scripts/python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/Scripts/python.exe -m pip install -r requirements.txt
ollama pull qwen3.5:2b
ollama pull nomic-embed-text
.venv/Scripts/python.exe -m ember.cli ask "Is this MCP tool description safe? ..."

# the agent (runs on local Ollama by default: no API key, nothing leaves the machine)
cd agent
npm install
npm run dev
```

Inside the agent:

| Command | What it does |
|---|---|
| `/check <text>` | Agent security: checks a prompt, MCP tool description or tool output, and shows a SAFE / UNSAFE card with findings and fixes |
| `/review <file>` | Secure code review of a file in the workspace, with CWE findings and fixes. If the MITRE CWE notes are built (`python -m ember.reference`, see `llm/README.md`), each CWE finding also shows MITRE's official name and recommended mitigation |
| anything else | A normal conversation with tool use (read, search and edit files in the workspace) |

Settings live in `agent/.env` (copy `.env.example`): `EMBER_MODEL` picks the local model (`qwen3.5:2b` today, `ember` once the fine-tuned model is packaged), and `EMBER_PROVIDER` switches to another provider (see below).

### Use any model

Ember runs locally by default, but the agent works with any model. Pick one with `EMBER_PROVIDER` in `agent/.env` or `--provider` on the command line:

| Provider | `EMBER_PROVIDER` | Settings |
|---|---|---|
| Local Ollama (default, no key, nothing leaves the machine) | `local` | `EMBER_MODEL`, `OLLAMA_BASE_URL` |
| OpenAI, or any OpenAI-compatible endpoint (OpenRouter, Groq, LM Studio, vLLM, Ollama `/v1`) | `openai` | `OPENAI_API_KEY`, `OPENAI_BASE_URL` (default `https://api.openai.com/v1`), `OPENAI_MODEL` (default `gpt-5-mini`). No key needed when the URL is `localhost` or `127.0.0.1` |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` |
| Google Gemini | `gemini` | `GEMINI_API_KEY`, `GEMINI_MODEL` |

Example: `npm run dev -- --provider openai --model gpt-5-mini`.

Outputs from hosted models are never used as Ember training data.

See [llm/README.md](llm/README.md) for training, datasets and evaluation commands.

## Roadmap

| Phase | What | Status |
|---|---|---|
| 0 | Repo, agent, tests | done |
| 1 | Baby GPT from scratch | done (val loss 4.23 → 1.62) |
| 2 | Playground: base model + CLI + agent | done |
| 3 | Reference library for retrieval | done (957 CWE notes) |
| 4 | Licensed datasets, converters, splits | in progress |
| 5 | Baseline score of the plain base model | running |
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
docs/    plan and data register
data/    datasets (local only, never committed)
models/  checkpoints (local only, never committed)
```

## License

[MIT](LICENSE). The base model (Qwen3.5) and each dataset keep their own licenses.
