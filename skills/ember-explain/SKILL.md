---
name: ember-explain
description: Explain a CWE weakness id (for example CWE-89, CWE-79, CWE-22, CWE-78, CWE-798) offline from MITRE's CWE list - its official name, other names, description, common consequences, every potential mitigation and related CWEs - from the local CWE reference notes the Ember terminal's /explain uses, with no model call and no network. Use when an Ember review, scan, diff or commit check (or any other tool) reports a CWE id and you or the user need to know what it means and how to fix it, when the user asks "what is CWE-...", and to back a fix with MITRE's own mitigation text. Needs the CWE notes downloaded once from the Ember data release (only after the user agrees). Not for reviewing code (use ember-review) or for ids that are not CWE ids.
---

# ember-explain: what a CWE id means, from MITRE's list

Ember's code reviews name each weakness by its CWE id (Common Weakness Enumeration, MITRE's catalogue of software weakness types). This skill looks an id up in a local copy of MITRE's CWE notes and returns the official name, other names, description, consequences, all potential mitigations and related ids. It is a plain file lookup: no model, no network, instant. It reads the same notes, by the same rule (the file `CWE-<n>.md`), as the Ember terminal's `/explain`.

## When to use it

- an Ember skill (`ember-review`, `ember-scan`, `ember-diff`, `ember-commit`) or another tool reported a CWE id, and you need to explain it or choose a fix
- the user asks "what is CWE-502?" or "how do I fix CWE-22?"
- you want MITRE's wording for a fix in a pull request comment or report

Do not use it for:

- reviewing code (it does not look at code; use `ember-review`)
- CVE ids (a CVE is one vulnerability in one product; a CWE is the weakness type), CAPEC or OWASP ids
- agent-security categories such as `prompt_injection` (they are not CWE ids; `ember-input` explains them)

## Prerequisites (once)

1. **Find the helper** (`SKILL_DIR` is the folder holding this `SKILL.md`; `ember-check.mjs` sits one level up, Node.js 18 or newer). No Ollama is needed.

   ```bash
   SKILL_DIR=~/.claude/skills/ember-explain
   test -f "$SKILL_DIR/../ember-check.mjs" && node --version || echo "MISSING: ember-check.mjs or node"
   ```

   ```powershell
   $env:SKILL_DIR = "$HOME\.claude\skills\ember-explain"
   if (Test-Path "$env:SKILL_DIR\..\ember-check.mjs") { node --version } else { "MISSING: ember-check.mjs" }
   ```

