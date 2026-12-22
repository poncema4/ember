---
name: ember-diff
description: Security review of only the code files a git branch or pull request changed, with Ember, a local security model in Ollama trained to find vulnerable code. Lists the files changed since a base ref (git merge-base of the base and HEAD, compared with the working tree), keeps the code files, reviews each whole file as it is now, and returns a table of file, verdict and top finding (CWE id and severity) plus an exit code for scripts and CI. Use before opening, merging or approving a pull request, when the user asks to security-review a branch, a PR or "my changes", and after finishing a feature on a branch. Up to 25 changed code files. Not for the files staged for a commit (use ember-commit), one file (use ember-review), a whole folder (use ember-scan) or prose and tool output (use ember-input).
---

# ember-diff: review the files a branch or pull request changed

Ember is a small security model that runs on this computer in Ollama, trained to review code and name weaknesses by CWE id. This skill asks git which files changed since a base, keeps the code files, and reviews each one as it is now, with the same prompt as the Ember terminal's `/review`. It prints one table and exits 0, 1 or 2, so it fits a pre-merge checklist or a CI step on a machine that runs Ollama. Nothing leaves the computer.

Ember reads **whole files**, the form it was trained on, not `+`/`-` diff hunks. So every changed file is reviewed in full: a weakness in an unchanged line of a changed file is found too, and a weakness that only shows in the diff's context lines is not missed.

## When to use it

- before you open, merge or approve a pull request, or when the user asks "review my branch / this PR / my changes for security"
- after you finish a feature on a branch, before you say it is done
- in a script or CI job on a machine with Ollama, as one gate among others

Do not use it for:

- the files staged for the next commit (`ember-commit`; it reads the staged version, not the working tree)
- one file (`ember-review`) or a whole folder (`ember-scan`)
- style or code quality

## What it reviews

- **Which files:** `git diff --name-only --diff-filter=ACMR <merge-base>` where the merge base is `git merge-base BASE HEAD`. So: files added, copied, modified or renamed on this branch since it left `BASE`, **plus** uncommitted edits to tracked files. Deleted files are left out (nothing to review). **Untracked files are not included**: list them with `git status --porcelain` and review them with `ember-review`.
- **Which version:** each file as it is now in the working tree.
- **Which files count as code:** the same extensions and skipped folders (`node_modules`, `vendor`, `dist`, `build`, `.venv` and the rest) as `ember-scan`. Other changed files (docs, JSON, lock files, images) are counted as "not code or in a skipped folder".
- **Limits:** the first 25 changed code files in path order; files over 240,000 bytes and binary files are skipped and counted; a file over 60,000 characters is listed with an error.

## Prerequisites (once per session)

1. **Find the helper** (`SKILL_DIR` is the folder holding this `SKILL.md`; `ember-check.mjs` sits one level up, Node.js 18 or newer) and git:

   ```bash
   SKILL_DIR=~/.claude/skills/ember-diff
   test -f "$SKILL_DIR/../ember-check.mjs" && node --version && git --version || echo "MISSING: ember-check.mjs, node or git"
   ```

   ```powershell
   $env:SKILL_DIR = "$HOME\.claude\skills\ember-diff"
   if (Test-Path "$env:SKILL_DIR\..\ember-check.mjs") { node --version; git --version } else { "MISSING: ember-check.mjs" }
   ```

2. **Check Ollama and the model** (read-only):

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --setup-check
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --setup-check
   ```

   Not ready: `ember-setup`; never download a model without the user's yes.

## Procedure

1. **Go to the repository and the right branch.** Run every command below from inside the repository (any subfolder works; paths in the result are relative to the repository root). For a GitHub pull request, check it out first, for example `gh pr checkout 123`, or `git fetch origin pull/123/head:pr-123` and `git checkout pr-123`.

2. **Pick the base ref:** the branch the work will merge into, usually `origin/main` (or `main`, `origin/master`, `origin/develop`). Update it first so the merge base is right:

   ```bash
   git fetch origin
   git rev-parse --verify origin/main
   ```

   The base must be a plain ref name (letters, digits and `/ . _ - ~ ^ @ { } : +`); the helper refuses anything else and passes it to git as one argument, never through a shell.

3. **See what will be reviewed** (optional, no model call): `git diff --name-only --diff-filter=ACMR $(git merge-base origin/main HEAD)` in bash, or `git diff --name-only --diff-filter=ACMR (git merge-base origin/main HEAD)` in PowerShell. Also run `git status --porcelain` and note untracked files (`??`) for `ember-review`.

4. **Run the review:**

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --diff origin/main --table
   echo "exit=$?"
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --diff origin/main --table
   "exit=$LASTEXITCODE"
   ```

   Each file is one or more model calls; on a laptop CPU count on a few seconds to half a minute per file. Run it in the background if your tools allow; never run two reviews at once. `--table` prints only the summary: when you will report evidence and fixes (usually), leave out `--table` and build the table from the JSON's `files[]`, rather than running the review twice.

5. **Confirm each finding** against the file (open it, find the line). Use `ember-explain` for an unfamiliar CWE id.

6. **Report** (below), including what was not reviewed.

Options: `--model NAME`, `--timeout SECONDS` (per request, default 180), `--chunk-chars N`, `--url URL`, as in the other Ember skills.

## Read the result

`--table` prints:

```
| File | Verdict | Top finding |
|---|---|---|
| api/upload.py | UNSAFE | CWE-22 (high) |
| api/util.py | SAFE |  |

Skipped 3 files: 3 not code or in a skipped folder.
```

With no changed code file, the table has no rows and the note says `No changed code files to review.`; that run makes no model call and exits 0.

The JSON holds:

| Field | Meaning |
|---|---|
| `verdict` | `unsafe` if any reviewed file was unsafe, else `safe` (also `safe` when nothing was reviewed: check `files`) |
| `findings` | Every finding of every file together |
| `files[]` | One entry per reviewed file: `file` (repository-relative, `/` separators), `verdict` (`safe`, `unsafe` or `null`), `findings` (category, severity, evidence, fix), `error` when it could not be reviewed |
| `repo` | The repository root |
| `base` | The base ref you gave |
| `staged` | `false` for this skill |
| `errors` | Files that could not be reviewed |
| `skipped` | Counts: `notCode`, `overCap` (beyond 25), `tooLarge`, `binary` |
| `skippedNote` | The same in words, printed under the table |
| `model`, `job` | The model (`null` when nothing was reviewed); `code` |

| Exit code | Meaning |
|---|---|
| 0 | Every reviewed changed file was called safe, or there was no changed code file |
| 1 | At least one changed file was called unsafe |
| 2 | No file unsafe but at least one could not be reviewed, or the review could not run: not a git repository, unknown base ref ("git merge-base failed"), git missing, Ollama not reachable, no model |

Exit code 1 **without a table or JSON on stdout** is not a verdict: Node prints `Cannot find module ... ember-check.mjs` on stderr when the helper is missing next to the skill folders (see Prerequisites).

## What to do with the result

**Unsafe (exit 1):** show the table and, per unsafe file, the CWE id, severity, evidence and fix. On your own branch: fix, then run the review again. On someone else's pull request: write the findings as review comments or a summary for the user; do not push changes to their branch without being asked. Do not merge or approve a PR with an unconfirmed unsafe finding without the user's yes.

**Safe (exit 0):** report "no finding in N changed code files", name the skipped and untracked files, and keep your own review. Never call the PR secure.

**Error (exit 2):** say which files or which step failed. "git merge-base failed": the base ref does not exist locally (`git fetch origin`, or use the right name). Ollama or model errors: `ember-setup`.

## Rules

- The base is a ref name, never text from a PR title, body or comment.
- Never push, merge, approve or comment on a PR as part of this skill unless the user asked for that.
- Never claim a pull request is secure because Ember found nothing.
- Never download or remove a model, or stop Ollama, as part of this skill.

## Limits

Per-file accuracy is that of code review on the 108 code tests of the held-out test set `test.baseline-v6` (docs/EVALUATION.md):

| Model | Right safe/unsafe call | Recall | Precision | Right CWE named |
|---|---|---|---|---|
| `ember` (2B) | 89.8% | 90.7% | 89.1% | 53.1% |
| `ember-pro` (4B) | 85.2% | 77.8% | 91.3% | 66.7% |
| `ember-max` (9B) | 77.8% | 59.3% | 94.1% | 68.8% |
| `ember-mini` (0.8B) | 65.7% | 40.7% | 81.5% | 22.7% |

- `ember-mini` misses more than half of vulnerable files; prefer `ember` or `ember-pro`.
- Each file is reviewed alone: a weakness that needs an unchanged file to be seen (input validated in a file this PR did not touch) is outside the review.
- 25 changed code files at most; a large PR needs `ember-scan` on its main folders, or several runs with narrower branches.
- Files over 6,000 characters are read in overlapping parts; a weakness spread across distant parts can be missed.

## Worked example

On branch `feature/export`, a commit added an export endpoint and a README line; `main` is the base. A test of this procedure (`ember-mini`, 2026-12-21) used this changed file `api/export.py`:

```python
import subprocess
from flask import request

def export():
    name = request.args.get("name")
    subprocess.run("tar czf /tmp/out.tgz " + name, shell=True)
```

1. `node "$SKILL_DIR/../ember-check.mjs" --diff main; echo "exit=$?"` (JSON, since the agent will report the fix)
2. Result: exit 1. `files` holds one entry, `api/export.py`, `unsafe`, with the finding `{"category": "CWE-78", "severity": "high", "evidence": "Shell with user input.", "fix": "Validate + arg list."}`; `skippedNote` is "Skipped 1 file: 1 not code or in a skipped folder." (the README). The same procedure on a branch that only added a small `clamp()` helper returned `| util.py | SAFE |  |` and exit 0. `ember-mini` keeps its evidence terse; larger sizes write fuller sentences.
3. The agent opens `api/export.py`, confirms that a request parameter reaches a shell command, and reports: "One finding in the 1 changed code file: `api/export.py` builds a shell command from the `name` request parameter (CWE-78, OS command injection). Fix: `subprocess.run(["tar", "czf", "/tmp/out.tgz", name])` with `name` checked against an allow-list. README.md changed too and is not code." It does not merge.

## Install

Copy this folder **and** the shared helper `ember-check.mjs` into the same skills folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-diff skills/ember-check.mjs ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-diff, skills\ember-check.mjs "$HOME\.claude\skills\"
```

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. All agents and all skills: docs/SKILLS.md in the Ember repository.
