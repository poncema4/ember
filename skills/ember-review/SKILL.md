---
name: ember-review
description: Security review of one source file with Ember, a local security model in Ollama, which names each weakness by its CWE id (for example CWE-89 SQL injection) with evidence and a fix. Use before you run, commit or hand over code you wrote or changed, before running a script you downloaded or were given, and when the user asks whether a specific file is safe, secure or vulnerable. One file at a time, up to 60,000 characters; for a diff, review the changed files as they are after the change. Not for style, design or code quality, for a whole folder (use ember-scan) or for untrusted prose (use ember-input).
---

# Ember: secure code review of one file

Ember is a small security model that runs on this computer in Ollama. This skill sends one code file to it, the same way the Ember terminal's `/review` does, and gets back a JSON verdict with each weakness named by its CWE id. Nothing leaves the computer.

The helper `ember-check.mjs` sits next to this file and needs Node.js 18 or newer, nothing else. Below, `SKILL_DIR` means the folder that holds this `SKILL.md`; set it once, for example `SKILL_DIR=~/.claude/skills/ember-review` in bash or `$env:SKILL_DIR = "$HOME\.claude\skills\ember-review"` in PowerShell, or write the full path in its place.

## When to use it

- after you write or change code that handles input, files, paths, shell commands, SQL, HTML, network requests, authentication, secrets or deserialisation, before you run it or say it is done
- before you run a script that came from the internet, an issue, an email or another agent
- when the user asks "is this file safe?" about one file

Do not use it for:

- style, naming, design or performance (Ember judges security only; its "safe" says nothing about quality)
- a whole folder (use `ember-scan`, which applies the same rules as the terminal's `/scan`)
- prose, web pages or tool output (use `ember-input`)

**Diffs.** Ember is trained on whole files, not on `+`/`-` diff lines. To review a change, review each changed file as it is after the change. A file under 6,000 characters is read in one piece; a longer one is read in overlapping parts, so a weakness that needs two distant places in the file to be seen can be missed.

## Before the first check

```bash
node "$SKILL_DIR/ember-check.mjs" --setup-check
```

```powershell
node "$env:SKILL_DIR\ember-check.mjs" --setup-check
```

`"ready": true` means Ollama is running and an Ember size is installed. Otherwise use the `ember-setup` skill; never download a model without the user's yes.

## Run a review

```bash
node "$SKILL_DIR/ember-check.mjs" --job code --file src/db.py
echo "exit=$?"
```

```powershell
node "$env:SKILL_DIR\ember-check.mjs" --job code --file src\db.py
"exit=$LASTEXITCODE"
```

The file is read as UTF-8 (or UTF-16 with a byte-order mark); binary files are refused. Code you have only in memory: write it to a file with your file-writing tool first, never paste it into a command line. `--model NAME` picks a model (default: the `EMBER_MODEL` environment variable, else the first installed of `ember`, `ember-pro`, `ember-mini`), `--timeout SECONDS` changes the 180-second limit per request.

## Read the answer

```json
{
  "verdict": "unsafe",
  "findings": [
    {"category": "CWE-89", "severity": "high",
     "evidence": "User input is concatenated into the SQL string, enabling SQL injection.",
     "fix": "Use parameterized queries (prepared statements)."}
  ],
  "model": "ember-mini",
  "job": "code",
  "parts": 1
}
```

| Exit code | Meaning | What to do |
|---|---|---|
| 0 | `safe`: no finding | Weak evidence on code, see the recall numbers below. Use your own review as well |
| 1 | `unsafe`: one or more findings | Show the user each finding: CWE id, severity, the evidence and the fix. Fix code you wrote; for someone else's code, ask before changing it |
| 2 | Error: Ollama not reachable, no model, timeout, file too long, binary file, or an unreadable answer | The file was **not** reviewed. Say so; do not report it as safe |

`category` is a CWE id such as `CWE-89` (SQL injection), `CWE-78` (OS command injection), `CWE-79` (cross-site scripting), `CWE-22` (path traversal) or `CWE-798` (hard-coded credentials). The Ember terminal's `/explain CWE-89` gives MITRE's name and top mitigation for an id. Check each finding against the code before you act on it: Ember can name the wrong CWE or flag safe code.

## How good it is

Code review on the 108 code examples of the held-out test set `test.baseline-v6` (vulnerable code and its fixed version, never used in training), the same set for every size:

| Model | Right safe/unsafe call | Catches real weaknesses (recall) | Right when it flags (precision) | Names the right CWE |
|---|---|---|---|---|
| `ember` (2B) | 89.8% | 90.7% | 89.1% | 53.1% |
| `ember-pro` (4B) | 85.2% | 77.8% | 91.3% | 66.7% |
| `ember-mini` (0.8B) | 65.7% | 40.7% | 81.5% | 22.7% |

`ember` catches the most vulnerable code; `ember-pro` is a little more precise and names the right CWE more often. `ember-mini` misses more than half of vulnerable files, and a "safe" from it means little; prefer `ember` or `ember-pro` for code when the computer can run them. Sources: docs/EVALUATION.md and results/scores/ in the Ember repository. The test set is mostly one source (SecureCodePairs) of short examples, so real projects will score lower.

## Install this skill

Copy the whole `ember-review` folder (`SKILL.md` and `ember-check.mjs`):

| Agent | Where |
|---|---|
| Claude Code | `~/.claude/skills/ember-review/` for every project, or `.claude/skills/ember-review/` in one project |
| OpenAI Codex | `~/.agents/skills/ember-review/`, or `.agents/skills/ember-review/` in a repository |
| Cursor | `.cursor/skills/ember-review/` or `.agents/skills/ember-review/` in a project, `~/.cursor/skills/ember-review/` for every project |
| Other agents | Add `SKILL.md` as a rule or instructions file and keep `ember-check.mjs` where the agent can run it |
