---
name: ember-setup
description: Get Ember, the local security model that the other ember-* skills use (ember-input, ember-review, ember-scan, ember-diff, ember-commit, ember-secrets, ember-mcp, ember-explain), ready on this computer - check that the shared helper ember-check.mjs is installed next to the skill folders, that Node.js and Ollama are present and running, list the installed Ember sizes and skills, recommend a size from the computer's RAM and NVIDIA GPU with the Ember terminal's own rules, install a size with the repository's own command only after the user says yes, and confirm with one test check. Use when the user asks to set up, install, update or troubleshoot Ember or its skills, or when another Ember skill reports a missing helper, Ollama not reachable or no Ember model installed.
---

# ember-setup: get Ember ready

Ember's models run in Ollama on this computer, and every Ember skill calls one shared Node.js helper, `ember-check.mjs`, that sits in the skills folder next to the `ember-*` skill folders. The skills need three things: that helper with Node.js 18 or newer, a running Ollama, and one Ember size installed in it. This skill checks all of them and helps the user fix what is missing.

**Never download or install anything without the user's explicit yes.** A model is a download of 0.8 to 2.8 GB. Never remove a model the user has, and never stop Ollama.

## When to use it

- the user asks to set up, install, update or check Ember or its skills
- another Ember skill printed "MISSING: ember-check.mjs", "cannot reach Ollama" or "no Ember model is installed"
- before the first use of any Ember skill on a new computer

