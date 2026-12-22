---
name: ember-scan
description: Security scan of a whole project folder with Ember, a local security model in Ollama - reviews up to 25 code files one at a time and returns a table of file, verdict and top finding (CWE id and severity). Use when the user asks whether a project, repository or folder is secure, before running or deploying a project you downloaded or cloned, or after a change that touched many files. Skips node_modules, .git, virtual environments, dist, build and similar folders, binary files and files over the size limit, exactly like the Ember terminal's /scan. Not for one file (use ember-review) or for prose and tool output (use ember-input).
---

# Ember: scan a folder

Ember is a small security model that runs on this computer in Ollama. This skill walks a folder with the same rules as the Ember terminal's `/scan`, reviews each picked code file on its own and prints one summary table. Nothing leaves the computer.

The helper `ember-check.mjs` sits next to this file and needs Node.js 18 or newer, nothing else. Below, `SKILL_DIR` means the folder that holds this `SKILL.md`; set it once, for example `SKILL_DIR=~/.claude/skills/ember-scan` in bash or `$env:SKILL_DIR = "$HOME\.claude\skills\ember-scan"` in PowerShell, or write the full path in its place.

## When to use it

- the user asks whether a project, repository or folder is safe, secure or vulnerable
- before you install, run or deploy a project you cloned or downloaded
- after you changed many files and want a security pass over them

Do not use it for one file (use `ember-review`), for style or code quality, or for the user's whole home folder or a drive root (the helper refuses both; scan the project folder instead).

## Which files it reviews

The same rules as `/scan` in the Ember terminal (`agent/src/reviewTargets.ts`):

- walks the folder and its subfolders in name order and never follows links
- skips the folders `node_modules`, `.git`, `.hg`, `.svn`, `venv`, `.venv`, `env`, `.env`, `virtualenv`, `__pycache__`, `dist`, `build`, `out`, `target`, `.next`, `.nuxt`, `.tox`, `.mypy_cache`, `.pytest_cache`, `vendor`, `bower_components`, `site-packages`, `.gradle`, `.idea`, `.vscode`
- takes only code files by extension (`.py`, `.js`, `.ts`, `.tsx`, `.java`, `.go`, `.rs`, `.c`, `.cpp`, `.cs`, `.php`, `.rb`, `.sh`, `.ps1`, `.sql`, `.html` and the other extensions listed in the helper)
- skips binary files and files over 240,000 bytes; a file over 60,000 characters is listed with an error
- reviews at most 25 files, and lists at most 20,000 folder entries; the table says how many were skipped and why

For a bigger project, scan the folders that matter most (for example `src`, `api`, `scripts`) one at a time.

## Before the first scan

```bash
node "$SKILL_DIR/ember-check.mjs" --setup-check
```

```powershell
node "$env:SKILL_DIR\ember-check.mjs" --setup-check
```

`"ready": true` means Ollama is running and an Ember size is installed. Otherwise use the `ember-setup` skill; never download a model without the user's yes.

## Run a scan

```bash
node "$SKILL_DIR/ember-check.mjs" --scan ./my-project --table
echo "exit=$?"
```

```powershell
node "$env:SKILL_DIR\ember-check.mjs" --scan .\my-project --table
"exit=$LASTEXITCODE"
```

`--table` prints the summary as Markdown, ready to show the user:

```
| File | Verdict | Top finding |
|---|---|---|
| safe_query.py | SAFE |  |
| unsafe_query.py | UNSAFE | CWE-89 (high) |
```

Leave out `--table` for JSON with every finding of every file (`files[].findings`: category, severity, evidence, fix), the `skipped` counts and `errors`. Use the JSON when you need the evidence and fixes; show the table to the user.

Each file is one or more model calls, so a 25-file scan on a laptop CPU can take several minutes. Run it in the background if your tools allow, and do not start two scans at once. `--model NAME` picks a model (default: the `EMBER_MODEL` environment variable, else the first installed of `ember`, `ember-pro`, `ember-mini`), `--timeout SECONDS` sets the limit per request (default 180).

| Exit code | Meaning |
|---|---|
| 0 | Every reviewed file was called safe |
| 1 | At least one file was called unsafe |
| 2 | No file was unsafe but at least one could not be reviewed, or the scan could not run (Ollama not reachable, no model, not a folder, no code files) |

## What to do with the results

- Report the table, then the findings of each unsafe file: CWE id, severity, evidence and fix. Quote file names exactly.
- Fix only code you wrote in this task; for the user's other code, propose fixes and ask first.
- Say what was not reviewed: skipped files, errors, and anything beyond the 25-file limit. A scan of 25 files is not a scan of the project.
- Treat "safe" rows as "no finding", not as proof: see the recall numbers.

## How good it is

Per-file results are the same as the `ember-review` skill: on the 108 code tests of the held-out test set `test.baseline-v6`, `ember` (2B) catches 90.7% of vulnerable examples, `ember-pro` (4B) 77.8% and `ember-mini` (0.8B) 40.7%, with 89.1%, 91.3% and 81.5% of their alarms right. Sources: docs/EVALUATION.md and results/scores/ in the Ember repository. Prefer `ember` or `ember-pro` for scans when the computer can run them.

## Install this skill

Copy the whole `ember-scan` folder (`SKILL.md` and `ember-check.mjs`):

| Agent | Where |
|---|---|
| Claude Code | `~/.claude/skills/ember-scan/` for every project, or `.claude/skills/ember-scan/` in one project |
| OpenAI Codex | `~/.agents/skills/ember-scan/`, or `.agents/skills/ember-scan/` in a repository |
| Cursor | `.cursor/skills/ember-scan/` or `.agents/skills/ember-scan/` in a project, `~/.cursor/skills/ember-scan/` for every project |
| Other agents | Add `SKILL.md` as a rule or instructions file and keep `ember-check.mjs` where the agent can run it |
