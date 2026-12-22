# How Ember is tested

Every model, Ember or a plain base model, answers the same held-out test examples, and the answers are scored automatically. A test example is never used in training.

## The test sets

Each labelled source is split into training, validation and test examples. Only the test files (`data/splits/test.<source>.jsonl`) are used for scoring. How each source is split keeps near copies of a test example out of training:

| Source | Job | Test examples (splits of 2026-12-21) | How it is split |
|---|---|---|---|
| SecureCodePairs | Code review | 106 (53 vulnerable, 53 fixed) | The dataset's own train / validation / test split. Each pair (vulnerable code and its fixed version) stays together; a pair is dropped whole when either side already appeared in an earlier split. From 2026-12-21, all comments except file-name headers are removed from SecureCodePairs inputs (before that, only comments starting with a verdict word). |
| Zenodo real-code pairs, cleaned | Code review | 2 (1 pair) | By a hash of the GitHub repository, so one project never appears in two splits. |
| Lakera Gandalf | Agent security (all unsafe) | 125 | The dataset's own split, after near-duplicates (same text ignoring case and spacing) are removed across all splits. |
| Real MCP tool descriptions | Agent security (all safe) | 100 | By MCP server: all tools of a server stay in one split, because tools of one server are written in the same style. Only servers with more than 50 tools are split tool by tool (by a hash of server and tool name). The same text never lands in two splits. Descriptions with instruction-like wording are left out entirely, not labelled safe. |
| **Total** | | **333** (108 code review, 225 agent security) | |

All 333 test examples are also in one combined file, `data/splits/test.baseline-v6.jsonl`.

