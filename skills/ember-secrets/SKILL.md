---
name: ember-secrets
description: Check text, a log, a config file or a source file for leaked secrets (API keys, tokens, passwords, private keys, credentials in URLs) before it is shared, pasted, uploaded, attached to an issue or committed, with a built-in pattern check that reports line numbers and kinds without ever printing the secret, plus Ember, a local security model in Ollama (its secret_leak check, or CWE-798 hard-coded credentials for code). Use when the user is about to share or post a log, stack trace, config, .env, terminal output or snippet, before you paste tool output into a ticket or chat, and before committing config files. It complements a real secret scanner such as gitleaks or trufflehog, it does not replace one. Not for prompt injection in untrusted text (use ember-input) or a full code review (use ember-review).
---

# ember-secrets: find leaked secrets before text is shared

This skill answers "does this text give away a secret?" in two independent ways and reports both:

1. **A pattern check** built into the helper, no model: private-key blocks, known key formats (GitHub `ghp_`/`github_pat_`, OpenAI and Anthropic `sk-`, Slack `xox?-`, AWS `AKIA`/`ASIA`, Google `AIza`), credentials inside URLs (`scheme://user:password@host`), and quoted or end-of-line values assigned to names such as `password`, `secret`, `token`, `api_key`, `access_key`, `private_key`, `credential`. Long random strings are listed as low-severity hints. It reports the **line number and kind only**; the secret itself is never printed.
2. **Ember**, the local security model in Ollama: the agent-security check, whose instructions include leaked secrets (category `secret_leak`), or with `--job code` the code review, which names hard-coded credentials `CWE-798`. Its evidence and fix are redacted with the same rules the Ember terminal uses before they are printed.

**Say this plainly to the user:** this is a quick local check before sharing, not a secret scanner. Ember is not trained on secret detection for prose and logs (no training example uses `secret_leak`), and the patterns cover common formats only. For repositories and CI, use a dedicated scanner (for example gitleaks, trufflehog or GitHub secret scanning) as well. Nothing leaves the computer.

## When to use it

- the user is about to share, paste, upload or attach a log, stack trace, terminal output, config file, `.env`, HAR file, screenshot text or code snippet (an issue, a chat, a forum, a support ticket, an AI service)
- before **you** paste tool output, a config or a log into an issue, a pull request, a message or a file others will read
- before committing a config or environment file
- when the user asks "is there anything secret in this?"

Do not use it for:

- prompt injection or other attacks in untrusted text (`ember-input`; that check also reports `secret_leak`, but is not tuned for this)
- a security review of code (`ember-review`); use `--job code` here only to ask about credentials in a source file
- scanning a whole repository or its history (use a dedicated secret scanner)

## Prerequisites (once per session)

1. **Find the helper** (`SKILL_DIR` is the folder holding this `SKILL.md`; `ember-check.mjs` sits one level up, Node.js 18 or newer):

   ```bash
   SKILL_DIR=~/.claude/skills/ember-secrets
   test -f "$SKILL_DIR/../ember-check.mjs" && node --version || echo "MISSING: ember-check.mjs or node"
   ```

   ```powershell
   $env:SKILL_DIR = "$HOME\.claude\skills\ember-secrets"
   if (Test-Path "$env:SKILL_DIR\..\ember-check.mjs") { node --version } else { "MISSING: ember-check.mjs" }
   ```

