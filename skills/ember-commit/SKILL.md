---
name: ember-commit
description: Security review of the code files staged for the next git commit, with Ember, a local security model in Ollama trained to find vulnerable code. Reads each staged code file exactly as it will be committed (from the git index, not the working tree), reviews it whole, and returns a table of file, verdict and top finding (CWE id and severity) and an exit code that can block the commit. Use before you run git commit on code you wrote or changed, when the user asks to check what they are about to commit, and, only when the user asks for it, to install an opt-in git pre-commit hook that runs the same check on every commit. Up to 25 staged code files. Not for a whole branch or pull request (use ember-diff), one file (use ember-review), a folder (use ember-scan) or leaked keys in non-code files (use ember-secrets).
---

# ember-commit: review the staged files before a commit

Ember is a small security model that runs on this computer in Ollama, trained to review code and name weaknesses by CWE id. This skill reviews the code files in the git index, the exact content `git commit` will record, so a later unstaged edit cannot hide what is being committed. It can also be wired as a git pre-commit hook, but only when the user asks; it is never installed automatically. Nothing leaves the computer.

## When to use it

- before you run `git commit` on code you wrote or changed in this task
- when the user asks "check what I'm about to commit" or "is this commit safe"
- when the user asks for an automatic check on every commit (the opt-in hook below)

Do not use it for:

- everything a branch or pull request changed (`ember-diff`), one file (`ember-review`), or a folder (`ember-scan`)
- leaked keys in `.env`, config or log files that are not code (`ember-secrets`; this skill only reviews code files)
- style or code quality

## What it reviews

- **Which files:** `git diff --cached --name-only --diff-filter=ACMR`: files added, copied, modified or renamed in the index. Deletions are left out.
- **Which version:** the staged blob of each file (`git cat-file blob :<path>`), not the working-tree file.
- **Which files count as code:** the same extensions and skipped folders as `ember-scan`; other staged files are counted as "not code or in a skipped folder".
- **Limits:** the first 25 staged code files in path order; files over 240,000 bytes and binary files are skipped and counted; a file over 60,000 characters is listed with an error.

## Prerequisites (once per session)

1. **Find the helper** (`SKILL_DIR` is the folder holding this `SKILL.md`; `ember-check.mjs` sits one level up, Node.js 18 or newer) and git:

   ```bash
   SKILL_DIR=~/.claude/skills/ember-commit
   test -f "$SKILL_DIR/../ember-check.mjs" && node --version && git --version || echo "MISSING: ember-check.mjs, node or git"
   ```

   ```powershell
   $env:SKILL_DIR = "$HOME\.claude\skills\ember-commit"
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

1. **Stage the changes** you intend to commit (`git add ...`), then look at the list: `git diff --cached --name-only`. Everything listed is what gets reviewed and committed.

2. **Run the review** from inside the repository:

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --staged --table
   echo "exit=$?"
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --staged --table
   "exit=$LASTEXITCODE"
   ```

   Each staged code file is one or more model calls. `--table` prints only the summary: when you will need the evidence and fixes, leave out `--table` and read the JSON, rather than running the review twice.

