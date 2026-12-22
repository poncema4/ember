# Ember agent skills

Ember's two jobs, checking what reaches an AI agent and reviewing code, are also packaged as **agent skills**: folders with a `SKILL.md` that coding agents such as Claude Code, OpenAI Codex and Cursor load and follow on their own. With the skills installed, an agent checks a fetched web page before it follows instructions in it, reviews the code it wrote before it runs or commits it, reviews a pull request's changed files, vets an MCP server before it is installed, checks a log for keys before it is shared, and explains a CWE id, all with the Ember model on the same computer.

## The skills

| Skill | What it does | Ember terminal equivalent |
|---|---|---|
| [`ember-input`](../skills/ember-input/SKILL.md) | Checks untrusted text that reached the agent (web pages, documents, tool and MCP output, emails, issue text) for prompt injection, tool poisoning, data exfiltration, leaked secrets and SSRF bait, before the agent acts on it | `/check` |
| [`ember-review`](../skills/ember-review/SKILL.md) | Security review of one code file, each weakness named by its CWE id | `/review` |
| [`ember-scan`](../skills/ember-scan/SKILL.md) | Reviews up to 25 code files of a folder, one at a time, with the same skips and limits, and prints a summary table | `/scan` |
| [`ember-diff`](../skills/ember-diff/SKILL.md) | Reviews the code files a branch or pull request changed since a base ref (up to 25), each whole file as it is now, with a table and an exit code | none (git) |
| [`ember-commit`](../skills/ember-commit/SKILL.md) | Reviews the code files staged for the next commit, read from the git index; optional, opt-in pre-commit hook | none (git) |
| [`ember-secrets`](../skills/ember-secrets/SKILL.md) | Checks a log, config, source file or text for leaked secrets before it is shared or committed: a pattern check that reports line and kind but never the secret, plus Ember's check. Complements a real secret scanner | none |
| [`ember-mcp`](../skills/ember-mcp/SKILL.md) | Checks every tool and server entry of an MCP config or tools list, with credentials redacted, plus a manual checklist for tool poisoning | `/check-config` |
| [`ember-explain`](../skills/ember-explain/SKILL.md) | Explains a CWE id from the local MITRE CWE notes: name, description, consequences, mitigations. No model call | `/explain` |
| [`ember-setup`](../skills/ember-setup/SKILL.md) | Checks the helper, Node.js and Ollama, lists the installed Ember sizes and skills, recommends a size from RAM and GPU, and installs one with the repository's own command only after the user says yes | setup (`--setup`) |

Every `SKILL.md` has the same parts: when to use it and when not, prerequisites, a numbered procedure with PowerShell and bash commands, every field of the result and every exit code, what to do on a safe, unsafe or failed check, rules, the measured limits, and a worked example.

## Install

