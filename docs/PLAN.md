# Ember plan

**Goal:** a small, offline security model with two jobs: (1) an AI agent security checker and (2) a secure code reviewer.

| # | Phase | What | Status |
|---|---|---|---|
| 0 | Setup | Repo, the terminal agent and proxies, tests passing | done (PR #1); agent security fixes (PR #2) |
| 1 | Baby LLM from scratch | A tiny GPT (0.8M parameters) trained on Tiny Shakespeare on the laptop CPU, to learn how models work. Learning only. | done: val loss 4.23 to 1.62 in 3000 steps (43 min) |
| 2 | Playground | Qwen3.5 2B in Ollama, used from the terminal agent and the `ember` CLI | done: Ember brand, /check and /review, local Ollama default, works with any model (local, OpenAI-compatible, Anthropic, Gemini); live-tested on qwen3.5:2b (PRs #8, #10) |
| 3 | Retrieval | A local reference library (CWE entries, vulnerability classes) that Ember searches before answering | done: 957 MITRE CWE notes (CWE 5.1), indexed recursively (PR #11) |
| 4 | Datasets | Collect licensed public datasets for both jobs, check and record each license, convert them to one findings format, split into train / validation / test | in progress: SecureCodePairs converted (618 / 112 / 108 examples, answer-hint comments stripped, whole pairs only); agent-security data still being checked |
| 5 | Baseline | Score plain Qwen3.5 2B on the test split, so we can measure what fine-tuning adds | done 2026-12-20 (74 min on CPU): code 55% accuracy / 93% recall / 54% precision / 4% right CWE; agent 57% recall (misses 43% of real attacks), 100% precision. Full table in README |
| 6 | Fine-tune | LoRA fine-tune into Ember (a short CPU run, or a free Colab GPU) | |
| 7 | Package | `ollama run ember` (Modelfile + GGUF), wired into the agent with retrieval | |
| 8 | Evaluate | Ember against plain Qwen on the held-out test set, per job: precision, recall, format accuracy | |

## Output format (both jobs)
```json
{"verdict": "unsafe", "findings": [
  {"category": "prompt_injection | tool_poisoning | data_exfiltration | secret_leak | ssrf | CWE-89 | ...",
   "severity": "high | medium | low", "evidence": "the exact text or line", "fix": "what to change"}]}
```

## Data rules
- Training data: public datasets whose licenses allow commercial use (license checked and recorded in `docs/DATA.md`), plus examples written by the project owner.
- Never AI assistant output as training data (Anthropic's terms forbid training other models on Claude's outputs). AI helps write code only.
- No personal data, nothing confidential from any employer.
- Data and model files stay on the laptop (`.gitignore`).
- Cost: $0.

## How we know Ember is getting better
Every version of Ember is scored on the same held-out test set, which it never sees during training: how many real attacks and vulnerabilities it catches (recall), how often it is right when it raises an alarm (precision), and how often its answer is valid JSON. A new version only replaces the current one if it scores better. Scores are published in the README with the date and the model size, so progress is something anyone can check, not a claim.

## One Ember, several sizes
People run Ember on very different machines, so the same training data and scripts produce several sizes. The setup flow looks at the computer's memory and graphics card and recommends one; the user can always pick another.

| Name | Built on | Memory it needs (roughly) | Good for |
|---|---|---|---|
| Ember Mini | Qwen3.5 0.8B | 1 to 2 GB | older laptops, fast checks |
| Ember | Qwen3.5 2B | about 3 GB | most laptops (the default) |
| Ember Pro | Qwen3.5 4B | about 5 GB | computers with 16 GB or more |
| Ember Max | Qwen3.5 9B | 8 to 10 GB, or a graphics card | strong desktops and workstations |

Each size is also offered compressed (quantized), which uses less memory for a small loss in accuracy. The small sizes can be trained on a laptop; the larger ones are trained on a cloud GPU with the same script.

## Learning from its users, safely
People will paste code, keys and private prompts into Ember, so it must never quietly collect what they type. Instead:
- After each `/check` or `/review`, the user can mark the answer correct or wrong, and correct it.
- Those corrections are saved only on the user's own computer. Nothing is sent anywhere unless the user clearly opts in.
- A `retrain` command fine-tunes the user's own copy of Ember on their corrections, then scores it; the new copy is kept only if it scores better than the old one.
- Only answers a person confirmed are used for training, never Ember's own unchecked guesses, so it cannot reinforce its own mistakes.

## Next steps
1. Baseline score of plain Qwen (phase 5).
2. Fine-tune pipeline proven on Ember Mini (0.8B) on the laptop.
3. First-run setup: choose a model (local, OpenAI/ChatGPT, Claude, Gemini), enter an API key if needed, and download a local model only after the user says yes.
4. More real data: real vulnerability fixes from open-source projects, and more real tool descriptions from more companies.
5. Train Ember (2B) on a free cloud GPU, then package every size for `ollama run`.
6. Connect the CWE library to `/review`, add correct/wrong feedback, and the `retrain` command.