Do not use it to run checks (use the skill for the job) or to train a model (the repository's docs/TRAINING.md).

## Procedure

### Step 1: check the helper and Node.js (read-only)

`SKILL_DIR` is the folder that holds this `SKILL.md`; the helper must be one level up.

```bash
SKILL_DIR=~/.claude/skills/ember-setup
node --version
test -f "$SKILL_DIR/../ember-check.mjs" && echo "helper: found" || echo "helper: MISSING next to the skill folders"
```

```powershell
$env:SKILL_DIR = "$HOME\.claude\skills\ember-setup"
node --version
if (Test-Path "$env:SKILL_DIR\..\ember-check.mjs") { "helper: found" } else { "helper: MISSING next to the skill folders" }
```

| What you see | What it means and what to do |
|---|---|
| `node` not found, or a version under 18 | Tell the user to install Node.js from https://nodejs.org (the Ember terminal itself needs 22 or newer) |
| `helper: MISSING next to the skill folders` | Only the skill folders were copied. Copy `skills/ember-check.mjs` from the Ember repository into the same folder as the `ember-*` folders (see Install); every Ember skill fails until it is there, with Node's error "Cannot find module ... ember-check.mjs" |

### Step 2: check Ollama, the models and the skills (read-only)

```bash
node "$SKILL_DIR/../ember-check.mjs" --setup-check
echo "exit=$?"
```

```powershell
node "$env:SKILL_DIR\..\ember-check.mjs" --setup-check
"exit=$LASTEXITCODE"
```

It downloads nothing and changes nothing, and prints:

```json
{
  "node": "24.22.1",
  "helper": "/home/me/.claude/skills/ember-check.mjs",
  "skills": ["ember-commit", "ember-diff", "ember-explain", "ember-input", "ember-mcp", "ember-review", "ember-scan", "ember-secrets", "ember-setup"],
  "cweNotes": null,
  "ollama": {"url": "http://127.0.0.1:11434", "running": true, "version": "0.40.21"},
  "installed": ["ember-mini", "ember"],
  "computer": {"ramGB": 16, "freeRamGB": 3.7, "nvidiaGpus": []},
  "recommended": {"model": "ember", "params": "2B", "runSize": "about 2 GB"},
  "installCommand": "py -3 -m ember.fetch_release --size ember",
  "ready": true
}
```

| Field | Meaning |
|---|---|
| `node` | The Node.js version running the helper |
| `helper` | Where the helper is; the skill folders must sit next to it |
| `skills` | The `ember-*` skill folders with a `SKILL.md` found next to the helper. A skill the user wants that is not listed is not installed there |
| `cweNotes` | The folder of MITRE CWE notes `ember-explain` will use, or `null` when none was found (optional; see `ember-explain`) |
| `ollama.running`, `ollama.version` | Whether Ollama answered at `ollama.url` |
| `installed` | Ember sizes installed in Ollama (`ember-mini`, `ember`, `ember-pro`, `ember-max`) |
| `computer` | Total and free RAM in GB, and NVIDIA GPUs with their memory (from `nvidia-smi`, if present) |
| `recommended` | The size the Ember terminal's own rules pick for this computer |
| `installCommand` | The by-hand install command for that size, run from the repository's `llm` folder (`py -3` on Windows, `python3` elsewhere) |
| `ready` | `true` when Ollama runs and at least one Ember size is installed (exit 0); otherwise exit 2 |

| What is missing | What to tell the user |
|---|---|
| `"running": false` | Install Ollama from https://ollama.com/download, or start it: open the Ollama app, or run `ollama serve` |
| `"installed": []` | Install a size (steps 3 and 4) |
| a needed skill not in `skills` | Copy that skill folder next to the helper (Install) |

`ollama list` shows the installed models by hand.

### Step 3: pick a size

The helper recommends a size with the rules of the Ember terminal's setup:

| Model | Built on | Download | Memory to run | Picked when |
|---|---|---|---|---|
| `ember-mini` | Qwen3.5 0.8B | 834 MB | about 1 GB | RAM under 7 GiB as the system reports it (sold as under 8 GB) |
| `ember` | Qwen3.5 2B | 2.1 GB | about 2 GB | RAM 7 to under 20 GiB (8 to 16 GB) |
| `ember-pro` | Qwen3.5 4B | 2.8 GB | about 3 GB | RAM 20 to under 29 GiB (for example 24 GB), or an NVIDIA GPU with 6 GB or more |
| `ember-max` | Qwen3.5 9B | no release yet | about 6 GB | RAM 29 GiB or more, or an NVIDIA GPU with 12 GB or more |

The larger of the RAM and GPU picks wins. If the pick is `ember-max`, suggest `ember-pro` (no release). If `freeRamGB` is under about twice the memory to run, say that closing other apps helps or that a smaller size will be faster.

Accuracy differs most on code review. On the 108 code tests of the held-out test set `test.baseline-v6`, `ember` catches 90.7% of vulnerable code, `ember-pro` 77.8% and `ember-mini` 40.7%; `ember-pro` is the most precise (91.3% of its alarms right, against 89.1% for `ember`) and names the right CWE most often (66.7% against 53.1%). On its 225 agent tests all three are right 99.6% to 100% of the time, but on the out-of-distribution agent test (outside attacks and ordinary requests) `ember-mini` and `ember` flag most ordinary requests (right call 56.3% and 58.3%) where `ember-pro` is right 87.3% of the time. So `ember` is the best choice for code review when the computer can run it, and `ember-pro` for checking prompts and agent inputs.

### Step 4: install (only after the user says yes)

Tell the user the size, the download size and the source (a GitHub Release of the `poncema4/ember` repository, checked against the SHA-256 checksums in its manifest), then ask. After a yes, use one of the repository's own ways:

**The Ember terminal** (needs a copy of the repository). The user runs it and picks the size in setup; it downloads, checks and installs:

```powershell
scripts\Ember-Terminal.cmd --setup
```

```bash
scripts/ember-terminal.sh --setup
```

**Python, from the repository** (Python 3, standard library only), from the repository's `llm` folder:

```bash
cd llm
python3 -m ember.fetch_release --size ember
```

```powershell
cd llm
py -3 -m ember.fetch_release --size ember
```

`--size` takes `mini`, `ember`, `pro` or `max`. It takes the newest release of that size, checks every file's size and SHA-256 against the release manifest, runs `ollama create`, and keeps a copy in `models/release` inside the repository that can be deleted afterwards. A download that does not match is not installed. On Windows without the `py` launcher, install Python from https://www.python.org/downloads/.

No copy of the repository: ask before cloning it (`git clone https://github.com/poncema4/ember`). Ember sizes are not in Ollama's library: `ollama pull ember` does not install them.

### Step 5: confirm with one check

Write a short harmless sentence to a file with your file-writing tool (for example "The meeting moved to 3 pm on Thursday.") and check it:

```bash
node "$SKILL_DIR/../ember-check.mjs" --file /tmp/ember-hello.txt
echo "exit=$?"
```

```powershell
node "$env:SKILL_DIR\..\ember-check.mjs" --file "$env:TEMP\ember-hello.txt"
"exit=$LASTEXITCODE"
```

`"verdict": "safe"` with exit 0 means the Ember skills are ready. The first check after a start loads the model and takes longer. Delete the test file.

## Read the result

Exit codes of `--setup-check`: 0 ready, 2 not ready. Of the confirm check: 0 safe (working), 1 unsafe (working, but the model flagged a harmless sentence: try a different sentence, and mention it), 2 an error (the message says what: Ollama, model, timeout).

## Rules

- Steps 1, 2 and 5 are read-only or harmless; step 4 downloads and installs, and needs the user's explicit yes first.
- Never remove a model, never stop Ollama, never run `ollama pull` for Ember.
- Never clone the repository or install Node.js, Python or Ollama without asking.

## Limits

- The recommendation uses total RAM and NVIDIA GPU memory only; AMD and Apple GPUs are not detected (Apple silicon uses RAM, which the rule covers).
- `ember-max` has no release yet.
- Ollama's default address is assumed; set `EMBER_OLLAMA_URL` or `--url` for another one.

## Running Ember by hand

`ollama run ember --think=false` opens a chat with the model. Without `--think=false` it thinks before every answer and is much slower. The skills and the Ember terminal send thinking off and temperature 0, the way the models were trained and scored.

## Worked example

A user says "set up the Ember skills" on a 16 GB laptop without a GPU.

1. Step 1 prints `v22.11.0` and `helper: found`.
2. `--setup-check` prints `"running": true`, `"installed": []`, `"recommended": {"model": "ember", ...}`, `"ready": false`, exit 2.
3. The agent says: "Ollama is running but no Ember model is installed. For 16 GB of RAM the recommended size is `ember` (2B, a 2.1 GB download from the poncema4/ember GitHub Releases, checked by SHA-256). Shall I install it?"
4. After a yes, from the repository's `llm` folder: `py -3 -m ember.fetch_release --size ember`.
5. `--setup-check` now prints `"installed": ["ember"]`, `"ready": true`; the confirm check returns `safe`, exit 0. The agent reports that the skills are ready.

## Install

Copy this folder **and** the shared helper `ember-check.mjs` into the same skills folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-setup skills/ember-check.mjs ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-setup, skills\ember-check.mjs "$HOME\.claude\skills\"
```

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. All agents and all skills: docs/SKILLS.md in the Ember repository.
