# Ember

Ember is a small, specialized language model for **security**, built to run fully offline on an ordinary laptop. It has two jobs:

1. **AI agent security checker:** reads MCP tool descriptions, prompts and tool outputs, and flags prompt injection, tool poisoning, data exfiltration, leaked secrets and SSRF bait, with an explanation and a fix.
2. **Secure code reviewer:** reads Python or TypeScript snippets and flags common vulnerabilities (OWASP Top 10 and CWE classes such as injection, path traversal and hard-coded secrets), with the line, the reason and a fix.

Why small and narrow: a 2-billion-parameter model can't compete with large hosted models at everything, but fine-tuned on one job it is fast, private and free to run, and your code and prompts never leave your machine.

## How Ember is built

| Part | What it is |
|---|---|
| **Base model** | Qwen3.5 2B (Apache 2.0), run locally with Ollama |
| **Fine-tuning** | LoRA fine-tune on security data so Ember answers in one consistent findings format |
| **Retrieval** | Ember looks up reference material (CWE entries, vulnerability classes) before answering, so its explanations stay accurate |
| **The agent** (`agent/`) | A terminal agent and a local proxy that speaks the Claude Messages API format, so Claude-format clients can run on a local model |
| **The baby model** (`llm/baby/`) | A tiny GPT written from scratch, to learn how language models work inside |

## Data rules
Ember's training data must be legal to use commercially, so the model can be shared or sold:
- Public datasets whose licenses allow commercial use (each license is checked and recorded), and examples written by the project owner.
- No AI assistant output is used as training data (Anthropic's terms do not allow Claude's outputs to train other models). AI assistants help write the code only.
- No personal data, and nothing confidential from any employer.

## Layout

```
agent/   TypeScript terminal agent and the Claude-format proxies
llm/     Python: the from-scratch baby model, Ember's retrieval and CLI, later fine-tuning
docs/    Plan and notes
data/    datasets, local only, never committed
models/  checkpoints, local only, never committed
```

## Quick start

```
cd agent && npm install && npm test          # the agent
cd llm && see llm/README.md                   # the model side
```

## Plan

See [docs/PLAN.md](docs/PLAN.md).
