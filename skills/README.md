# Ember agent skills

Agent skills that let a coding agent (Claude Code, OpenAI Codex, Cursor and others) use the Ember model on the same computer. Each skill is a folder with a `SKILL.md`; all of them call one shared helper, `ember-check.mjs`, which sits here next to the folders.

| Skill | Use it to |
|---|---|
| [`ember-input`](ember-input/SKILL.md) | check untrusted text (web pages, documents, tool and MCP output, emails, issue text) for prompt injection and other attacks before acting on it |
| [`ember-review`](ember-review/SKILL.md) | review one code file for security weaknesses, named by CWE id |
| [`ember-scan`](ember-scan/SKILL.md) | review the code files of a folder (up to 25) and get a summary table |
| [`ember-diff`](ember-diff/SKILL.md) | review only the code files a branch or pull request changed (up to 25) |
| [`ember-commit`](ember-commit/SKILL.md) | review the code files staged for a commit, with an opt-in pre-commit hook |
| [`ember-secrets`](ember-secrets/SKILL.md) | check a log, config or text for leaked keys and passwords before sharing it (complements a real secret scanner) |
| [`ember-mcp`](ember-mcp/SKILL.md) | vet an MCP server's tools and launch line before installing or trusting it |
| [`ember-explain`](ember-explain/SKILL.md) | explain a CWE id from MITRE's notes, offline, no model |
| [`ember-setup`](ember-setup/SKILL.md) | check the helper, Node.js, Ollama and the installed sizes; recommend and install a size (only after a yes) |

## Install

Copy the skill folders you want **and** `ember-check.mjs` into your agent's skills folder, so the helper sits next to the skill folders. All of them for Claude Code, from the Ember folder (`skills/ember-*` matches the folders and the helper):

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-* ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-* "$HOME\.claude\skills\"
```

Only some, for example: `cp -r skills/ember-review skills/ember-check.mjs ~/.claude/skills/`.

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. The full guide (every agent, how the helper works, settings, limits): [docs/SKILLS.md](../docs/SKILLS.md).

Tests for the helper: `node --test skills/tests/ember-check.test.mjs` (plain Node.js 18 or newer, no packages).
