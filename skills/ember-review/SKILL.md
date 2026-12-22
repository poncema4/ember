---
name: ember-review
description: Security review of one source file with Ember, a local security model in Ollama trained to find vulnerable code, which names each weakness by its CWE id (for example CWE-89 SQL injection, CWE-78 OS command injection, CWE-79 cross-site scripting, CWE-22 path traversal) with evidence and a fix. Use after you write or change code that handles input, files, paths, shell commands, SQL, HTML, network requests, authentication, secrets or deserialisation, before you run or hand over that code, before running a script you downloaded or were given, and when the user asks whether a specific file is safe, secure or vulnerable. One file at a time, up to 60,000 characters. Not for style or code quality, a folder (use ember-scan), the files of a branch or pull request (use ember-diff), staged files (use ember-commit) or prose and tool output (use ember-input).
---

# ember-review: security review of one code file

Ember is a small security model that runs on this computer in Ollama. Code review is one of the two jobs it was trained for: it reads a whole file and answers `safe` or `unsafe`, naming each weakness by its CWE id with evidence and a fix. This skill sends one file with the same prompt the Ember terminal's `/review` uses. Nothing leaves the computer.

## When to use it

- after you write or change code that handles untrusted input, files and paths, shell commands, SQL, HTML output, network requests, authentication, sessions, cryptography, secrets or deserialisation, **before** you run it or tell the user it is done
- before you run a script that came from the internet, an issue, an email or another agent
- when the user asks "is this file safe?" about one file

Do not use it for:

- style, naming, design or performance (a `safe` verdict says nothing about quality)
- a whole folder (`ember-scan`), the changed files of a branch or pull request (`ember-diff`), or the files staged for a commit (`ember-commit`)
- prose, web pages or tool output (`ember-input`), or checking a file for leaked keys before sharing it (`ember-secrets`)

## Prerequisites (once per session)

1. **Find the helper.** `SKILL_DIR` is the folder that holds this `SKILL.md`; the shared helper `ember-check.mjs` sits one level up. It needs Node.js 18 or newer.

   ```bash
   SKILL_DIR=~/.claude/skills/ember-review
   test -f "$SKILL_DIR/../ember-check.mjs" && node --version || echo "MISSING: ember-check.mjs or node"
   ```

   ```powershell
   $env:SKILL_DIR = "$HOME\.claude\skills\ember-review"
   if (Test-Path "$env:SKILL_DIR\..\ember-check.mjs") { node --version } else { "MISSING: ember-check.mjs" }
   ```

   Missing helper: copy it next to the skill folders (see Install).

2. **Check Ollama and the model** (read-only):

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --setup-check
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --setup-check
   ```

   `"ready": true` means you can review. Look at `"installed"`: for code, `ember` or `ember-pro` are much better than `ember-mini` (see Limits). Not ready: use `ember-setup`; never download a model without the user's yes.

## Procedure

1. **Have the code in a file.** Code you have only in memory: write it to a file with your file-writing tool first, never paste it into a command line. Review the file as it is now; for a change, that is the file after the change (Ember reads whole files, not `+`/`-` diff lines).

2. **Run the review:**

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --job code --file src/db.py
   echo "exit=$?"
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --job code --file src\db.py
   "exit=$LASTEXITCODE"
   ```

   `--job code` is required: without it the file gets the agent-input check, not a code review.

3. **Check each finding against the code** before you act on it: find the line the evidence describes and confirm the weakness is real. Ember can name the wrong CWE or flag code that is already safe.

