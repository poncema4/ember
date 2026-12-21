# Ember agent skills

Five skills that let a coding agent (Claude Code, OpenAI Codex, Cursor and others) use the Ember model on the same computer:

| Folder | Use it to |
|---|---|
| [`ember-input`](ember-input/SKILL.md) | check untrusted text (web pages, documents, tool and MCP output, emails, issue text) before acting on it |
| [`ember-review`](ember-review/SKILL.md) | review one code file for security weaknesses, named by CWE id |
| [`ember-scan`](ember-scan/SKILL.md) | review the code files of a folder (up to 25) and get a summary table |
| [`ember-mcp`](ember-mcp/SKILL.md) | vet an MCP server's tools and launch line before installing or trusting it |
| [`ember-setup`](ember-setup/SKILL.md) | check Ollama and the installed Ember sizes, recommend and install a size (only after a yes) |

Each folder is complete on its own: copy the whole folder (`SKILL.md` and `ember-check.mjs`) into your agent's skills folder, for example `~/.claude/skills/` for Claude Code. Install steps for every agent, how the helper works and the limits: [docs/SKILLS.md](../docs/SKILLS.md).

The five copies of `ember-check.mjs` are identical; edit them together (`agent/tests/emberSkills.test.mjs` checks it).
