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

## Continued pre-training corpus (`ember/corpus.py`)

Before fine-tuning, Ember can keep training the base model (Qwen3.5) on plain security text with ordinary next-token prediction (domain-adaptive pre-training), so it picks up security vocabulary and facts. `ember/corpus.py` builds that text from licensed, human-written public sources (each one's license is recorded in `docs/DATA.md`):

| Source | What goes in |
|---|---|
| MITRE CWE | every non-deprecated weakness in full: description, extended description, background, consequences, detection methods, mitigations, demonstrative examples (with code), observed CVEs |
| MITRE CAPEC | every non-deprecated attack pattern: description, execution flow, prerequisites, skills, mitigations, examples, related CWEs |
| MITRE ATT&CK Enterprise | techniques and sub-techniques (description, tactics, platforms, detection) and mitigations; citation markers and links removed |
| NVD CVE records | id, publish date, affected products (from CPE), CWE ids with names, English description; rejected CVEs skipped |
| GitHub Advisory Database | reviewed advisories: id, CVE, severity, packages, CWEs, summary, details (Markdown), link to the advisory |

```
.venv/Scripts/python.exe -m ember.corpus collect capec            # MITRE CAPEC XML + terms
.venv/Scripts/python.exe -m ember.corpus collect attack           # ATT&CK Enterprise STIX JSON + license
.venv/Scripts/python.exe -m ember.corpus collect nvd              # NVD API, 5 requests / 30 s, about an hour
GITHUB_TOKEN=... .venv/Scripts/python.exe -m ember.corpus collect ghsa   # GitHub REST API, about 15 minutes
.venv/Scripts/python.exe -m ember.corpus build                    # data/raw -> data/pretrain shards + manifest.json
.venv/Scripts/python.exe -m ember.corpus stats                    # docs, characters, rough tokens (chars / 4)
.venv/Scripts/python.exe -m ember.corpus leakscan                 # 13-word overlap with the held-out test splits
```

- **Resume-safe:** NVD and GHSA save one file per finished page and a `cursor.json`; rerun the same command to continue. CWE uses the XML already in `data/raw/cwe/`.
- **Output:** `data/pretrain/<source>/<source>-NNNNN.txt`, UTF-8, one document per blank-line-separated block (documents never contain a blank line), about 20 M characters per shard. The first block of every shard is the source's license notice, and every MITRE document also ends with MITRE's copyright line, as their terms require. `NOTICE.md` per folder; `manifest.json` lists source, license, where it was read, documents, characters, rough tokens and drops.
- **Cleaning:** HTML formatting tags and comments removed (but not inside code, so advisory payloads such as `<img onerror=...>` stay as written), whitespace collapsed outside code blocks, documents under 100 characters dropped, exact duplicates dropped (the whole document, or its main text: GitHub advisory details that repeat the NVD description keep only their summary).
- **Untrusted data:** only allow-listed HTTPS hosts, size-capped downloads, `json` / `xml.etree` parsing only, XML with DOCTYPE/ENTITY refused, nothing from the downloads is executed.
- **Size (built 2026-12-20):** 449,010 documents, 286.4 M characters, about 71.6 M tokens (chars / 4) in 18 shards: NVD 410,872 docs (~53.2 M tokens; 19,554 rejected CVEs and 20,247 repeated descriptions dropped), GitHub advisories 35,874 (~16.8 M; 1,413 duplicates dropped, mostly details that repeat NVD), CWE 957 (~0.93 M), CAPEC 557 (~0.40 M), ATT&CK 750 (~0.28 M).
- **Leak scan (2026-12-20):** none of the 496 held-out test examples in `data/splits/test.*.jsonl` shares a 13-word run with the corpus.
- **Not included:** OWASP Cheat Sheet Series (CC-BY-SA-4.0, share-alike: needs the owner's approval first) and GitHub's unreviewed advisories (mostly copies of NVD text).
