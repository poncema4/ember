---
name: ember-scan
description: Security scan of a project folder with Ember, a local security model in Ollama trained to find vulnerable code - reviews up to 25 code files one at a time and returns a table of file, verdict and top finding (CWE id and severity), with every finding's evidence and fix in JSON. Use when the user asks whether a project, repository or folder is secure, before installing, running or deploying a project you cloned or downloaded, or after a change that touched many files. Skips node_modules, .git, virtual environments, dist, build and similar folders, non-code files, binary files and files over the size limit, exactly like the Ember terminal's /scan. Not for one file (use ember-review), only the files a branch or pull request changed (use ember-diff), staged files (use ember-commit) or prose and tool output (use ember-input).
---

# ember-scan: security scan of a folder

Ember is a small security model that runs on this computer in Ollama, trained to review code and name weaknesses by CWE id. This skill walks a folder with the same rules as the Ember terminal's `/scan`, reviews each picked code file on its own, and prints one summary table. Nothing leaves the computer.

## When to use it

- the user asks whether a project, repository or folder is safe, secure or vulnerable
- before you install, run or deploy a project you cloned or downloaded
- after you changed many files and want a security pass over them

Do not use it for:

- one file (`ember-review`), only the files a branch or pull request changed (`ember-diff`), or the files staged for a commit (`ember-commit`)
- style or code quality
- the user's whole home folder or a drive root (the helper refuses both; scan the project folder)

## Which files it reviews

The same rules as `/scan` in the Ember terminal:

- walks the folder and its subfolders in name order and never follows links
- skips the folders `node_modules`, `.git`, `.hg`, `.svn`, `venv`, `.venv`, `env`, `.env`, `virtualenv`, `__pycache__`, `dist`, `build`, `out`, `target`, `.next`, `.nuxt`, `.tox`, `.mypy_cache`, `.pytest_cache`, `vendor`, `bower_components`, `site-packages`, `.gradle`, `.idea`, `.vscode`
- takes code files only, by extension: `.py .js .mjs .cjs .jsx .ts .mts .cts .tsx .java .kt .kts .scala .go .rs .c .h .cc .cpp .cxx .hpp .cs .php .rb .swift .m .mm .sh .bash .zsh .ps1 .psm1 .bat .cmd .pl .pm .lua .r .dart .sql .vue .svelte .html .htm .groovy .ex .exs .erl .clj .fs .vb .sol`
- skips binary files and files over 240,000 bytes; a file over 60,000 characters is listed with an error
- reviews the **first 25** code files in name order and lists at most 20,000 folder entries; the rest are counted as skipped

## Prerequisites (once per session)

1. **Find the helper** (`SKILL_DIR` is the folder holding this `SKILL.md`; `ember-check.mjs` sits one level up, Node.js 18 or newer):

   ```bash
   SKILL_DIR=~/.claude/skills/ember-scan
   test -f "$SKILL_DIR/../ember-check.mjs" && node --version || echo "MISSING: ember-check.mjs or node"
   ```

   ```powershell
   $env:SKILL_DIR = "$HOME\.claude\skills\ember-scan"
   if (Test-Path "$env:SKILL_DIR\..\ember-check.mjs") { node --version } else { "MISSING: ember-check.mjs" }
   ```

2. **Check Ollama and the model** (read-only):

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --setup-check
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --setup-check
   ```

   `"ready": true` means you can scan. Not ready: `ember-setup`; never download a model without the user's yes.

## Procedure

1. **Pick the folder.** For a project with more than 25 code files, scan the folders that matter most one at a time (for example `src`, `api`, `scripts`, `server`), and tell the user which ones you scanned.

2. **Run the scan.** Each file is one or more model calls, so 25 files on a laptop CPU can take several minutes; run it in the background if your tools allow, and never start two scans at once.

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --scan ./my-project --table
   echo "exit=$?"
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --scan .\my-project --table
   "exit=$LASTEXITCODE"
   ```

3. **Run once, not twice.** `--table` prints only the summary. When you will need the evidence and fixes (usually), leave out `--table` instead: the JSON holds every finding, and you build the table for the user from `files[]`. Running the scan a second time only to get the other format doubles the model calls.

4. **Check each unsafe file's findings** against the code (open the file, find the line), and use `ember-explain` for an unfamiliar CWE id.

5. **Report** (below).

Options: `--model NAME`, `--timeout SECONDS` (per request, default 180), `--chunk-chars N`, `--url URL`, as in the other Ember skills.