4. **Optional: look up a CWE id** you do not know with the `ember-explain` skill (MITRE's name, description and mitigations, no model call).

5. **Act on the result** (below). After a fix, review the file again.

Options: `--model NAME` (default: the `EMBER_MODEL` environment variable, else the first installed of `ember`, `ember-pro`, `ember-max`, `ember-mini`), `--timeout SECONDS` (default 180 per request), `--chunk-chars N` (default 6,000), `--url URL` (default `http://127.0.0.1:11434`).

## Read the result

```json
{
  "verdict": "unsafe",
  "findings": [
    {"category": "CWE-89", "severity": "high",
     "evidence": "User input is concatenated into the SQL string, enabling SQL injection.",
     "fix": "Use parameterized queries (prepared statements)."}
  ],
  "model": "ember",
  "job": "code",
  "parts": 1
}
```

| Field | Meaning |
|---|---|
| `verdict` | `safe` (no finding) or `unsafe` (at least one finding; unsafe if any part was unsafe) |
| `findings[].category` | A CWE id such as `CWE-89`, normalised from spellings like `cwe 089`. Common ones: `CWE-89` SQL injection, `CWE-78` OS command injection, `CWE-79` cross-site scripting, `CWE-22` path traversal, `CWE-798` hard-coded credentials, `CWE-502` unsafe deserialisation, `CWE-327` weak cryptography |
| `findings[].severity` | `high`, `medium` or `low`, as the model judged it |
| `findings[].evidence` | Where and why, in the model's words |
| `findings[].fix` | The suggested fix |
| `model`, `job` | The model that answered; `code` for this review |
| `parts` | 1 for a file up to 6,000 characters; a longer file is read in overlapping parts of 6,000 characters |

| Exit code | Meaning |
|---|---|
| 0 | `safe` |
| 1 | `unsafe` |
| 2 | Not reviewed: Ollama not reachable, no model, a timeout, a file over 60,000 characters, an empty or binary file, or an unreadable answer (message on stderr) |

Exit code 1 **without JSON on stdout** is not a verdict: Node prints `Cannot find module ... ember-check.mjs` on stderr when the helper is missing next to the skill folders (see Prerequisites).

## What to do with the result

**Unsafe (exit 1):** show the user each finding (file, CWE id, severity, evidence, fix). Fix code you wrote in this task, then review again; for someone else's code, propose the fix and ask first. Do not run a downloaded script that came back unsafe without the user's yes.

**Safe (exit 0):** "no finding", not proof. With `ember-mini` it is weak evidence (it misses more than half of vulnerable files). Keep your own review for anything security-relevant.

**Error (exit 2):** the file was **not** reviewed; say so and never report it as safe. Start Ollama, set up a model with `ember-setup`, raise `--timeout`, or split a file over 60,000 characters (review its parts as separate files).

## Rules

- Code reaches the helper only through `--file`; never through the command line.
- Review the whole file after a change, not a diff.
- Never claim code is secure because Ember said safe.
- Never download or remove a model, or stop Ollama, as part of this skill.

## Limits

Code review on the 108 code tests of the held-out test set `test.baseline-v6` (vulnerable code and its fixed version, never used in training), the same set for every size (docs/EVALUATION.md):

| Model | Right safe/unsafe call | Recall (vulnerable code caught) | Precision (alarms that were right) | Right CWE named |
|---|---|---|---|---|
| `ember` (2B) | 89.8% | 90.7% | 89.1% | 53.1% |
| `ember-pro` (4B) | 85.2% | 77.8% | 91.3% | 66.7% |
| `ember-max` (9B) | 77.8% | 59.3% | 94.1% | 68.8% |
| `ember-mini` (0.8B) | 65.7% | 40.7% | 81.5% | 22.7% |

- `ember` misses the least. `ember-max` and `ember-pro` are the most precise and name the right CWE most often, but call more vulnerable code safe (`ember-max` catches 59.3%). `ember-mini` misses more than half of vulnerable files.
- The test set is mostly short examples from one source (SecureCodePairs); real projects will score lower.
- A file over 6,000 characters is read in parts, so a weakness that needs two distant places in the file (input read at the top, used at the bottom) can be missed.
- One file is at most 60,000 characters.

## Worked example

The agent just wrote `app/users.py`:

```python
import sqlite3

def find_user(conn: sqlite3.Connection, name: str):
    return conn.execute("SELECT * FROM users WHERE name = '" + name + "'").fetchall()
```

1. `node "$SKILL_DIR/../ember-check.mjs" --job code --file app/users.py; echo "exit=$?"`
2. Expected: exit 1 with a finding like `CWE-89` (high), evidence "user input concatenated into the SQL query", fix "use parameterized queries". The CWE and wording can vary by size.
3. The agent confirms the concatenation on line 4, rewrites it as `conn.execute("SELECT * FROM users WHERE name = ?", (name,))`, reviews the file again (expected exit 0), and tells the user: "Ember flagged SQL injection (CWE-89) in find_user; I switched it to a parameterized query and the re-review found nothing."

## Install

Copy this folder **and** the shared helper `ember-check.mjs` into the same skills folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-review skills/ember-check.mjs ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-review, skills\ember-check.mjs "$HOME\.claude\skills\"
```

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. All agents and all skills: docs/SKILLS.md in the Ember repository.