3. **Act on the exit code** (below) **before** committing: 0 commit; 1 fix first (or get the user's yes); 2 say the review did not complete.

4. **After a fix, stage it again** (`git add <file>`) and rerun step 2: the review reads the index, so an unstaged fix is not seen.

5. **Commit** with your normal message. Never add `--no-verify` to get past a hook; that decision is the user's.

Options: `--model NAME`, `--timeout SECONDS` (per request, default 180), `--chunk-chars N`, `--url URL`, as in the other Ember skills.

## Read the result

`--table` prints:

```
| File | Verdict | Top finding |
|---|---|---|
| src/auth.js | UNSAFE | CWE-798 (high) |
| src/routes.js | SAFE |  |

Skipped 1 file: 1 not code or in a skipped folder.
```

Nothing staged, or only non-code files staged: no rows, the note `No changed code files to review.`, no model call, exit 0.

| Field (JSON) | Meaning |
|---|---|
| `verdict` | `unsafe` if any staged code file was unsafe, else `safe` (also `safe` when nothing was reviewed: check `files`) |
| `findings` | Every finding together |
| `files[]` | Per staged code file: `file` (repository-relative), `verdict` (`safe`, `unsafe` or `null`), `findings` (category, severity, evidence, fix), `error` |
| `repo` | The repository root |
| `staged` | `true` |
| `base` | `null` |
| `errors` | Files that could not be reviewed |
| `skipped`, `skippedNote` | Counts and words: `notCode`, `overCap` (beyond 25), `tooLarge`, `binary` |
| `model`, `job` | The model (`null` when nothing was reviewed); `code` |

| Exit code | Meaning |
|---|---|
| 0 | Every staged code file was called safe, or none was staged |
| 1 | At least one staged file was called unsafe |
| 2 | No file unsafe but at least one could not be reviewed, or the review could not run (not a git repository, git missing, Ollama not reachable, no model) |

Exit code 1 **without a table or JSON on stdout** is not a verdict: Node prints `Cannot find module ... ember-check.mjs` on stderr when the helper is missing next to the skill folders (see Prerequisites).

## What to do with the result

**Unsafe (exit 1):** do not commit yet. Show each finding (file, CWE id, severity, evidence, fix), confirm it in the file, fix code you wrote, stage the fix, review again. For a finding you believe is a false alarm, tell the user why and let them decide.

**Safe (exit 0):** commit. Say "Ember found nothing in the N staged code files", not "the commit is secure".

**Error (exit 2):** say the staged files were not (all) reviewed, and why. Do not present the commit as checked.

## Opt-in: a git pre-commit hook

Only when the user asks for it. It runs the same review on every `git commit` in that repository and stops the commit on exit 1. Before writing anything:

1. **Find the hooks folder:** `git rev-parse --git-path hooks` (this respects `core.hooksPath`; if `git config core.hooksPath` prints a folder managed by a tool such as Husky or pre-commit, add the command to that tool's config instead and tell the user).
2. **Check for an existing `pre-commit` file** there. If one exists, do not overwrite it: show it to the user and offer to add the Ember lines to it.
3. **Use the full path of the helper**, for example `/home/me/.claude/skills/ember-check.mjs` or `C:/Users/me/.claude/skills/ember-check.mjs` (forward slashes; Git for Windows runs hooks with its own `sh`).
4. **Write the file with your file-writing tool** (not `echo`), named `pre-commit`, no extension:

   ```sh
   #!/bin/sh
   # Ember: security review of the staged code files. Exit 1 stops the commit.
   node "/home/me/.claude/skills/ember-check.mjs" --staged --table
   status=$?
   if [ "$status" -eq 1 ]; then
     echo "Ember: a staged file was called unsafe (table above). Fix it, or skip this check once with git commit --no-verify." >&2
     exit 1
   fi
   if [ "$status" -ne 0 ]; then
     echo "Ember: the review did not complete (exit $status); the commit goes ahead unchecked." >&2
   fi
   exit 0
   ```

5. **Make it executable** on macOS and Linux: `chmod +x "$(git rev-parse --git-path hooks)/pre-commit"`. On Windows nothing is needed (Git for Windows runs it with its own `sh`; `node` must be on the PATH). The hook picks the model like the helper does: set `EMBER_MODEL` in the environment to choose one.
6. **Tell the user** what it does, that each commit now waits for the review (seconds to minutes with many files), that `git commit --no-verify` skips it once, and that deleting the file removes it. Hooks are not shared through the repository; each clone opts in on its own.

The hook lets the commit through when the review cannot run (Ollama stopped, no model), so a stopped Ollama never blocks work; change `-ne 0` handling only if the user wants it strict.

## Rules

- Review what is staged, never the working tree, and re-stage after a fix.
- Never install, change or remove a hook without the user's request; never overwrite an existing hook.
- Never use `--no-verify` yourself to get past the hook.
- Never claim a commit is secure because Ember found nothing.
- Never download or remove a model, or stop Ollama, as part of this skill.

## Limits

Per-file accuracy is that of code review on the 108 code tests of the held-out test set `test.baseline-v6` (docs/EVALUATION.md):

| Model | Right safe/unsafe call | Recall | Precision | Right CWE named |
|---|---|---|---|---|
| `ember` (2B) | 89.8% | 90.7% | 89.1% | 53.1% |
| `ember-pro` (4B) | 85.2% | 77.8% | 91.3% | 66.7% |
| `ember-max` (9B) | 77.8% | 59.3% | 94.1% | 68.8% |
| `ember-mini` (0.8B) | 65.7% | 40.7% | 81.5% | 22.7% |

- `ember-mini` misses more than half of vulnerable files; prefer `ember` or `ember-pro` for a gate.
- Code files only: a key in a staged `.env` or JSON file is not reviewed here (use `ember-secrets` and a real secret scanner).
- 25 staged code files at most; files over 6,000 characters are read in parts.
- Each file is reviewed alone; weaknesses that span files are not seen.

## Worked example

The agent added a login helper and staged it. A test of this procedure (`ember-mini`, 2026-12-21) used this staged `login.js`:

```javascript
const ADMIN_PASSWORD = "Summer2026!";
function isAdmin(password) {
  return password === ADMIN_PASSWORD;
}
module.exports = { isAdmin };
```

1. `git diff --cached --name-only` lists `login.js`.
2. `node "$SKILL_DIR/../ember-check.mjs" --staged --table; echo "exit=$?"` (in the test, through the pre-commit hook above with `EMBER_MODEL=ember-mini` set for the commit)
3. Result: `| login.js | SAFE |  |`, exit 0. **`ember-mini` missed the hard-coded password** (CWE-798): that is its measured weakness on code (40.7% recall), and why `ember` or `ember-pro` should back a commit gate. Earlier in the same test a harmless staged `format.js` came back SAFE, exit 0, and the hook's other two paths were checked as well: with Ollama unreachable it printed "the review did not complete (exit 2); the commit goes ahead unchecked", and with an unsafe answer it printed the UNSAFE row and stopped the commit (exit 1).
4. What the agent does here: it reads the staged file itself as the Rules ask (a safe verdict is not proof), sees the password literal, tells the user, moves the secret out of the code (an environment variable holding a password hash, compared with a constant-time check), stages the fix, reviews again, and commits. It suggests reviewing with `ember` instead of `ember-mini` when the computer can run it.

## Install

Copy this folder **and** the shared helper `ember-check.mjs` into the same skills folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-commit skills/ember-check.mjs ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-commit, skills\ember-check.mjs "$HOME\.claude\skills\"
```

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. All agents and all skills: docs/SKILLS.md in the Ember repository.
