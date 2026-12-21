# Ember plan

| # | Phase | What | Status |
|---|---|---|---|
| 0 | Setup | Repo, my agent and proxies copied in, tests passing | in progress |
| 1 | Baby LLM from scratch | Tokenizer, a tiny transformer, a training loop and text generation, trained on a small public-domain text on the laptop CPU. Learning only. | next |
| 2 | Playground | A small Qwen in Ollama, behind my proxy, used from my terminal agent | |
| 3 | Ember's memory | A cleaned, work-free store of facts about me that Ember searches before answering | |
| 4 | Training data | Question and answer pairs from my own words, code and preferences | |
| 5 | Fine-tune | LoRA fine-tune of Qwen into Ember (laptop or a free Colab GPU) | |
| 6 | Package | `ollama run ember`, wired into the agent with retrieval | |
| 7 | Test | A fixed test set: plain Qwen against Ember | |

## Ground rules
- Train on my own words, code and writing. Use notes written by an AI assistant only for retrieval, never as training data (Anthropic's terms do not allow Claude outputs to train other models).
- Nothing confidential from work.
- Data and model files never leave the laptop.
- Cost: $0 (open models, Ollama, optionally a free Colab GPU).
