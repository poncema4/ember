# llm/: the model side of Ember

## Phase 1: a baby GPT from scratch (`baby/`)

A complete, tiny language model written from scratch, to learn how models like Qwen and Claude work inside. It trains on a laptop CPU in about half an hour. It is a learning model: it learns the style of its training text, not facts or reasoning.

| File | What it teaches |
|---|---|
| `baby/tokenizer.py` | Text becomes numbers (one token per character here; real models use sub-word tokens) |
| `baby/model.py` | The transformer: embeddings, causal self-attention, MLP, residuals, LayerNorm, the output head, and text generation |
| `baby/train.py` | The training loop: next-token prediction, cross-entropy loss, AdamW, train/validation split, checkpoints |
| `baby/sample.py` | Generating text, with temperature and top-k |

### Setup (Windows)
```
cd llm
py -3.12 -m venv .venv
.venv/Scripts/python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/Scripts/python.exe -m pip install numpy pytest
```

### Train and sample
Put a plain text file at `data/baby/input.txt` (we used the public-domain Tiny Shakespeare, about 1 MB).
```
.venv/Scripts/python.exe -m baby.train                 # about 35 minutes on the CPU, 3000 steps
.venv/Scripts/python.exe -m baby.sample --prompt "ROMEO:" --tokens 400
.venv/Scripts/python.exe -m pytest -q tests            # unit tests (about 10 s)
```
`--quick --steps 50` runs a tiny smoke test. Checkpoints go to `models/baby/` (kept off GitHub).

### How to read the training log
- Loss starts near `ln(vocab size)`, about 4.17 for 65 characters: random guessing.
- Lower is better. Watch train and validation loss together: if validation stops falling while train keeps falling, the model is memorizing instead of learning.

### Results so far
| Run | Steps | Time (laptop CPU) | Best validation loss |
|---|---|---|---|
| Random guessing | 0 | | 4.17 |
| Short run | 800 | about 10 min | 1.99 |
| Full run | 3000 | about 43 min | **1.62** (train 1.41) |

Validation loss over the full run: 4.23 (step 0) → 2.17 (500) → 1.92 (1000) → 1.71 (2000) → 1.62 (3000). It was still improving slowly at the end, and train and validation stayed close (gap about 0.2), so the model is learning rather than memorizing. A bigger model or more steps would go lower.

Sample after 800 steps (prompt `ROMEO:`). It has learned the shape of a play (speaker names in capitals, line breaks, real words) but not spelling or meaning yet:
```
ROMEO:
God, my be swall, know!

QUEES EN ELETH:

Reche my thy frost me bord to wild, and is a chall.
```

Sample after 3000 steps. Real character names from the plays (ESCALUS, PRINCE EDWARD, POMPEY), mostly real words and Shakespeare-like phrasing, still no meaning. This is about what a 0.8M-parameter character model can do; Ember itself builds on a 2-billion-parameter pretrained model instead:
```
ROMEO:
Good my lord: lord, let see with the mouthst be my stamful to throw?

Clown:
I'll why have play?

ESCALUS:
No, here behold think the secrently and many loves
```

## Ember's retrieval and CLI (`ember/`)

| File | What it does |
|---|---|
| `ember/ollama_client.py` | Talks to the local Ollama server: `/api/embed` for search vectors, `/api/chat` for answers |
| `ember/memory_store.py` | Splits the reference notes in `data/reference/` into chunks, embeds them with `nomic-embed-text`, and finds the closest ones to a question (cosine similarity) |
| `ember/cli.py` | `python -m ember.cli index`, `ask "..."`, `chat`; `--no-memory` to compare, `--show` to see what was retrieved |
| `ember/findings.py` | Ember's one output format for both jobs (`verdict` + `findings`) and a forgiving parser for model replies |
| `ember/evaluate.py` | Scores a model on a held-out test file: format, accuracy, precision, recall, category hits, per job |
| `ember/datasets.py` | Converts approved datasets (see `docs/DATA.md`) into Ember's example format; strips comments like `// Vulnerable` that would give the answer away |

Build the code-review splits (after downloading SecureCodePairs into `data/raw/securecodepairs/`):

```
.venv/Scripts/python.exe -m ember.datasets securecodepairs ../data/raw/securecodepairs ../data/splits
```

## Reference library (`ember/reference.py`)

Ember looks up reference notes before answering. `ember/reference.py` builds them from MITRE's CWE list (approved for retrieval with attribution, see `docs/DATA.md`): one short note per weakness, `CWE-<id>.md`, with the description, common consequences, the top mitigations, a short example and related CWEs, each under 4 KB, with MITRE's attribution and copyright line. Deprecated entries are skipped. Download `cwec_latest.xml.zip` from https://cwe.mitre.org/data/downloads.html into `data/raw/cwe/`, then:

```
.venv/Scripts/python.exe -m ember.reference cwe ../data/raw/cwe/cwec_latest.xml.zip ../data/reference/cwe
```

It also writes `data/reference/cwe/README.md` with the CWE version, the date and the CWE Terms of Use. The download is treated as untrusted data (parsed with `xml.etree` only; DOCTYPE/ENTITY declarations are refused).

`memory_store.build_index` reads `data/reference/` including subfolders (folder `README.md` files are skipped), so after building the notes run `python -m ember.cli index` to make them searchable.
