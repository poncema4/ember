"""One layout for every Ember release: the report.md a build writes and the GitHub release notes.

Every size (Mini, Ember, Pro, Max) gets the same sections in the same order, so the releases read as
one product: what it is, how to run it, the scores next to the plain base model, how it was built,
notes, and the files in the release.

    python -m ember.release_notes --meta meta.json --scores scores.json [--out report.md]

writes the notes for an already published release from its metadata and scores files.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

DISPLAY_NAMES = {"mini": "Ember Mini (0.8B)", "ember": "Ember (2B)", "pro": "Ember Pro (4B)", "max": "Ember Max (9B)"}
JOBS = (("code", "Code review"), ("agent", "Agent security"), ("overall", "Both"))


def pct(v) -> str:
    return "-" if v is None else f"{v:.1%}".replace(".0%", "%")


def fmt_minutes(seconds: float) -> str:
    m = round((seconds or 0) / 60)
    return f"{m // 60} h {m % 60:02d} min" if m >= 60 else f"{m} min"


def fmt_loss(v) -> str:
    return "-" if v is None else f"{v:.3f}"


def score_table(scores: dict) -> str:
    rows = ["| Model | Job | Tests | Valid JSON | Right safe/unsafe call | Catches real problems (recall) | "
            "Right when it raises an alarm (precision) | Names the right weakness |",
            "|---|---|---|---|---|---|---|---|"]
    for model in (scores["base"], scores["ember"]):
        r = scores["results"][model]
        label = f"plain `{model}`" if model == scores["base"] else f"**`{model}`**"
        for job, job_label in JOBS:
            if job in r:
                m = r[job]
                rows.append(f"| {label} | {job_label} | {m['n']} | {pct(m['format_ok'])} | {pct(m['accuracy'])} | "
                            f"{pct(m['recall'])} | {pct(m['precision'])} | {pct(m['category_hit'])} |")
    return "\n".join(rows)


def verdict_text(scores: dict) -> str:
    base, ember = scores["base"], scores["ember"]
    b, e = scores["results"][base]["overall"]["accuracy"], scores["results"][ember]["overall"]["accuracy"]
    if e > b:
        return f"`{ember}` makes the right safe/unsafe call more often than plain `{base}` ({pct(e)} against {pct(b)})."
    return f"`{ember}` does NOT beat plain `{base}` on the safe/unsafe call ({pct(e)} against {pct(b)})."


def notes(meta: dict, scores: dict | None) -> str:
    """meta: size, name, base (Hugging Face id), quant, date, gguf_bytes, parts, hardware, mode,
    four_bit, pretrain {tokens, val_first, val_last, seconds} or None, finetune {examples, max_per_job,
    epochs, val_first, val_last, seconds}, extra_notes [str], files [(name, what)]."""
    size, name = meta["size"], meta["name"]
    display = DISPLAY_NAMES.get(size, name)
    gb = meta.get("gguf_bytes", 0) / 1e9
    lines = [f"# {display}, {meta['date']}", "",
             f"Ember's {display.split('(')[-1].rstrip(')')} size: it checks what reaches an AI agent (prompts, tool "
             "descriptions, tool output) for prompt injection, tool poisoning, data exfiltration, secret leaks and "
             "SSRF, and reviews code for vulnerabilities with their CWE id. It runs locally in Ollama.", "",
             "## Run it", "",
             f"- **In the Ember terminal:** run `scripts\\Ember-Terminal.cmd` (Windows) or `scripts/ember-terminal.sh`, "
             f"type `/model` and pick `{name}`. The terminal downloads this release and checks every file's SHA-256.",
             f"- **By hand:** from the repository's `llm` folder, `py -3 -m ember.fetch_release --size {size}` on Windows "
             f"(Python from https://www.python.org/downloads/) or `python3 -m ember.fetch_release --size {size}` on "
             f"macOS and Linux, then `ollama run {name} --think=false`.", ""]
    if scores:
        lines += [f"## Scores on {scores['examples']} held-out tests", "",
                  "Ember and its plain base model answer the same test examples, none of which was used in training.",
                  "", score_table(scores), "", verdict_text(scores), ""]
    else:
        lines += ["## Scores", "", "Not scored when it was built (Ollama was not available).", ""]
    pre, ft = meta.get("pretrain"), meta["finetune"]
    lines += ["## How it was built", "", f"- **Base model:** `{meta['base']}` (Apache-2.0)."]
    if pre:
        lines.append(f"- **Continued pre-training:** {pre['tokens']:,} tokens of security text (NVD, GitHub "
                     f"advisories, MITRE CWE, CAPEC and ATT&CK), validation loss {fmt_loss(pre.get('val_first'))} "
                     f"to {fmt_loss(pre.get('val_last'))}, {fmt_minutes(pre.get('seconds'))}.")
    else:
        lines.append("- **Continued pre-training:** none (fine-tune only).")
    if ft.get("val_last") is None:
        loss = ""
    elif ft.get("val_first") is None:
        loss = f", final validation loss {fmt_loss(ft['val_last'])}"
    else:
        loss = f", validation loss {fmt_loss(ft['val_first'])} to {fmt_loss(ft['val_last'])}"
    epochs = f"{ft['epochs']} epoch" + ("" if ft["epochs"] == 1 else "s")
    per_job = f" (at most {ft['max_per_job']} per job)" if ft.get("max_per_job") else ""
    lines.append(f"- **Fine-tune (LoRA):** {ft['examples']:,} labelled examples balanced across both jobs and both "
                 f"answers{per_job}, {epochs}{loss}, {fmt_minutes(ft.get('seconds'))}.")
    lines.append(f"- **Hardware:** {meta['hardware']}; {meta.get('mode', 'quick')} build"
                 + (", base held in 4-bit (QLoRA)" if meta.get("four_bit") else "") + ".")
    parts = meta.get("parts", 1)
    lines.append(f"- **Package:** GGUF {meta['quant']}, {gb:.1f} GB"
                 + (f", uploaded in {parts} parts that the download joins and checks" if parts > 1 else "") + ".")
    lines += ["- **Data:** only the licensed sources listed in `docs/DATA.md`; no AI-generated training examples.", ""]
    lines += ["## Notes", "",
              "- The agent-security attacks in the test set come from the same public game (Lakera Gandalf) as the "
              "training attacks, and every safe agent example is an MCP tool description, so that score is likely "
              "higher than on attacks written elsewhere.",
              "- The repository's `results/` folder holds every scoring run, including re-scores of each size on the "
              "same final test set."]
    lines += [f"- {n}" for n in meta.get("extra_notes", [])]
    lines += ["", "## Files", "", "| File | What it is |", "|---|---|"]
    lines += [f"| `{f}` | {what} |" for f, what in meta.get("files", default_files(meta))]
    return "\n".join(lines) + "\n"


def default_files(meta: dict) -> list[tuple[str, str]]:
    # The real file name when the build knows it: llama.cpp keeps the quant's case (Q4_K_M) for some sizes.
    gguf = meta.get("gguf") or f"{meta['name']}.{meta['quant'].lower()}.gguf"
    parts = meta.get("parts", 1)
    files = ([(f"{gguf}.part{i:03d}", f"the model, part {i} of {parts} (each under 2 GB)") for i in range(1, parts + 1)]
             if parts > 1 else [(gguf, "the model")])
    files += [("manifest.json", "file names, sizes and SHA-256 of the model and its parts"),
              ("Modelfile", "how Ollama runs it (`ollama create " + meta["name"] + " -f Modelfile`)"),
              ("report.md", "these notes"),
              ("scores.json", "the full scores of Ember and the plain base model")]
    if meta.get("pretrain"):
        files.append(("pretrain_log.jsonl", "continued pre-training log: loss per step, validation loss"))
    files.append(("finetune_log.jsonl", "fine-tuning log: loss per step, validation loss"))
    return files


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m ember.release_notes", description=__doc__.split("\n\n")[0])
    p.add_argument("--meta", required=True)
    p.add_argument("--scores", default="")
    p.add_argument("--out", default="")
    a = p.parse_args(argv)
    meta = json.loads(Path(a.meta).read_text(encoding="utf-8"))
    scores = json.loads(Path(a.scores).read_text(encoding="utf-8")) if a.scores else None
    text = notes(meta, scores)
    if a.out:
        Path(a.out).write_text(text, encoding="utf-8")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