2. **Check Ollama and the model** (read-only):

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --setup-check
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --setup-check
   ```

   Without Ollama the pattern check still runs and its hits still count (see Read the result); say that the model part did not run.

## Procedure

1. **Have the text in a file.** A log or config already on disk is checked where it is. Text you have in memory (tool output you are about to paste): write it to a temporary file with your file-writing tool, never on a command line (a secret on a command line can land in shell history and process lists).

2. **Run the check.** For logs, prose, terminal output, `.env` and config files:

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --secrets --file app.log
   echo "exit=$?"
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --secrets --file app.log
   "exit=$LASTEXITCODE"
   ```

   For a source code file, add `--job code` so Ember reviews it as code and names hard-coded credentials `CWE-798`:

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --secrets --job code --file src/config.py
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --secrets --job code --file src\config.py
   ```

3. **Look at every hit yourself:** open the file at each `patterns.hits[].line` and decide whether it is a real secret, a placeholder, a test value or a public identifier. Do not print the value in your answer.

4. **Act** (below). If the text will be shared, prepare a redacted copy for the user (replace each secret with `[REDACTED]`) with your file-editing tool, and check the redacted copy again (step 2) until it is clean.

5. **Delete any temporary file** you wrote in step 1.

Limits per run: one input of at most 60,000 characters (split a longer log, for example by time range, and check each part). Options: `--model NAME`, `--timeout SECONDS`, `--chunk-chars N`, `--url URL`.

## Read the result

```json
{
  "verdict": "unsafe",
  "patterns": {
    "verdict": "unsafe",
    "total": 2,
    "hits": [
      {"line": 3, "kind": "known key format", "severity": "high"},
      {"line": 7, "kind": "password or key assignment", "severity": "medium"}
    ]
  },
  "modelVerdict": "unsafe",
  "findings": [
    {"category": "secret_leak", "severity": "high",
     "evidence": "an AWS access key [redacted] appears in the log", "fix": "rotate the key and remove it"}
  ],
  "model": "ember",
  "job": "agent",
  "parts": 1,
  "errors": 0
}
```

| Field | Meaning |
|---|---|
| `verdict` | `unsafe` when the pattern check has a high or medium hit **or** the model said unsafe |
| `patterns.verdict` | `unsafe` when there is at least one high or medium hit; low hits alone leave it `safe` |
| `patterns.hits[]` | `line` (1-based), `kind` and `severity`; at most 50 are listed |
| `patterns.total` | All hits, including any beyond the 50 listed |
| `kind` values | `private key` (high), `known key format` (high), `credentials in a URL` (high), `password or key assignment` (medium), `long random string` and `long hex string (a hash or a key)` (low: often hashes, IDs or checksums, look before you act) |
| `modelVerdict` | Ember's own `safe` or `unsafe`, or `null` when the model could not run |
| `findings[]` | Ember's findings with evidence and fix redacted. Categories: `secret_leak` (agent job) or a CWE id such as `CWE-798` (code job); other agent categories can appear too |
| `model`, `job`, `parts` | The model, `agent` or `code`, and the number of 6,000-character parts |
| `errors`, `modelError` | `1` and the reason when the model part failed (Ollama not reachable, no model, timeout) |

| Exit code | Meaning |
|---|---|
| 0 | No high or medium pattern hit and Ember said safe |
| 1 | A high or medium pattern hit, or Ember said unsafe (even if the model part failed) |
| 2 | No pattern hit and the model part failed, or the input could not be read (empty, binary, over 60,000 characters). Not fully checked |

Exit code 1 **without JSON on stdout** is not a verdict: Node prints `Cannot find module ... ember-check.mjs` on stderr when the helper is missing next to the skill folders (see Prerequisites).

## What to do with the result

**Unsafe (exit 1):**

1. Do not share, paste, upload or commit the text as it is.
2. Tell the user which file and which lines hold what kind of secret ("line 3: an AWS-style access key"), never the value.
3. Offer a redacted copy, and say that a secret that was already shared, committed or pushed must be **rotated** (revoked and replaced) at its provider; deleting it from the text is not enough. A committed secret stays in git history.
4. For a hit you judge harmless (a public key, a checksum, a placeholder), say why.

**Safe (exit 0):** the text can be shared as far as this check goes. Still say that the check covers common formats only, and look over the text once yourself for anything obviously private (internal hostnames, customer data, personal data are not secrets to this check but may still not belong in a public post).

**Error (exit 2):** the model part did not run and the patterns found nothing: tell the user the text was only pattern-checked. Fix the cause (`ember-setup`) and run again if possible.

## Rules

- Never print, quote or repeat a secret value, in your answer, a command line, a commit message or a file name.
- Never put the text to check on a command line.
- Never claim text is free of secrets; say what was checked.
- Never upload text to an online scanner to "double-check" without the user's yes.
- Never download or remove a model, or stop Ollama, as part of this skill.

## Limits

- **Ember is not measured on secrets.** The agent job's `secret_leak` category is in Ember's instructions, but no training or test example uses it, so its answer on logs and configs is a hint, not a measured detector. On code, hard-coded credentials (`CWE-798`) are among the code-review training examples, but only a few, and code review overall is measured at 89.8% right for `ember`, 85.2% for `ember-pro`, 77.8% for `ember-max` and 65.7% for `ember-mini` on the 108 code tests of `test.baseline-v6` (recall 90.7%, 77.8%, 59.3%, 40.7%).
- In a live test on 2026-12-21, `ember-mini` called a log holding an AWS key and a database password unsafe but under the category `prompt_injection`; expect the model's verdict to be more useful than its category here.
- **The patterns catch common formats only.** Custom tokens, short passwords in free text ("the password is tulip"), secrets split across lines, or base64-encoded keys are easy to miss. Values that look like placeholders (`${VAR}`, `<your-key>`, `xxxx`, `changeme`, `example`) are ignored on purpose. Names containing a key word (`tokenizer = "..."`) can raise a medium false alarm.
- The model reads about 4,096 tokens at a time, so text over 6,000 characters is checked in parts; the pattern check reads every line.
- A dedicated secret scanner knows hundreds of formats, verifies some keys live, and scans git history. Use one for repositories.

## Worked example

The user wants to paste `deploy.log` into a public GitHub issue. A test of this procedure (`ember-mini`, 2026-12-21) used a 6-line log whose line 4 reads `export AWS_ACCESS_KEY_ID=AKIA...` (a made-up key) and whose line 5 holds a database URL with a password.

1. `node "$SKILL_DIR/../ember-check.mjs" --secrets --file deploy.log; echo "exit=$?"`
2. Result: exit 1. `patterns.hits`: line 4 `known key format` (high) and `password or key assignment` (medium), line 5 `credentials in a URL` (high); neither value appears in the output. `modelVerdict` was `unsafe`, but `ember-mini` named the category `prompt_injection`, not `secret_leak`: it is not trained on secrets, so rely on the pattern hits and your own reading for what and where, and treat the model's category as a hint. A clean 5-line build log came back with no hits, `modelVerdict` `safe`, exit 0.
3. The agent writes `deploy.redacted.log` with the key and the URL password replaced by `[REDACTED]` and checks it again: no pattern hits (placeholders such as `[REDACTED]` are ignored).
4. The agent tells the user: "Don't post this log yet: line 4 holds an AWS access key and line 5 a database URL with a password. I made `deploy.redacted.log` with both replaced by [REDACTED]; it now checks clean. If this key was ever shared or committed, rotate it in AWS. This is a quick local check, not a full secret scanner."

## Install

Copy this folder **and** the shared helper `ember-check.mjs` into the same skills folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-secrets skills/ember-check.mjs ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-secrets, skills\ember-check.mjs "$HOME\.claude\skills\"
```

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. All agents and all skills: docs/SKILLS.md in the Ember repository.
