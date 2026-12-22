# Ember documentation

All of Ember's documentation, grouped by what it is for. The concept pages explain ideas in plain language; the reference pages hold the exact settings, commands and numbers.

## Use Ember

| Document | What it covers |
|---|---|
| [Main README](../README.md) | What Ember does, a quick start, the commands and the current scores |
| [SETUP.md](SETUP.md) | Step-by-step setup on Windows, macOS and Linux, API keys, an example of every command, updating, uninstalling, troubleshooting |
| [MODELS.md](MODELS.md) | The sizes and base models, memory to run and to train, how setup recommends a size, Quick and Deep mode, using other providers |
| [SKILLS.md](SKILLS.md) | The agent skills (ember-input, ember-review, ember-scan, ember-diff, ember-commit, ember-secrets, ember-mcp, ember-explain, ember-setup): what each does, how to install them in Claude Code, Codex, Cursor and other agents, and their limits |
| [skills/README.md](../skills/README.md) | The skills folder itself: one folder per skill and the shared helper `ember-check.mjs` |
| [scripts/](../scripts) | The launchers: `Ember-Terminal.cmd` (Windows, one double-click) and `ember-terminal.sh` (macOS and Linux) |

## How Ember works

| Document | What it covers |
|---|---|
| [What Ember is](concepts/what-ember-is.md) | Ember in one paragraph, its two jobs, what it is not, and why it runs locally |
| [Models and sizes](concepts/models-and-sizes.md) | What a model, a parameter and a token are; the Qwen3.5 base models; the four sizes; quantization; why bigger is usually more accurate but slower |
| [How Ember is trained](concepts/how-ember-is-trained.md) | The pipeline from base model to packaged file, LoRA, quick and full builds, what loss means, and the recorded losses per size |
| [How Ember is tested](concepts/how-ember-is-tested.md) | Held-out tests, leak checks, the comparison with the plain base model, what each metric means, and how to read a release's score table |
| [Running Ember](concepts/running-ember.md) | The terminal, the model and Ollama; local and cloud providers; Quick and Deep mode; why checks are faster than chat |
| [Glossary](concepts/glossary.md) | Every term used in the documentation, in one or two sentences each |

## Build Ember

| Document | What it covers |
|---|---|
| [TRAINING.md](TRAINING.md) | The training steps in detail: the corpus, continued pre-training, fine-tuning, packaging and the commands; how the published models were built, on what hardware and how long it took |
| [llm/README.md](../llm/README.md) | Developer reference for the Python side (modules and commands) |

## Data and evaluation

| Document | What it covers |
|---|---|
| [DATA.md](DATA.md) | Every data source with its license, origin, counts and status, the data rules, and what the data release holds |
| [EVALUATION.md](EVALUATION.md) | The test sets, the out-of-distribution agent test, the metrics, the scoring command and every measured result |
| [results/](../results/README.md) | The raw record behind the scores: every scoring run, the training logs and the leak checks |