2. **Find the CWE notes.** They are Markdown files named `CWE-89.md` and so on, in a folder called `cwe`. The helper looks, in order, in:
   - the folder given with `--notes FOLDER` (either the `cwe` folder itself or the folder that holds it, such as `<Ember repository>/data/reference`)
   - `EMBER_REFERENCE_DIR/cwe`, when the `EMBER_REFERENCE_DIR` environment variable is set (the same variable the Ember terminal reads)
   - `../data/reference/cwe` next to the helper, which is where they are when the helper runs from a clone of the Ember repository

   `--setup-check` prints the folder it found as `"cweNotes"` (or `null`):

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --setup-check
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --setup-check
   ```

   (That command also asks Ollama about models, which this skill does not need; its exit code 2 for "no model" does not matter here.)

3. **No notes yet?** Ask the user before downloading. They come from the Ember data release on GitHub (a few MB, SHA-256 checked) and need Python 3 and a clone of the Ember repository. After a yes, from the repository's `llm` folder:

   ```bash
   cd llm
   python3 -m ember.data_release fetch --only reference-cwe
   ```

   ```powershell
   cd llm
   py -3 -m ember.data_release fetch --only reference-cwe
   ```

   This unpacks the notes into `data/reference/cwe` in the repository. Then point the helper at them for this session:

   ```bash
   export EMBER_REFERENCE_DIR=/path/to/ember/data/reference
   ```

   ```powershell
   $env:EMBER_REFERENCE_DIR = "C:\path\to\ember\data\reference"
   ```

   (or pass `--notes /path/to/ember/data/reference` on each call). The notes can also be built from MITRE's own download; see `llm/README.md`, "Reference notes", in the repository.

## Procedure

1. **Take the id** from the finding (`"category": "CWE-89"`). Any of `CWE-89`, `cwe-89`, `cwe 89`, `CWE_089` or `89` works; the helper accepts only CWE ids (1 to 4 digits), nothing else.

2. **Look it up:**

   ```bash
   node "$SKILL_DIR/../ember-check.mjs" --explain CWE-89
   echo "exit=$?"
   ```

   ```powershell
   node "$env:SKILL_DIR\..\ember-check.mjs" --explain CWE-89
   "exit=$LASTEXITCODE"
   ```

   With the notes elsewhere: `--explain CWE-89 --notes /path/to/ember/data/reference`.

3. **Explain it to the user** in plain words: the name (and other names), one or two sentences from the description, the consequence that matters for their code, and the mitigation that fits their code. Quote MITRE's text where you use it and keep the `source` attribution when you paste it into a document.

4. **For several ids**, run one lookup per id.

## Read the result

```json
{
  "id": "CWE-89",
  "name": "Improper Neutralization of Special Elements used in an SQL Command",
  "abstraction": "Base, Stable",
  "alsoKnownAs": "SQL Injection, SQLi",
  "description": "The product constructs all or part of an SQL command using externally-influenced input ...",
  "consequences": ["Confidentiality, Integrity, Availability: Execute Unauthorized Code or Commands.", "..."],
  "mitigations": ["Architecture and Design (Libraries or Frameworks): Use a vetted library or framework ...", "Architecture and Design (Parameterization): ... Process SQL queries using prepared statements, parameterized queries, or stored procedures.", "..."],
  "related": "ChildOf CWE-943, ChildOf CWE-74.",
  "source": "Source: MITRE CWE, cwe.mitre.org, used under the CWE Terms of Use (https://cwe.mitre.org/about/termsofuse.html). CWE version 5.1. ...",
  "notesDir": "/path/to/ember/data/reference/cwe"
}
```

| Field | Meaning |
|---|---|
| `id` | The normalised id |
| `name` | MITRE's official name |
| `abstraction` | MITRE's abstraction level and status, such as `Base, Stable` (Pillar, Class, Base or Variant: how general the weakness is) |
| `alsoKnownAs` | Other names, when MITRE lists them (for example `SQL Injection, SQLi`) |
| `description` | MITRE's description, as one paragraph |
| `consequences[]` | "Scope: impact" lines: what an attacker can achieve |
| `mitigations[]` | Every potential mitigation, each starting with the phase (and strategy in brackets); the first is the one the Ember terminal's `/explain` shows |
| `related` | Parent and related CWE ids (`ChildOf`, `CanPrecede`, and so on) |
| `source` | MITRE's attribution and the CWE version of the notes |
| `notesDir` | The folder the note was read from |

Fields MITRE has no data for are left out.

| Exit code | Meaning |
|---|---|
| 0 | Found; JSON on stdout |
| 2 | Not a CWE id, no notes found (the message lists where it looked and how to get them), or no note for that id (it may be a category, a view or deprecated, or the notes are older) |
| 1 | Only when the helper itself is missing: Node prints `Cannot find module ... ember-check.mjs` (see Prerequisites) |

## What to do with the result

- **Found:** explain it, and connect the mitigation to the actual code (for CWE-89 in Python: `cursor.execute("... WHERE id = ?", (user_id,))`).
- **No note for the id:** say so; it may be a category or view id, a deprecated id, or a model mistake (Ember can name a wrong or made-up CWE). Check the id at https://cwe.mitre.org/data/definitions/<number>.html only if the user agrees to a web lookup.
- **No notes found:** offer the download (Prerequisites, step 3); until then explain from your own knowledge and say it is not from the local MITRE notes.

## Rules

- Never download the notes without the user's yes.
- Pass only the CWE id on the command line (the helper refuses anything else).
- Keep MITRE's attribution (`source`) when you copy its text into a document or report.

## Limits

- The notes cover MITRE's weakness entries (about 950 in version 5.1); category and view ids have no note.
- They are a snapshot (the version is in `source`); newer CWE entries are missing until the notes are refreshed.
- The lookup explains the id; it does not confirm that the code has that weakness. Ember names the right CWE for 53.1% (`ember`), 66.7% (`ember-pro`), 68.8% (`ember-max`) and 22.7% (`ember-mini`) of the vulnerable code it catches on `test.baseline-v6`, so check that the explanation matches the code before you use it.

## Worked example

`ember-review` reported `{"category": "CWE-22", "severity": "high", ...}` for `download.py`, and the user asks what that means.

1. `node "$SKILL_DIR/../ember-check.mjs" --explain CWE-22; echo "exit=$?"`
2. Result (from the local notes, CWE version 5.1): exit 0, `name` "Improper Limitation of a Pathname to a Restricted Directory", `alsoKnownAs` "Path traversal, Directory traversal, Path transversal", and a list of mitigations.
3. The agent explains: "CWE-22 is path traversal: a file name from the user, such as `../../etc/passwd`, lets them read files outside the download folder. MITRE's mitigations include validating input against an allow-list and canonicalising the path before checking it. In `download.py` that means resolving `os.path.realpath(os.path.join(BASE, name))` and refusing it unless it starts with `BASE`."

## Install

Copy this folder **and** the shared helper `ember-check.mjs` into the same skills folder:

```bash
mkdir -p ~/.claude/skills
cp -r skills/ember-explain skills/ember-check.mjs ~/.claude/skills/
```

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force skills\ember-explain, skills\ember-check.mjs "$HOME\.claude\skills\"
```

Codex reads `~/.agents/skills/`, Cursor `~/.cursor/skills/`. All agents and all skills: docs/SKILLS.md in the Ember repository.
