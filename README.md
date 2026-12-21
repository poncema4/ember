# Ember

Ember is my own small language model project. The goal is a model that knows me (who I am, how I code, how I like answers) and runs fully on my laptop, plus a terminal coding agent that talks to it.

It is a learning project. Ember will not replace a large hosted model like Claude for hard tasks. It is a private, offline, free helper for everyday questions, and a hands-on way to learn how language models are built, trained and fine-tuned.

## How Ember works

| Part | What it is |
|---|---|
| **The model** | A small open model (Qwen) fine-tuned on my own words, code and preferences. Fine-tuning teaches style. |
| **Retrieval** | Ember looks up facts about me in a local notes store before answering. Retrieval supplies facts, so they stay correct and easy to update. |
| **The agent** (`agent/`) | My terminal coding agent: an Ink chat UI, an agent loop, sandboxed file and shell tools, and providers. |
| **The proxy** (`agent/src/ollamaCompatProxy.ts`) | A local server on `127.0.0.1:8792` that speaks the Claude Messages API format and answers with a local Ollama model, so Claude-format clients can run on Ember. |

Ember's training data and model files stay on this laptop only (see `.gitignore`). Nothing confidential from work goes into Ember.

## Layout

```
agent/   TypeScript terminal agent and the Claude-format proxies (from my claw-dev project)
llm/     Python: the from-scratch baby model (phase 1), then fine-tuning (phase 5)
docs/    Plan and notes
data/    local only, never committed
models/  local only, never committed
```

## Run the agent

```
cd agent
npm install
npm test
npm run dev
```

## Plan

See [docs/PLAN.md](docs/PLAN.md).
