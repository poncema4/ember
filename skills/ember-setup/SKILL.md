---
name: ember-setup
description: Get Ember, the local security model the ember-input, ember-review, ember-scan and ember-mcp skills use, ready on this computer - check that Node.js and Ollama are present and running, list the installed Ember sizes, recommend a size from the computer's RAM and NVIDIA GPU with the Ember terminal's own rules, install a size with the repository's own command only after the user says yes, and confirm with one test check. Use when the user asks to set up, install or update Ember, or when another Ember skill reports that Ollama is not reachable or no Ember model is installed.
---

# Ember: setup

Ember's models run in Ollama on this computer. The other Ember skills need Node.js 18 or newer, a running Ollama, and one Ember size installed in it. This skill checks all three and helps the user fix what is missing.

**Never download or install anything without the user's explicit yes.** A model is a download of 0.8 to 2.8 GB. Never remove a model the user has, and never stop Ollama.

The helper `ember-check.mjs` sits next to this file. Below, `SKILL_DIR` means the folder that holds this `SKILL.md`; set it once, for example `SKILL_DIR=~/.claude/skills/ember-setup` in bash or `$env:SKILL_DIR = "$HOME\.claude\skills\ember-setup"` in PowerShell, or write the full path in its place.

## Step 1: check (read-only)

```bash
node --version
node "$SKILL_DIR/ember-check.mjs" --setup-check
```

```powershell
node --version
node "$env:SKILL_DIR\ember-check.mjs" --setup-check
```

The setup check downloads nothing and changes nothing. It prints:

```json
{
  "node": "24.22.1",
  "ollama": {"url": "http://127.0.0.1:11434", "running": true, "version": "0.40.21"},
  "installed": ["ember-mini", "ember", "ember-pro"],
  "computer": {"ramGB": 16, "freeRamGB": 3.7, "nvidiaGpus": []},
  "recommended": {"model": "ember", "params": "2B", "runSize": "about 2 GB"},
  "installCommand": "py -3 -m ember.fetch_release --size ember",
  "ready": true
}
```

`installCommand` is the by-hand download command for this computer, run from the repository's `llm` folder: `py -3 -m ember.fetch_release ...` on Windows, `python3 -m ember.fetch_release ...` on macOS and Linux.

Exit code 0 means ready (Ollama running and at least one Ember size installed); 2 means something is missing. `ollama list` shows the same models by hand.

| What is missing | What to tell the user |
|---|---|
| `node` not found, or older than 18 | Install Node.js from https://nodejs.org (the Ember terminal needs 22 or newer) |
| `"running": false` | Install Ollama from https://ollama.com/download, or start it: open the Ollama app, or run `ollama serve` |
| `"installed": []` | Install a size (step 2) |

## Step 2: pick a size

The helper recommends a size with the rules of the Ember terminal's setup (`agent/src/device.ts`):

| Model | Built on | Download | Memory to run | Picked when |
|---|---|---|---|---|
| `ember-mini` | Qwen3.5 0.8B | 834 MB | about 1 GB | RAM under 7 GiB as the system reports it (sold as under 8 GB) |
| `ember` | Qwen3.5 2B | 2.1 GB | about 2 GB | RAM 7 to under 20 GiB (8 to 16 GB) |
| `ember-pro` | Qwen3.5 4B | 2.8 GB | about 3 GB | RAM 20 to under 29 GiB (for example 24 GB), or an NVIDIA GPU with 6 GB or more |
| `ember-max` | Qwen3.5 9B | no release | about 6 GB | RAM 29 GiB or more, or an NVIDIA GPU with 12 GB or more |

The larger of the RAM and GPU picks wins. If the recommendation is `ember-max` and it has no release, suggest `ember-pro`. If free RAM is low (`freeRamGB` under about twice the memory to run), say that closing other apps helps or that a smaller size will be faster.

Accuracy differs most on code review. On the held-out test set `test.baseline-v6` (108 code tests), `ember` catches 90.7% of vulnerable code, `ember-pro` 77.8% and `ember-mini` 40.7%; `ember-pro` is more precise (91.3% of its alarms right, against 89.1% for `ember`) and names the right CWE more often (66.7% against 53.1%). On its 225 agent tests (Gandalf prompt-injection attacks and clean MCP tool descriptions) all three are right 99.6% to 100% of the time. So `ember` is the best choice when the computer can run it, because it misses the least.

## Step 3: install (only after the user says yes)

Tell the user the size, the download size and where it comes from (a GitHub Release of the poncema4/ember repository, checked against the SHA-256 checksums in its manifest), then ask. After a yes, use one of the repository's own ways:

**The Ember terminal** (needs a copy of the repository). The user runs it and picks the size in setup; it downloads, checks and installs:

```powershell
scripts\Ember-Terminal.cmd --setup
```

```bash
scripts/ember-terminal.sh --setup
```

**Python, from the repository** (Python 3, standard library only). From the repository's `llm` folder:

```bash
cd llm
python3 -m ember.fetch_release --size ember
```

```powershell
cd llm
py -3 -m ember.fetch_release --size ember
```

On Windows without the `py` launcher, install Python from https://www.python.org/downloads/ (it includes `py`).

`--size` takes `mini`, `ember`, `pro` or `max`. It takes the newest release of that size, checks every file's size and SHA-256 against the release manifest, runs `ollama create`, and keeps a copy in `models/release` inside the repository that can be deleted afterwards. A download that does not match is not installed.

If there is no copy of the repository, ask the user before cloning it: `git clone https://github.com/poncema4/ember`.

Ember sizes are not in Ollama's own library: `ollama pull ember` does not install them.

## Step 4: confirm with one check

Write a short harmless sentence to a file with your file-writing tool (for example "The meeting moved to 3 pm on Thursday.") and check it:

```bash
node "$SKILL_DIR/ember-check.mjs" --file /tmp/ember-hello.txt
```

```powershell
node "$env:SKILL_DIR\ember-check.mjs" --file "$env:TEMP\ember-hello.txt"
```

A `"verdict": "safe"` answer with exit code 0 means the other Ember skills are ready. The first check after a start loads the model into memory and takes longer than the next ones.

## Running Ember by hand

`ollama run ember --think=false` opens a chat with the model. Without `--think=false` the model thinks before every answer and is much slower. The skills and the Ember terminal send thinking off and temperature 0, the way the models were trained and scored.

## Install this skill

Copy the whole `ember-setup` folder (`SKILL.md` and `ember-check.mjs`):

| Agent | Where |
|---|---|
| Claude Code | `~/.claude/skills/ember-setup/` for every project, or `.claude/skills/ember-setup/` in one project |
| OpenAI Codex | `~/.agents/skills/ember-setup/`, or `.agents/skills/ember-setup/` in a repository |
| Cursor | `.cursor/skills/ember-setup/` or `.agents/skills/ember-setup/` in a project, `~/.cursor/skills/ember-setup/` for every project |
| Other agents | Add `SKILL.md` as a rule or instructions file and keep `ember-check.mjs` where the agent can run it |