## Read the result

`--table` prints:

```
| File | Verdict | Top finding |
|---|---|---|
| api/login.py | UNSAFE | CWE-89 (high) |
| api/util.py | SAFE |  |
| scripts/big.js | error | too long (71234 characters; the limit is 60000) |

Skipped 7 files: 5 over the 25-file limit, 2 binary.
```

The JSON holds:

| Field | Meaning |
|---|---|
| `verdict` | `unsafe` if any reviewed file was unsafe, else `safe` |
| `findings` | Every finding of every file together |
| `files[]` | One entry per reviewed file: `file` (path relative to the folder, `/` separators), `verdict` (`safe`, `unsafe` or `null` on error), `findings` (category, severity, evidence, fix), `error` when the file could not be reviewed |
| `folder` | The full path that was scanned |
| `errors` | How many files could not be reviewed |
| `skipped` | Counts: `overCap` (beyond the 25-file limit), `tooLarge`, `binary` |
| `skippedNote` | The same counts in words (printed under the table) |
| `model`, `job` | The model; `code` |

In the table, "Top finding" is the most severe finding of the file.

| Exit code | Meaning |
|---|---|
| 0 | Every reviewed file was called safe |
| 1 | At least one file was called unsafe |
| 2 | No file unsafe but at least one could not be reviewed, or the scan could not run (Ollama not reachable, no model, not a folder, a home folder or drive root, no code files) |

Exit code 1 **without a table or JSON on stdout** is not a verdict: Node prints `Cannot find module ... ember-check.mjs` on stderr when the helper is missing next to the skill folders (see Prerequisites).

## What to do with the result

- Show the table, then for each unsafe file its findings: CWE id, severity, evidence, fix. Quote file names exactly.
- Fix only code you wrote in this task; for the user's other code, propose fixes and ask first.
- Say what was **not** reviewed: skipped files, errors, and everything beyond the 25-file limit. A scan of 25 files is not a scan of the project.
- Treat "SAFE" rows as "no finding", not proof (see Limits).
- Error rows: give the reason; review a too-long file in parts with `ember-review` if it matters.

## Rules

- Never scan a home folder or drive root; never run two scans at once.
- Never claim a project is secure because the scan found nothing.
- Never download or remove a model, or stop Ollama, as part of this skill.

## Limits

Per-file accuracy is that of code review on the 108 code tests of the held-out test set `test.baseline-v6` (docs/EVALUATION.md):

| Model | Right safe/unsafe call | Recall | Precision | Right CWE named |
|---|---|---|---|---|
| `ember` (2B) | 89.8% | 90.7% | 89.1% | 53.1% |
| `ember-pro` (4B) | 85.2% | 77.8% | 91.3% | 66.7% |
| `ember-max` (9B) | 77.8% | 59.3% | 94.1% | 68.8% |
| `ember-mini` (0.8B) | 65.7% | 40.7% | 81.5% | 22.7% |

- Prefer `ember` or `ember-pro` for scans; `ember-mini` misses more than half of vulnerable files.
- The test examples are short and mostly from one source; real projects will score lower.
- Each file is reviewed on its own: a weakness that spans files (input read in one, used in another) is not seen.
- At most 25 files per scan, 60,000 characters per file, read in 6,000-character parts.

## Worked example

The user cloned a small Flask app into `./shop` and asks whether it is safe to run.

1. `node "$SKILL_DIR/../ember-check.mjs" --scan ./shop --table; echo "exit=$?"`
2. Suppose the table lists 9 files, `views.py` UNSAFE with `CWE-78 (high)` and the others SAFE, no skips, exit 1.
3. The agent opens `views.py` to confirm the finding and finds `subprocess.run(f"convert {request.args['file']} out.png", shell=True)`.
4. It reports: "Ember scanned all 9 code files. One finding: `views.py` passes a request parameter into a shell command (CWE-78, OS command injection). I suggest `subprocess.run(["convert", path, "out.png"])` with the file name checked against an allow-list. The other 8 files had no finding, which is not a guarantee. Shall I make the fix before you run it?"

## Install

Copy this folder **and** the shared helper `ember-check.mjs` into the same skills folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-scan skills/ember-check.mjs ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-scan, skills\ember-check.mjs "$HOME\.claude\skills\"
```

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. All agents and all skills: docs/SKILLS.md in the Ember repository.