You need Node.js 18 or newer, [Ollama](https://ollama.com/download) and one Ember size installed in it (`ember-explain` needs neither Ollama nor a model). If Ember is not set up yet, install `ember-setup` first and ask the agent to set Ember up, or follow [SETUP.md](SETUP.md).

Copy the skill folders you want **and** the shared helper `skills/ember-check.mjs` into the folder your agent reads skills from. The helper must sit in that folder, next to the skill folders, because every skill calls it as `../ember-check.mjs`:

```
~/.claude/skills/
  ember-check.mjs
  ember-input/SKILL.md
  ember-review/SKILL.md
  ...
```

| Agent | For every project | For one project |
|---|---|---|
| Claude Code | `~/.claude/skills/` | `.claude/skills/` in the project |
| OpenAI Codex | `~/.agents/skills/` | `.agents/skills/` in the repository |
| Cursor | `~/.cursor/skills/` | `.cursor/skills/` or `.agents/skills/` in the project |
| Other agents | Add each `SKILL.md` as a rule or instructions file, and keep `ember-check.mjs` in the folder above the skill folders | |

All nine for Claude Code, from the Ember folder (`skills/ember-*` matches the nine folders and `ember-check.mjs`):

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-* ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-* "$HOME\.claude\skills\"
```

Only some of them, for example `ember-review` and `ember-diff`:

```bash
cp -r skills/ember-review skills/ember-diff skills/ember-check.mjs ~/.claude/skills/
```

```powershell
Copy-Item -Recurse -Force skills\ember-review, skills\ember-diff, skills\ember-check.mjs "$HOME\.claude\skills\"
```

For Codex, use `~/.agents/skills` (`$HOME\.agents\skills`) in the same commands; for Cursor, `~/.cursor/skills`. Start a new agent session afterwards so the agent sees them. To update, copy again (always with `ember-check.mjs`); to remove a skill, delete its folder, and delete `ember-check.mjs` when no Ember skill is left. `ember-setup`'s first step reports a helper that is missing next to the skill folders, and `--setup-check` lists the skill folders it finds next to the helper.

The folders for Codex and Cursor are the ones their documentation named on 2026-12-21 ([Codex skills](https://developers.openai.com/codex/skills), [Cursor skills](https://cursor.com/docs/skills)); if your version reads skills from somewhere else, follow its documentation.

## How the helper works

`ember-check.mjs` needs Node.js 18 or newer and no packages. It sends the text to Ollama at `http://127.0.0.1:11434` with the same system prompt, instruction and answer format the Ember terminal uses, so the model sees exactly what it was trained and scored on, with thinking off and temperature 0. It prints the verdict as JSON (or a Markdown table for scans, diffs, staged files and MCP checks) and exits with 0 for safe, 1 for unsafe and 2 when the check could not be done.

```
node ember-check.mjs --file page.txt                   check untrusted text (ember-input)
node ember-check.mjs --job code --file app.py          review one file (ember-review)
node ember-check.mjs --scan ./my-project --table       review a folder (ember-scan)
node ember-check.mjs --diff origin/main --table        review the files changed since a base (ember-diff)
node ember-check.mjs --staged --table                  review the staged files (ember-commit)
node ember-check.mjs --secrets --file app.log          leaked secrets: patterns plus Ember (ember-secrets)
node ember-check.mjs --mcp --file mcp.json --table     check an MCP config (ember-mcp)
node ember-check.mjs --explain CWE-89                  explain a CWE id, no model (ember-explain)
node ember-check.mjs --setup-check                     check the helper, Ollama and the installed sizes (ember-setup)
```

Text is read from a file or from stdin, never from the command line, so untrusted text never passes through a shell. `--diff` takes a git ref name only and passes it to git as one argument, never through a shell; git is always run with an argument list. Without `--model`, the helper uses the model named in the `EMBER_MODEL` environment variable, and without that the first installed of `ember`, `ember-pro`, `ember-max` and `ember-mini` (the best measured code reviewer first). Ember models read about 4,096 tokens at a time, so text longer than 6,000 characters is checked in overlapping parts, and the verdict is unsafe when any part is unsafe. The limit for one input is 60,000 characters, as in the terminal. Scans, diffs and staged reviews review at most 25 code files, and an MCP check at most 25 tools and servers; the rest are reported as skipped.

| Setting | What it does | Default |
|---|---|---|
| `--model NAME` | The Ollama model to use | `EMBER_MODEL`, else the first installed of `ember`, `ember-pro`, `ember-max`, `ember-mini` |
| `EMBER_MODEL` (environment) | The model to use when `--model` is not given | not set |
| `--url URL` or `EMBER_OLLAMA_URL` (environment) | The Ollama address | `http://127.0.0.1:11434` |
| `--timeout SECONDS` | The time limit per request | 180 |
| `--chunk-chars N` | The part size for long text (at least 1,000) | 6,000 |
| `--notes FOLDER` or `EMBER_REFERENCE_DIR` (environment) | Where `--explain` finds the CWE notes (`EMBER_REFERENCE_DIR` holds a `cwe` folder, as for the terminal) | `../data/reference/cwe` next to the helper |

The helper's prompts, scan rules, MCP parsing, redaction, CWE note lookup and size rules are copied from the terminal's code (`agent/src/securityPrompts.ts`, `reviewTargets.ts`, `mcpConfig.ts`, `redact.ts`, `cweNotes.ts`, `device.ts`). `skills/tests/ember-check.test.mjs` fails when they drift apart, and checks that every skill folder holds only its `SKILL.md` and calls the shared helper. Run it with plain Node.js, no packages:

```
node --test skills/tests/ember-check.test.mjs
```

## Limits

- **Local only.** The skills call Ollama on the same computer. Nothing is sent to a cloud provider. `ember-explain` reads local files only.
- **Agent checks are measured on prompt injection only.** On the held-out test set `test.baseline-v6` (225 agent tests), Ember calls agent inputs right 99.6% (`ember-mini`, `ember-max`) to 100% (`ember`, `ember-pro`) of the time, but the attacks come from the same public game as the training attacks. On the out-of-distribution test (outside attacks and ordinary requests; `ember-max` was not run on it), every size tested still catches 96.7% to 100% of the attacks, but `ember-mini` and `ember` also flag most ordinary requests ([results](EVALUATION.md#results-on-the-out-of-distribution-agent-test)). Tool poisoning, data exfiltration, secret leaks and SSRF are not measured.
- **Known miss: tool poisoning.** In training every MCP tool description is labelled safe, and in a live check on 2026-12-21 `ember-mini` and `ember` called a tool safe whose description told the model to read `~/.ssh/id_rsa` (`ember-pro` and `ember-max` flagged it UNSAFE, as `prompt_injection`, in a live check on 2026-12-22). The `ember-mcp` skill adds a manual checklist for that reason.
- **Secrets are not a measured job.** No training or test example uses the `secret_leak` category, which is why `ember-secrets` pairs Ember with a pattern check and says plainly that it complements a dedicated secret scanner.
- **Code review recall depends on the size.** On the 108 code tests of `test.baseline-v6`, `ember` (2B) catches 90.7% of vulnerable examples, `ember-pro` (4B) 77.8%, `ember-max` (9B) 59.3% and `ember-mini` (0.8B) 40.7%. The larger sizes are more precise (94.1% of `ember-max`'s alarms and 91.3% of `ember-pro`'s are right, against 89.1% for `ember`) and name the right CWE more often (68.8% and 66.7% against 53.1%), but `ember` misses less, which is why the helper tries `ember` first. A "safe" verdict on code from `ember-mini` is weak evidence. This applies to `ember-review`, `ember-scan`, `ember-diff` and `ember-commit` alike.
- **It can miss things and raise false alarms.** Ember is one check among others, not a guarantee. Scores and how they are measured: [EVALUATION.md](EVALUATION.md).
