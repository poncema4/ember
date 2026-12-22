# Ember agent skills

Ember's two jobs, checking what reaches an AI agent and reviewing code, are also packaged as **agent skills**: folders with a `SKILL.md` that coding agents such as Claude Code, OpenAI Codex and Cursor load and follow on their own. With the skills installed, an agent checks a fetched web page before it follows instructions in it, reviews the code it wrote before it runs it, and vets an MCP server before it is installed, all with the Ember model on the same computer.

## The skills

| Skill | What it does | The Ember terminal command it mirrors |
|---|---|---|
| [`ember-input`](../skills/ember-input/SKILL.md) | Checks untrusted text that reached the agent (web pages, documents, tool and MCP output, emails, issue text) for prompt injection, tool poisoning, data exfiltration, leaked secrets and SSRF bait, before the agent acts on it | `/check` |
| [`ember-review`](../skills/ember-review/SKILL.md) | Security review of one code file, each weakness named by its CWE id | `/review` |
| [`ember-scan`](../skills/ember-scan/SKILL.md) | Reviews up to 25 code files of a folder, one at a time, with the same skips and limits, and prints a summary table | `/scan` |
| [`ember-mcp`](../skills/ember-mcp/SKILL.md) | Checks every tool and server entry of an MCP config or tools list, with credentials redacted, plus a manual checklist for tool poisoning | `/check-config` |
| [`ember-setup`](../skills/ember-setup/SKILL.md) | Checks Node.js and Ollama, lists the installed Ember sizes, recommends a size from RAM and GPU, and installs one with the repository's own command only after the user says yes | setup (`--setup`) |

Each `SKILL.md` says when the agent should use it and when not, the exact commands for PowerShell and bash, how to read the answer, what to do on a safe, unsafe or failed check, and the measured scores and limits.

## How they work

Every skill folder holds the same small helper, `ember-check.mjs`. It needs Node.js 18 or newer and no packages. It sends the text to Ollama at `http://127.0.0.1:11434` with the same system prompt, instruction and answer format the Ember terminal uses, so the model sees exactly what it was trained and scored on, with thinking off and temperature 0. It prints the verdict as JSON (or a Markdown table for scans and MCP checks) and exits with 0 for safe, 1 for unsafe and 2 when the check could not be done.

```
node ember-check.mjs --file page.txt                   check untrusted text (ember-input)
node ember-check.mjs --job code --file app.py          review one file (ember-review)
node ember-check.mjs --scan ./my-project --table       review a folder (ember-scan)
node ember-check.mjs --mcp --file mcp.json --table     check an MCP config (ember-mcp)
node ember-check.mjs --setup-check                     check Ollama and the installed sizes (ember-setup)
```

Text is read from a file or from stdin, never from the command line, so untrusted text never passes through a shell. Without `--model`, the helper uses the model named in the `EMBER_MODEL` environment variable, and without that the first installed of `ember`, `ember-pro` and `ember-mini` (the best measured code reviewer first). `EMBER_OLLAMA_URL` changes the Ollama address, like `--url`. Ember models read about 4,096 tokens at a time, so text longer than 6,000 characters is checked in overlapping parts, and the verdict is unsafe when any part is unsafe. The limit for one input is 60,000 characters, as in the terminal. An MCP check (`--mcp`) checks the first 25 tools and servers of a file and reports the rest as skipped, as `/check-config` does.

| Setting | What it does | Default |
|---|---|---|
| `--model NAME` | The Ollama model to use | `EMBER_MODEL`, else the first installed of `ember`, `ember-pro`, `ember-mini` |
| `EMBER_MODEL` (environment) | The model to use when `--model` is not given | not set |
| `--url URL` or `EMBER_OLLAMA_URL` (environment) | The Ollama address | `http://127.0.0.1:11434` |
| `--timeout SECONDS` | The time limit per request | 180 |
| `--chunk-chars N` | The part size for long text (at least 1,000) | 6,000 |

The helper's prompts, scan rules, MCP parsing and size rules are copied from the terminal's code (`agent/src/securityPrompts.ts`, `reviewTargets.ts`, `mcpConfig.ts`, `redact.ts`, `device.ts`), and `agent/tests/emberSkills.test.mjs` fails when they drift apart or when the copies of the helper in the five folders differ.

## Install

You need Node.js 18 or newer, [Ollama](https://ollama.com/download) and one Ember size installed in it. If Ember is not set up yet, install the `ember-setup` skill first and ask the agent to set Ember up, or follow [SETUP.md](SETUP.md).

Copy the skill folders you want, each as a whole folder (`SKILL.md` and `ember-check.mjs` together), from this repository's `skills` folder into the folder your agent reads skills from:

| Agent | For every project | For one project |
|---|---|---|
| Claude Code | `~/.claude/skills/` | `.claude/skills/` in the project |
| OpenAI Codex | `~/.agents/skills/` | `.agents/skills/` in the repository |
| Cursor | `~/.cursor/skills/` | `.cursor/skills/` or `.agents/skills/` in the project |
| Other agents | Add each `SKILL.md` as a rule or instructions file, and keep `ember-check.mjs` where the agent can run it | |

For example, all five for Claude Code, from the Ember folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-* ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-* "$HOME\.claude\skills\"
```

For Codex, use `~/.agents/skills` (`$HOME\.agents\skills`) in the same commands; for Cursor, `~/.cursor/skills`. Each folder works on its own, so you can copy only the ones you want. Start a new agent session afterwards so the agent sees them. To update, copy the folders again; to remove a skill, delete its folder.

The folders for Codex and Cursor are the ones their documentation named on 2026-12-21 ([Codex skills](https://developers.openai.com/codex/skills), [Cursor skills](https://cursor.com/docs/skills)); if your version reads skills from somewhere else, follow its documentation.

## Limits

- **Local only.** The skills call Ollama on the same computer. Nothing is sent to a cloud provider.
- **Measured on prompt injection only.** On the held-out test set `test.baseline-v6` (225 agent tests), Ember calls agent inputs right 99.6% (`ember-mini`) to 100% (`ember`, `ember-pro`) of the time, but the attacks come from the same public game as the training attacks, so real attacks will be harder. Tool poisoning, data exfiltration, secret leaks and SSRF are not measured, and in training every MCP tool description is labelled safe, so Ember is weak at spotting a poisoned tool description: the `ember-mcp` skill adds a manual checklist for that reason.
- **Code review recall depends on the size.** On the 108 code tests of `test.baseline-v6`, `ember` (2B) catches 90.7% of vulnerable examples, `ember-pro` (4B) 77.8% and `ember-mini` (0.8B) 40.7%. `ember-pro` is the more precise of the two larger sizes (91.3% of its alarms are right, against 89.1% for `ember`) and names the right CWE more often (66.7% against 53.1%), but `ember` misses less, which is why the helper tries `ember` first. A "safe" verdict on code from `ember-mini` is weak evidence.
- **It can miss things and raise false alarms.** Ember is one check among others, not a guarantee. Scores and how they are measured: [EVALUATION.md](EVALUATION.md).