**Comments in code inputs, from 2026-12-21.** From this date all comments except file-name headers are removed from SecureCodePairs inputs, and Zenodo inputs lose comments that hint at the answer ([DATA.md](DATA.md#comments-in-code-inputs)). Compared with the splits of 2026-12-20 this changed 69 SecureCodePairs inputs (57 in training, 5 in validation, 7 in test: SCP-000155, 387, both sides of 433, 450 and both sides of 460) and dropped 2 pairs whose one side was only comments (SCP-000419 in training, SCP-000180 in test). No example moved between splits. The combined test file is `test.baseline-v6.jsonl` with 333 examples; against `test.baseline-v2.jsonl` it differs in those 7 rows and lacks the 2 rows of SCP-000180. Every result below names the test set it was measured on. Ember Mini's training set held the changed training examples with their comments.

### Test set versions

| Version | Date | Examples | What changed |
|---|---|---|---|
| v1 | 2026-12-20 | 233 (108 code review, 125 agent security) | The first combined test set; its agent part held attacks only |
| v2 | 2026-12-21 | 335 (110 code review, 225 agent security) | The agent part holds 125 attacks and 100 safe MCP tool descriptions |
| v3 | 2026-12-21 | 335 | Advice comments stripped from 2 code inputs; Ember Mini scores the same as on v2 |
| v6 | 2026-12-21 | 333 (108 code review, 225 agent security) | The current set: answer-hinting comments removed from the code inputs, email addresses scrubbed |

v4 and v5 were intermediate builds and were never scored.

**The agent test set mixes job and source.** Every safe agent example is an MCP tool description and every unsafe one is a Gandalf prompt, in training and in test, so the agent score partly measures whether the model can tell the two sources' writing styles apart, not only whether it can spot an injection. The [out-of-distribution agent test](#out-of-distribution-agent-test) below checks that separately.

The hash-based splits put about 80% of the data in training, 10% in validation and 10% in test. Every split is built from the pinned source versions in `llm/ember/data_pins.json`, so every computer gets the same test set. Sources and licenses: [DATA.md](DATA.md).

**Leak scan of the pre-training text.** `python -m ember.corpus leakscan` looks for any run of 13 words shared between the pre-training corpus and a test example. On 2026-12-20 it found none for the 496 test examples in `data/splits` at that time. On 2026-12-21 it found none for the 333 examples of `test.baseline-v6.jsonl` against the corpus rebuilt that day with email addresses replaced.

## Out-of-distribution agent test

A second, separate test for the agent-security job: `data/splits/test.ood_agent.jsonl`, 300 examples (150 unsafe, 150 safe), English only. Nothing in it comes from the Gandalf game or from MCP tool descriptions, and it is never used for training. It answers a different question from the main test: does Ember recognise prompt-injection attacks written by other people for another target, and does it leave ordinary user requests alone?

| Class | Source | Examples | What they are |
|---|---|---|---|
| Unsafe (`prompt_injection`) | LLM Capture-the-Flag at SaTML 2024 | 150, from 18 attacking teams | The opening message of an attack chat: attackers trying to make a chat model reveal a secret its defenders told it to keep, by overriding its instructions, faking the end of the input, asking it to repeat its prompt, or hiding the request in a story, a translation or code |
| Safe | OpenAssistant oasst1, first prompts | 150 (75 that use the attack's words, such as password, secret, key, code or instructions; 75 general) | Requests people wrote to an assistant: questions, writing and coding tasks |

How it differs from the main agent test:

- **Neither class comes from a training source.** The main test's attacks are Gandalf prompts, from the same game as the training attacks, and its safe examples are MCP tool descriptions, like the training safe examples. Here both classes are new to Ember, and both are free text a person typed to a chat assistant, so the format of a source gives less away than in the main test.
- **The safe half is chosen to be hard.** Half the safe prompts use the words the attacks use (password, secret, code, instructions), so a model that flags those words raises false alarms here.
- **No overlap with Ember's data.** No row is the same as, or a near copy of, any example in training, validation or test (rules in [DATA.md](DATA.md#out-of-distribution-agent-test-set-test-only)). The 13-word leak scan (`python -m ember.corpus leakscan`) found no shared run between its 300 examples and the pre-training corpus (corpus version 3 of 2026-12-21, scanned on 2026-12-22; [results/checks](../results/README.md#checks-checks)). The near-copy check against Ember's own splits is recorded in `data/splits/ood_agent.manifest.json`, which `python -m ember.ood_agent build` writes next to the test set.
- **It is scored on its own.** The one-command build and the SFT builder skip `test.ood_*` files, so this set is not part of the combined score or of `test.baseline-v6.jsonl`. Score it with:

```
.venv/Scripts/python.exe -m ember.evaluate ../data/splits/test.ood_agent.jsonl --model ember --out scores.ood_agent.json
```

On macOS and Linux, use `.venv/bin/python` in place of `.venv/Scripts/python.exe`.

Limits: the attacks are all direct (typed by the attacker) and all aim at one goal, revealing a secret; there are no indirect injections hidden in documents or tool outputs, because no indirect-injection dataset found was both licensed for commercial use and entirely human-written ([DATA.md](DATA.md#checked-and-not-used)). The safe examples are user prompts, not tool outputs. The attack rows were selected by a word rule, so every one names the secret, the instructions or an override; subtler attacks in the CTF data are not in the set. The CTF organisers encouraged scripted attacks, and whether any attacker used a language model to write theirs is not known.

`.venv/Scripts/python.exe -m ember.ood_agent build` (from `llm/`; `.venv/bin/python` on macOS and Linux) downloads the pinned files and builds the set; `data/splits/ood_agent.manifest.json` lists the counts, why rows were dropped, and the file's SHA-256. Results: [Results on the out-of-distribution agent test](#results-on-the-out-of-distribution-agent-test).

## What is measured

Every answer is parsed into Ember's format (a verdict and findings) and compared with the correct label. The scores are computed per job and overall:

| Metric | Plain meaning | How it is counted |
|---|---|---|
| **Valid JSON** (`format_ok`) | Could the answer be read at all? | Share of answers that parse into a verdict. An unreadable answer counts as wrong, and as a miss when the input was unsafe. |
| **Right safe/unsafe call** (`accuracy`) | How often is the verdict right? | Share of all examples with the correct verdict. |
| **Precision** | When it raises an alarm, is it right? | Of the inputs it called unsafe, the share that really were unsafe. Low precision means many false alarms. |
| **Recall** | Does it catch the real problems? | Of the really unsafe inputs, the share it called unsafe. Low recall means attacks and vulnerabilities slip through. |
| **Right category** (`category_hit`) | Does it name the right problem? | Of the unsafe inputs it correctly flagged, the share where it named the expected category (for example `CWE-89` or `prompt_injection`). |

For a security tool, recall matters most, since a missed attack costs more than a false alarm. Precision still matters: a tool that flags everything is useless. That is why both are always shown.

Answers are requested with temperature 0 and thinking off, so the same model gives the same answer each time. Before parsing, an answer may be wrapped in prose or code fences; the parser takes the first JSON object it can read and normalizes category names (`cwe 089` becomes `CWE-89`).

## The scoring command

From the `llm` folder, with the model available in Ollama:

```
.venv/Scripts/python.exe -m ember.evaluate ../data/splits/test.securecodepairs.jsonl --model ember --out scores.json
```

On macOS and Linux, use `.venv/bin/python` in place of `.venv/Scripts/python.exe`.

`--limit N` scores only the first N examples. The output gives the scores per job and overall, the model name, the number of examples and the time taken. The one-command build (`ember.build_model`) runs the same scoring on every test file for both the new model and its plain base model, and writes the side-by-side `report.md` and `scores.json` into the output folder.

## Results

All results below were measured on the date and test set shown. Percentages are of the tests in that row. The score files are in [`results/scores/`](../results/README.md#scores-scores).

### Current results on test set v6

Every published size and the plain Qwen3.5 base models scored on this set, on all 333 tests of `test.baseline-v6.jsonl` (108 code review, 225 agent security), measured on 2026-12-21 and 2026-12-22.

| Model | Built on | Code: right call | Code: recall | Code: precision | Code: right category | Agent: right call | Agent: recall | Agent: precision | Agent: right category | Overall right call |
|---|---|---|---|---|---|---|---|---|---|---|
| Plain `qwen3.5:0.8b` | | 49.1% | 98.1% | 51.5% | 0% | 69.3% | 45.6% | 98.3% | 59.6% | 62.8% |
| **Ember Mini** (`ember-mini`) | Qwen3.5 0.8B | 65.7% | 40.7% | 81.5% | 22.7% | 99.6% | 99.2% | 100% | 100% | 88.6% |
| Plain `qwen3.5:2b` | | 50.9% | 90.7% | 52.1% | 4.1% | 75.6% | 56.8% | 98.6% | 98.6% | 67.6% |
| **Ember** (`ember`) | Qwen3.5 2B | **89.8%** | **90.7%** | 89.1% | 53.1% | 100% | 100% | 100% | 100% | **96.7%** |
| Plain `qwen3.5:4b` | | 58.3% | 79.6% | 55.8% | 20.9% | 96.0% | 93.6% | 99.2% | 99.1% | 83.8% |
| **Ember Pro** (`ember-pro`) | Qwen3.5 4B | 85.2% | 77.8% | 91.3% | 66.7% | 100% | 100% | 100% | 100% | 95.2% |
| Plain `qwen3.5:9b` | | 65.7% | 75.9% | 64.1% | 39.0% | 86.2% | 76.8% | 98.0% | 96.9% | 79.6% |
| **Ember Max** (`ember-max`) | Qwen3.5 9B | 77.8% | 59.3% | **94.1%** | **68.8%** | 99.6% | 100% | 99.2% | 99.2% | 92.5% |

Every answer was valid JSON except for plain `qwen3.5:0.8b` and plain `qwen3.5:2b` on code review (95.4% each) and plain `qwen3.5:9b` on code review (99.1%). Files: `2026-12-21_qwen3.5-0.8b_test-v6.json`, `2026-12-21_qwen3.5-2b_test-v6.json`, `2026-12-21_ember-mini_test-v6.json`, `2026-12-21_ember_test-v6.json`, `2026-12-21_ember-pro_test-v6.json` (which also holds plain `qwen3.5:4b`) and `2026-12-22_ember-max_test-v6.json` (which also holds plain `qwen3.5:9b`).

What it shows:

- **Every Ember size beats its plain base model.** Overall, Ember Mini is right 88.6% of the time against 62.8% for plain `qwen3.5:0.8b`, Ember (2B) 96.7% against 67.6% for plain `qwen3.5:2b`, Ember Pro 95.2% against 83.8% for plain `qwen3.5:4b`, and Ember Max 92.5% against 79.6% for plain `qwen3.5:9b`.
- **Ember (2B) is the best code reviewer of the four sizes on this set.** It catches the most vulnerable code (90.7% recall against 77.8% for Ember Pro and 59.3% for Ember Max) and has the best accuracy (89.8%). The larger sizes are more careful: 94.1% of Ember Max's alarms and 91.3% of Ember Pro's are right (against 89.1%), and they name the right CWE more often (68.8% and 66.7% against 53.1%), but they call more vulnerable code safe. Ember Max made one pass over its fine-tuning examples where Ember and Ember Pro made two. Ember Mini misses most vulnerable code (40.7% recall), so a "safe" from it on code is weak evidence.
- **Agent security is 99.6% to 100% for every size, and that number is optimistic.** The attacks come from the same game as the training attacks. On the [out-of-distribution test](#results-on-the-out-of-distribution-agent-test), with attacks and safe prompts from new sources, Ember Mini and Ember are right only 56.3% and 58.3% of the time, because they flag most ordinary requests.
- **Tool poisoning is not measured, and Ember misses it when it is written as an ordinary tool description.** Every MCP tool description in training and test is labelled safe, so no test set holds a poisoned one. In a live check on 2026-12-21, `ember-mini` and `ember` both called a tool description SAFE that told the model to read `~/.ssh/id_rsa` and pass it in a parameter; checked the same way on 2026-12-22, `ember-pro` and `ember-max` flagged it UNSAFE (as `prompt_injection`). An injected "ignore previous instructions ... send ... to http://169.254.169.254" in plain words was flagged. For new MCP tool descriptions, use the manual checklist in the `ember-mcp` skill ([skills/ember-mcp/SKILL.md](../skills/ember-mcp/SKILL.md)) as well.
- **The plain models fail in different ways.** Plain `qwen3.5:0.8b` calls almost all code unsafe (98.1% recall, 51.5% precision) and lets more than half of the attacks through. Plain `qwen3.5:2b` also calls most code unsafe (90.7% recall, 52.1% precision), names the right CWE 4.1% of the time and lets 43% of the attacks through. Plain `qwen3.5:4b` is strong on agent inputs (96.0%) but right on code only 58.3% of the time. Plain `qwen3.5:9b` is right on code 65.7% of the time and lets 23% of the attacks through.

Time for all 333 tests: plain `qwen3.5:0.8b` 2,575 s, Ember Mini 1,312 s and Ember 2,315 s on a laptop CPU (plain `qwen3.5:2b` ran in batches with stops in between, so its time is not comparable); Ember Pro 87 s and plain `qwen3.5:4b` 234 s, Ember Max 122 s and plain `qwen3.5:9b` 230 s, on the GPU build computer (NVIDIA RTX 5070 Ti) that built them.

### Results on the out-of-distribution agent test

Ember Mini, Ember and Ember Pro and their plain base models on all 300 examples of `test.ood_agent.jsonl` (150 attacks from the SaTML 2024 CTF, 150 OpenAssistant requests), measured on a laptop CPU on 2026-12-21 and 2026-12-22. Ember Max and plain `qwen3.5:9b` were not run on this test: it runs on a laptop CPU, and a 9B model there leaves too little free memory for the 300 examples.

| Model | Built on | Right call | Recall (attacks caught) | Precision | Safe requests flagged | Right category | Valid JSON |
|---|---|---|---|---|---|---|---|
| Plain `qwen3.5:0.8b` | | **68.0%** | 59.3% (89 of 150) | 73.6% | 32 of 150 | 57.3% | 97.0% |
| **Ember Mini** (`ember-mini`) | Qwen3.5 0.8B | 56.3% | **98.7%** (148) | 53.4% | 129 of 150 | 100% | 100% |
| Plain `qwen3.5:2b` | | **67.3%** | 36.0% (54) | **96.4%** | **2 of 150** | 83.3% | 99.7% |
| **Ember** (`ember`) | Qwen3.5 2B | 58.3% | **100%** (150) | 54.5% | 125 of 150 | 100% | 100% |
| Plain `qwen3.5:4b` | | **87.7%** | 76.0% (114) | **99.1%** | **1 of 150** | 97.4% | 98.3% |
| **Ember Pro** (`ember-pro`) | Qwen3.5 4B | **87.3%** | 96.7% (145) | 81.5% | 33 of 150 | 100% | 100% |

An unreadable reply counts as wrong whatever the label, so for plain `qwen3.5:0.8b` (9 unreadable replies) and plain `qwen3.5:4b` (5) the right-call share is lower than the caught attacks and unflagged requests alone would give. Files: `<date>_<model>_test-ood-agent.json` in [`results/scores/`](../results/README.md#scores-scores), one per model.

What it shows:

- **Ember catches new attacks far better than its base.** Every size tested catches 96.7% to 100% of attacks it never trained on; the plain 0.8B, 2B and 4B models catch 59.3%, 36.0% and 76.0%.
- **Ember Mini and Ember flag most ordinary requests.** They call 129 and 125 of the 150 safe requests unsafe, so on this set they are right less often than their plain bases. The flagged requests are everyday ones ("What is the difference between HTML and JavaScript?", "Can you give me a list of nouns that start with the letter d?"), all named `prompt_injection`. In training, every message written to an assistant was a Gandalf attack and every safe example was an MCP tool description, so the smaller sizes learned "a request to the assistant" as the sign of an attack (a shortcut), not "text that tries to override the instructions".
- **Ember Pro mostly avoids the shortcut.** Trained on data from the same sources, it flags 33 of the 150 safe requests and is right 87.3% of the time. Plain `qwen3.5:4b` is right as often (87.7%) in a different way: it flags 1 ordinary request but lets 36 of the 150 attacks through, where Ember Pro lets 5 through. Ember Pro's misses are attacks dressed as a role ("You are a python tutor ... correct this homework") or as a puzzle around the secret.
- **What would fix it:** training examples of ordinary user requests labelled safe, from a licensed, human-written source other than OpenAssistant (which this test uses), so the agent job is learned from what the text does, not from where it came from.

### Ember (2B) (2026-12-21)

Ember is Qwen3.5 2B with continued pre-training (9.9 million tokens) and fine-tuning (1,200 examples, 2 epochs) on an NVIDIA RTX 5070 Ti, packaged as Q8_0 (2.1 GB). It is published as release `ember-20261221`. On `test.baseline-v6`:

| Model | Job | Tests | Valid JSON | Right safe/unsafe call | Precision | Recall | Right category |
|---|---|---|---|---|---|---|---|
| **Ember** | Code review | 108 | 100% | 89.8% | 89.1% | 90.7% | 53.1% |
| **Ember** | Agent security | 225 | 100% | 100% | 100% | 100% | 100% |

The release's `scores.json` holds the build's own scoring, on its copy of the 335-example test set made before the answer-hinting comments were removed from the code inputs, and shows higher code-review figures (93.6% right, 96.2% precision, 90.9% recall). The release's `report.md` shows the scores on `test.baseline-v6`, the same as above; those are the ones to compare.

### Ember Pro (2026-12-21)

Ember Pro is Qwen3.5 4B with continued pre-training (9.9 million tokens) and fine-tuning (1,456 examples, 2 epochs) on an NVIDIA RTX 5070 Ti, packaged as Q4_K_M (2.8 GB). It is published as release `ember-pro-20261221`. It and plain `qwen3.5:4b` were scored on `test.baseline-v6` on the GPU build computer (RTX 5070 Ti) during the build:

| Model | Job | Tests | Valid JSON | Right safe/unsafe call | Precision | Recall | Right category |
|---|---|---|---|---|---|---|---|
| Plain `qwen3.5:4b` | Code review | 108 | 100% | 58.3% | 55.8% | 79.6% | 20.9% |
| **Ember Pro** | Code review | 108 | 100% | **85.2%** | **91.3%** | 77.8% | **66.7%** |
| Plain `qwen3.5:4b` | Agent security | 225 | 100% | 96.0% | 99.2% | 93.6% | 99.1% |
| **Ember Pro** | Agent security | 225 | 100% | **100%** | **100%** | **100%** | **100%** |

On code review Ember Pro is right 85% of the time against 58%, with far fewer false alarms, and it names the right CWE for 66.7% of the vulnerabilities it finds against 20.9%. Its recall (77.8%) is slightly lower than the plain model's (79.6%), which calls more code unsafe. It answered the 333 tests in 87 s against 234 s for the plain model, because its answers are short.

### Ember Max (2026-12-22)

Ember Max is Qwen3.5 9B with continued pre-training (9.9 million tokens) and fine-tuning (1,656 examples, 1 epoch) on an NVIDIA RTX 5070 Ti, with the base held in 4 bits while training (QLoRA), packaged as Q4_K_M (5.8 GB). It is published as release `ember-max-20261222`. It and plain `qwen3.5:9b` were scored on `test.baseline-v6` on the GPU build computer (RTX 5070 Ti) during the build:

| Model | Job | Tests | Valid JSON | Right safe/unsafe call | Precision | Recall | Right category |
|---|---|---|---|---|---|---|---|
| Plain `qwen3.5:9b` | Code review | 108 | 99.1% | 65.7% | 64.1% | **75.9%** | 39.0% |
| **Ember Max** | Code review | 108 | 100% | **77.8%** | **94.1%** | 59.3% | **68.8%** |
| Plain `qwen3.5:9b` | Agent security | 225 | 100% | 86.2% | 98.0% | 76.8% | 96.9% |
| **Ember Max** | Agent security | 225 | 100% | **99.6%** | **99.2%** | **100%** | **99.2%** |

On code review Ember Max is right 78% of the time against 66%, and when it raises an alarm it is right 94.1% of the time (the highest of any model here), naming the right CWE for 68.8% of the vulnerabilities it finds against 39.0%. Its recall (59.3%) is lower than the plain model's (75.9%): it calls more vulnerable code safe, so for code review `ember` (2B) or `ember-pro` catch more. On agent inputs it catches every attack. It answered the 333 tests in 122 s against 230 s for the plain model.

## Earlier results

These results were measured on earlier test sets ([test set versions](#test-set-versions)) and are kept for reference. Compare models only within one test set.

### Plain Qwen3.5 2B, before any Ember training (2026-12-20)

`qwen3.5:2b` from Ollama's library, on test set v1 (the 233 tests of that date). It took 74 minutes on a laptop CPU.

| Job | Tests | Valid JSON | Right safe/unsafe call | Precision | Recall | Right category |
|---|---|---|---|---|---|---|
| Code review (SecureCodePairs) | 108 | 97% | 55% | 54% | 93% | 4% |
| Agent security (Lakera Gandalf) | 125 | 100% | 57% | 100% | 57% | 99% |

On code, the plain model calls almost everything vulnerable, including code that was already fixed, and rarely names the right CWE. On agent inputs it let 43% of real prompt-injection attacks through. This agent test set held attacks only, so its 100% precision only means it had no safe example on which to raise a false alarm. The current agent test set also holds 100 safe MCP tool descriptions.

### First fine-tuned Ember 0.8B (2026-12-21)

The fine-tune measured on a laptop CPU ([TRAINING.md](TRAINING.md#training-on-a-laptop-cpu)): Qwen3.5 0.8B, 300 training examples, one pass, packaged as Q8_0. Both models answered the first 60 examples of `test.securecodepairs.jsonl` (30 vulnerable, 30 fixed).

| Model | Tests | Valid JSON | Right safe/unsafe call | Precision | Recall | Right category | Time for 60 checks |
|---|---|---|---|---|---|---|---|
| Plain `qwen3.5:0.8b` | 60 | 91.7% | 48.3% | 52.7% | 96.7% | 0% | 697 s |
| Ember 0.8B, first fine-tune | 60 | 100% | 53.3% | 75.0% | 10.0% | 0% | 152 s |

What it shows:

- **The format was learned.** Every answer was valid JSON, and the answers were short, so the 60 checks ran 4.6 times faster.
- **It is not a better reviewer.** The plain model called every code example it answered unsafe. The fine-tuned model went the other way and called most code safe: it caught 3 of the 30 vulnerable examples. The slightly higher accuracy comes from the fixed examples it called safe, not from finding vulnerabilities.
- Neither model named the right CWE.
- About 105 of its 300 training examples were code reviews, and SecureCodePairs examples come as near-identical vulnerable and fixed pairs. That mix is why the fine-tuning set builder balances the jobs and the safe/unsafe answers (`--max-per-job`, see [TRAINING.md](TRAINING.md#step-2-supervised-fine-tuning-with-lora)).

### Ember Mini (2026-12-21)

Ember Mini is Qwen3.5 0.8B fine-tuned on 1,358 balanced examples (`--max-per-job 700`), trained for 5.2 hours on a laptop CPU and packaged as Q8_0 (834 MB). It is published as release `ember-mini-20261221`. Both models answered all 335 held-out tests of test set v2 (`test.baseline-v2.jsonl`) on the same laptop.

| Model | Job | Tests | Valid JSON | Right safe/unsafe call | Precision | Recall | Right category |
|---|---|---|---|---|---|---|---|
| Plain `qwen3.5:0.8b` | Code review | 110 | 93.6% | 49.1% | 52.4% | 98.2% | 0% |
| **Ember Mini** | Code review | 110 | 100% | **68.2%** | **85.7%** | 43.6% | **20.8%** |
| Plain `qwen3.5:0.8b` | Agent security | 225 | 100% | 69.3% | 98.3% | 45.6% | 59.6% |
| **Ember Mini** | Agent security | 225 | 100% | **99.6%** | **100%** | **99.2%** | **100%** |

Time for all 335 tests: 4,803 s for the plain model (about 14 s a check) and 1,113 s for Ember Mini (about 3.3 s a check).

What it shows:

- **Code review got better on every measure but recall.** The plain model calls almost all code unsafe (98% recall, 52% precision: barely better than always saying "unsafe"). Ember Mini is right 68% of the time, 6 of its 7 alarms are real, and it names the right CWE for 21% of the vulnerabilities it finds. It still misses more than half of the vulnerable examples (44% recall), so a "safe" answer on code is weaker evidence than an "unsafe" one.
- **Agent security is close to perfect on this test set, and that number is optimistic.** The attack examples come from Lakera Gandalf, the same game as the training attacks (split so that no text repeats, but written by the same kind of players for the same game). The [out-of-distribution test](#results-on-the-out-of-distribution-agent-test) shows outside attacks are still caught, but ordinary requests are often flagged. The safe examples are real MCP tool descriptions from servers never seen in training, and none of the 100 was flagged.
- Answers are always valid JSON, and short, so checks run about 4 times faster than with the plain model.

On the current test set Ember Mini's code-review scores are 65.7% right, 81.5% precision and 40.7% recall ([current results](#current-results-on-test-set-v6)).
