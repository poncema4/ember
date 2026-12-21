# Ember plan

**Goal:** a small, offline security model with two jobs: (1) an AI agent security checker and (2) a secure code reviewer.

| # | Phase | What | Status |
|---|---|---|---|
| 0 | Setup | Repo, the terminal agent and proxies, tests passing | done (PR #1); agent security fixes (PR #2) |
| 1 | Baby LLM from scratch | A tiny GPT (0.8M parameters) trained on Tiny Shakespeare on the laptop CPU, to learn how models work. Learning only. | done: val loss 4.23 to 1.62 in 3000 steps (43 min) |
| 2 | Playground | Qwen3.5 2B in Ollama, used from the terminal agent and the `ember` CLI | done: Ember brand, /check and /review, local Ollama default, works with any model (local, OpenAI-compatible, Anthropic, Gemini); live-tested on qwen3.5:2b (PRs #8, #10) |
| 3 | Retrieval | A local reference library (CWE entries, vulnerability classes) that Ember searches before answering | done: 957 MITRE CWE notes (CWE 5.1), indexed recursively (PR #11) |
| 4 | Datasets | Collect licensed public datasets for both jobs, check and record each license, convert them to one findings format, split into train / validation / test | in progress: SecureCodePairs converted (618 / 112 / 108 examples, answer-hint comments stripped, whole pairs only); agent-security data still being checked |
| 5 | Baseline | Score plain Qwen3.5 2B on the test split, so we can measure what fine-tuning adds | running: 233 test examples (108 code, 125 agent) |
| 6 | Fine-tune | LoRA fine-tune into Ember (a short CPU run, or a free Colab GPU) | in progress: pipeline built and proven on the laptop (`ember.finetune` + `ember.package`, GGUF route into Ollama). Proof run: Qwen3.5 0.8B, 300 examples, 77 min on the CPU, val loss 1.04 to 0.17; format 100% but code recall fell to 0.10 (base 0.97), so the proof model is not better. Next: full data, 2B, free Colab GPU |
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
