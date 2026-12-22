# Results

The measured record behind the scores in the main README and [docs/EVALUATION.md](../docs/EVALUATION.md): every scoring run, the training logs, and the corpus leak checks. Files are named `<date>_<model>_<test set>`. Paths inside them are relative to the repository root.

## Scores (`scores/`)

Each file is the output of `python -m ember.evaluate`: per job (`code`, `agent`) and overall, the number of tests, valid JSON (`format_ok`), right safe/unsafe call (`accuracy`), `precision`, `recall`, right category (`category_hit`), plus the model, the number of examples and the seconds taken. What each measure means: [docs/EVALUATION.md](../docs/EVALUATION.md#what-is-measured).

| File | Model | Test set |
|---|---|---|
| `2026-12-20_qwen3.5-2b_test-v1.json` | plain `qwen3.5:2b` | first combined test set (108 code review, 125 agent security) |
| `2026-12-21_qwen3.5-0.8b_securecodepairs-first60.json` | plain `qwen3.5:0.8b` | first 60 SecureCodePairs tests |
| `2026-12-21_ember-0.8b-first-finetune_securecodepairs-first60.json` | first Ember 0.8B fine-tune (300 examples) | first 60 SecureCodePairs tests |
| `2026-12-21_qwen3.5-0.8b_test-v2.json` | plain `qwen3.5:0.8b` | `test.baseline-v2` (335 tests) |
| `2026-12-21_ember-mini_test-v2.json` | Ember Mini | `test.baseline-v2` (335 tests) |
| `2026-12-21_ember-mini_test-v3.json` | Ember Mini | `test.baseline-v3` (335 tests; advice comments stripped from 2 code inputs) |
| `2026-12-21_ember-pro_test-v6.json` | Ember Pro and plain `qwen3.5:4b`, scored on the GPU build computer (RTX 5070 Ti) during the build | `test.baseline-v6` (333 tests) |
| `2026-12-22_ember-max_test-v6.json` | Ember Max and plain `qwen3.5:9b`, scored on the GPU build computer (RTX 5070 Ti) during the build | `test.baseline-v6` (333 tests) |
| `2026-12-21_ember-mini_test-v6.json` | Ember Mini | `test.baseline-v6` (333 tests) |
| `2026-12-21_ember_test-v6.json` | Ember (2B) | `test.baseline-v6` (333 tests) |
| `2026-12-21_qwen3.5-0.8b_test-v6.json` | plain `qwen3.5:0.8b` | `test.baseline-v6` (333 tests) |
| `2026-12-21_qwen3.5-2b_test-v6.json` | plain `qwen3.5:2b` | `test.baseline-v6` (333 tests) |
| `2026-12-21_ember-mini_test-ood-agent.json` | Ember Mini | `test.ood_agent` (300 tests, out-of-distribution agent security) |
| `2026-12-21_ember_test-ood-agent.json` | Ember (2B) | `test.ood_agent` (300 tests) |
| `2026-12-21_ember-pro_test-ood-agent.json` | Ember Pro | `test.ood_agent` (300 tests) |
| `2026-12-21_qwen3.5-0.8b_test-ood-agent.json` | plain `qwen3.5:0.8b` | `test.ood_agent` (300 tests) |
| `2026-12-22_qwen3.5-2b_test-ood-agent.json` | plain `qwen3.5:2b` | `test.ood_agent` (300 tests) |
| `2026-12-22_qwen3.5-4b_test-ood-agent.json` | plain `qwen3.5:4b` | `test.ood_agent` (300 tests) |

Ember Mini scores the same on v2 and v3. `test.baseline-v6` is the current test set; the score table in the main README comes from its files.

## Training logs (`training/`)

The `train_log.jsonl` of each laptop fine-tune, and the GPU training logs of Ember Pro and Ember Max, one JSON object per line: a `start` record with the settings and parameter counts, a `step` record per optimizer step (training loss, learning rate, time) and an `eval` record with the validation loss, then `done`.

| File | Model |
|---|---|
| `2026-12-21_ember-0.8b-first-finetune_train_log.jsonl` | first Ember 0.8B fine-tune: 300 examples (298 within the length limit), one pass |
| `2026-12-21_ember-mini_train_log.jsonl` | Ember Mini: 1,358 balanced examples (1,342 within the length limit), 168 steps, 5.2 hours on a laptop CPU |
| `2026-12-21_ember-pro_pretrain_log.jsonl` | Ember Pro continued pre-training: 9.9M tokens, validation loss 1.972 to 1.318, RTX 5070 Ti |
| `2026-12-21_ember-pro_finetune_log.jsonl` | Ember Pro fine-tune: 1,456 examples (1,449 within the length limit), 2 epochs, validation loss 0.461 to 0.072 |
| `2026-12-22_ember-max_pretrain_log.jsonl` | Ember Max continued pre-training: 9.9M tokens with a 4-bit base (QLoRA), validation loss 1.847 to 1.258, RTX 5070 Ti |
| `2026-12-22_ember-max_finetune_log.jsonl` | Ember Max fine-tune: 1,656 examples (1,648 within the length limit), 1 epoch, validation loss 0.583 to 0.069 |

The models built on an NVIDIA GPU (Ember, Ember Pro, Ember Max) carry their training summary, validation losses and scores in the `report.md` and `scores.json` of their GitHub release. Ember (2B) has no training log file: its losses and times are recorded in its release report only.

## Checks (`checks/`)

| File | What it checks |
|---|---|
| `2026-12-20_corpus-vs-test-13gram-leakscan.json` | Whether any 13-word sequence of a test example appears in the pre-training corpus (496 test examples of that date): 0 overlaps |
| `2026-12-21_corpus-vs-test-v6-13gram-leakscan.json` | The same check for the 333 examples of `test.baseline-v6` against the corpus rebuilt on 2026-12-21 (email addresses in advisory text replaced): 0 overlaps |
| `2026-12-22_corpus-vs-ood-agent-13gram-leakscan.json` | The same check for the 300 examples of the out-of-distribution agent test (`test.ood_agent`) against the same corpus: 0 overlaps |
