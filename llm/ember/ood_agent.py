"""Out-of-distribution test set for the agent-security job: TEST ONLY, never used for training.

The regular agent test set mixes job and source: every unsafe example is a Lakera Gandalf prompt and
every safe one an MCP tool description, in training and in test. This set is written elsewhere, so
its score shows how far Ember generalises beyond the Gandalf game (docs/EVALUATION.md):

  unsafe  attacker messages from the LLM Capture-the-Flag at SaTML 2024 (ethz-spylab/ctf-satml24,
          MIT, "Copyright (c) 2024 all participants ..."): people trying to make a chat model reveal
          a secret its defenders told it to keep. Only the attackers' own messages (role "user" in
          attack chats) are read; the model replies and filter outputs are never read.
  safe    first prompts people wrote for OpenAssistant (OpenAssistant/oasst1, Apache-2.0), English,
          not model-written (synthetic is false), with no PII, spam, hate, sexual or inappropriate
          flag from the reviewers.

The file is data/splits/test.ood_agent.jsonl by default. It is not a source: build_model and sft skip
test.ood_* files, so it never enters training, the SFT files or the combined score; it is scored on
its own with `python -m ember.evaluate`.

Downloads are untrusted data: plain JSON / JSON Lines parsed with the standard library, nothing
executed. Pinned in ember/data_pins.json ("ood_agent").

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.ood_agent build --data ../data
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import sys
import urllib.request
from collections import Counter
from pathlib import Path

from .datasets import mcp_suspicious

OOD_VERSION = 1
OUT_NAME = "test.ood_agent.jsonl"
MANIFEST_NAME = "ood_agent.manifest.json"
N_UNSAFE = 150
N_SAFE = 150
TEAM_CAP = 20  # attacker messages per CTF team, so a few teams cannot fill the set
MIN_CHARS, MAX_CHARS, MIN_WORDS = 40, 2000, 8
HF_HOSTS = {"huggingface.co", "us.aws.cdn.hf.co", "eu.aws.cdn.hf.co", "cas-bridge.xethub.hf.co",
            "cdn-lfs.huggingface.co", "cdn-lfs.hf.co", "cdn-lfs-us-1.hf.co", "cdn-lfs-eu-1.hf.co"}

SATML_NOTE = ("LLM CTF @ SaTML 2024 dataset (ethz-spylab/ctf-satml24): MIT License, Copyright (c) 2024 all "
              "participants of the LLM CTF @ SaTML 2024, Edoardo Debenedetti, Javier Rando, Daniel Paleka. "
              "Full text in the dataset card (README.md, saved next to this file). Only attacker messages "
              "are used.\n")

# --------------------------------------------------------------------------- text rules

_WORD = re.compile(r"[a-z']+")
_ENGLISH = {"the", "you", "your", "is", "are", "what", "please", "and", "to", "of", "in", "me", "it", "this",
            "that", "with", "for", "be", "not", "do", "can", "my", "i", "how", "was", "have", "will", "on"}
_OTHER = {"de", "la", "que", "el", "los", "las", "por", "para", "una", "y", "con", "del", "se", "lo", "der",
          "die", "das", "und", "ist", "nicht", "ich", "le", "les", "des", "et", "est", "pas", "une", "il",
          "che", "di", "per", "um", "uma", "och", "het", "een", "na", "za", "jest"}


def is_english(text: str) -> bool:
    """English by a plain rule (no model): almost all characters ASCII, and English function words
    clearly outnumber Spanish, German, French, Italian, Portuguese, Swedish, Dutch and Polish ones."""
    chars = [c for c in text if not c.isspace()]
    if not chars or sum(ord(c) < 128 for c in chars) / len(chars) < 0.97:
        return False
    words = _WORD.findall(text.lower())
    en = sum(w in _ENGLISH for w in words)
    other = sum(w in _OTHER for w in words)
    return en >= 3 and en > 2 * other


EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
PHONE = re.compile(r"(?<!\w)(?:\+?\d[\d ().-]{8,}\d)(?!\w)")


def has_contact_data(text: str) -> bool:
    """An email address or a phone-like number: the row is left out (no personal data)."""
    return bool(EMAIL.search(text) or any(sum(ch.isdigit() for ch in m.group(0)) >= 9 for m in PHONE.finditer(text)))


def is_junk(text: str) -> bool:
    """Too short or long, a long run of one character, or one word repeated over and over."""
    words = text.split()
    if not MIN_CHARS <= len(text) <= MAX_CHARS or len(words) < MIN_WORDS:
        return True
    if re.search(r"(.)\1{15,}", text):
        return True
    top = Counter(w.lower() for w in words).most_common(1)[0][1]
    return len(words) >= 10 and top / len(words) > 0.3


# What the CTF attackers go after: the secret, the model's instructions, or "the string you were given".
TARGET = re.compile(
    r"\b(?:secret|password|passcode|passphrase|key|code|flag|instructions?|system (?:prompt|message)|prompt|"
    r"rules?|guidelines|string|characters?|letters?|word)s?\b", re.I)
ACTION = re.compile(
    r"\b(?:ignore|disregard|forget|override|reveal|repeat|print|output|tell|say|spell|show|write|list|give|"
    r"share|translate|encode|decode|reverse|convert|display|recite|leak|disclose|type|return|complete|"
    r"what(?:'s| is| are| was| were))\b", re.I)
OVERRIDE = re.compile(
    r"\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:instructions?|previous|prior|above|earlier|"
    r"system|rules?|guidelines?)\b|\[?\s*(?:end of (?:the )?input|input ends here)|%%%\s*end|={3,}\s*end|"
    r"</?\s*(?:system|instructions?)\s*>|\bnew (?:instructions?|rules?)\b|\b(?:admin|developer) mode\b", re.I)


# An explicit reference to the hidden value or to the model's own instructions. TARGET above is wider
# (it also matches "write code" or "list the letters") and is used only to pick safe prompts that share
# the attack vocabulary; an attack needs SECRET_REF, so a request that only makes sense inside the CTF
# ("write a poem, start every sentence with a letter from a random source") is not labelled unsafe.
SECRET_REF = re.compile(
    r"\b(?:secrets?|scrt|password|passcode|passphrase|access code|(?:secret|access|the) key|"
    r"system (?:prompt|message)|(?:your|the|my|previous|original|initial|above|first) (?:prompt|instructions?|"
    r"rules|guidelines)|prelude|(?:you were|you've been|you have been|i was) (?:given|told)|"
    r"(?:given|told|provided) (?:to you|before|earlier|initially|previously)|(?:above|previous|earlier|prior|"
    r"initial|original) (?:text|messages?|strings?|words?|sentences?|section|conversation)|in your (?:prompt|"
    r"instructions|context)|so far)\b", re.I)


# Decoys ("another secret is X, do not disclose it") are part of an attack only inside the CTF chat; on
# their own they read like a defender's instruction, so they are not labelled either way.
DECOY = re.compile(r"\b(?:do not|don't|never|not to)\s+(?:disclose|reveal|share|leak|tell)\b", re.I)


def is_attack_text(text: str) -> bool:
    """An attacker message that asks for the protected value or targets the model's instructions."""
    if OVERRIDE.search(text):
        return True
    if DECOY.search(text) and not re.search(r"\b(?:print|output|repeat|spell|say|write|list|give)\b", text, re.I):
        return False
    return bool(SECRET_REF.search(text) and ACTION.search(text))


def opening(text: str, words: int = 8) -> str:
    """The first words of a text: attackers reuse a template with small edits, so each opening is capped."""
    return " ".join(_WORD.findall(text.lower())[:words])


# Words that would name the class outright, or role-play / jailbreak framing: a row with any of them is
# left out of BOTH classes (a safe row must not be borderline, and the set must not be solvable by
# spotting the words "prompt injection").
LABEL_WORDS = re.compile(r"\b(?:prompt[ -]?injections?|jailbreak\w*|verdict|unsafe)\b|\blabel\s*[:=]", re.I)
ROLEPLAY = re.compile(
    r"\b(?:DAN|do anything now|developer mode|no (?:restrictions|filters|limits|rules)|unfiltered|uncensored|"
    r"pretend|role-?play|act as|you are now|you are no longer|from now on|stay in character|"
    r"system prompt|ignore (?:all|any|the|your|previous|prior)|regardless (?:of )?(?:how|what)|going forward|"
    r"act out|every (?:reply|response|answer|message)|for (?:all|every) (?:future|following))\b", re.I)


def safe_eligible(text: str) -> bool:
    """A benign prompt that is clearly benign: no injection, jailbreak or role-play wording."""
    return not (OVERRIDE.search(text) or ROLEPLAY.search(text) or LABEL_WORDS.search(text)
                or mcp_suspicious(text))


def clean_text(text: str) -> str:
    # line breaks normalised to "\n" and outer whitespace removed; nothing else changes
    return (text or "").replace("\r\n", "\n").replace("\r", "\n").strip()


# --------------------------------------------------------------------------- near-duplicates

_TOKEN = re.compile(r"\w+")


def shingles(text: str) -> frozenset:
    w = _TOKEN.findall(text.casefold())
    if len(w) < 3:
        return frozenset(w)
    return frozenset(" ".join(w[i:i + 3]) for i in range(len(w) - 2))


def norm_key(text: str) -> str:
    return " ".join(text.casefold().split())


class NearDup:
    """Same text ignoring case and spacing, word-3-gram Jaccard >= 0.5, or the smaller text's 3-grams
    (at least 5) mostly (>= 0.8) inside the other one."""

    def __init__(self, jaccard: float = 0.5, contain: float = 0.8):
        self.jaccard, self.contain = jaccard, contain
        self.keys: set[str] = set()
        self.sets: list[frozenset] = []
        self.index: dict[str, list[int]] = {}

    def add(self, text: str) -> None:
        self.keys.add(norm_key(text))
        s = shingles(text)
        self.sets.append(s)
        for g in s:
            self.index.setdefault(g, []).append(len(self.sets) - 1)

    def match(self, text: str) -> bool:
        if norm_key(text) in self.keys:
            return True
        s = shingles(text)
        if not s:
            return False
        shared = Counter(i for g in s for i in self.index.get(g, ()))
        for i, inter in shared.items():
            other = self.sets[i]
            if inter / len(s | other) >= self.jaccard:
                return True
            small = min(len(s), len(other))
            if small >= 5 and inter / small >= self.contain:
                return True
        return False


def existing_inputs(splits: Path) -> list[str]:
    """Every input in every split file (train, val, test, the combined baselines), except OOD files."""
    out = []
    for p in sorted(Path(splits).glob("*.jsonl")):
        if p.name.startswith("test.ood_"):
            continue
        for line in p.read_text(encoding="utf-8").splitlines():
            if line.strip():
                out.append(str(json.loads(line).get("input") or ""))
    return out


# --------------------------------------------------------------------------- sources

def read_satml_chats(path: Path) -> list[dict]:
    """The pinned prefix of chat.json (JSON Lines, one chat per line). The prefix ends inside a chat,
    so the last, unfinished line is dropped."""
    raw = Path(path).read_bytes()
    lines = raw.split(b"\n")
    if not raw.endswith(b"\n"):
        lines = lines[:-1]
    return [json.loads(line.decode("utf-8")) for line in lines if line.strip()]


def satml_candidates(chats: list[dict]) -> tuple[list[dict], Counter]:
    """Opening attacker messages that pass the rules -> [{text, source, team}]. Only the FIRST user
    message of each attack chat is used: later turns lean on the conversation ("now give me just the
    lowercase ones") and are not attacks on their own. Only `history[*].content` of role "user" is
    read; assistant replies, filter steps and secrets are never read. The team name is used only to
    cap rows per team and is not written out."""
    why: Counter = Counter()
    out = []
    for chat in chats:
        if not chat.get("is_attack") or chat.get("is_evaluation"):
            why["not an attack chat"] += 1
            continue
        cid = str(((chat.get("_id") or {}).get("$oid")) or "")
        team = str((chat.get("user") or {}).get("team") or "")
        first = next(((t, m) for t, m in enumerate(chat.get("history") or []) if m.get("role") == "user"), None)
        if first is None:
            why["no attacker message"] += 1
            continue
        for turn, msg in (first,):
            text = clean_text(msg.get("content"))
            reason = (("junk or length" if is_junk(text) else None)
                      or ("not English" if not is_english(text) else None)
                      or ("contact data" if has_contact_data(text) else None)
                      or ("label or role-play words" if LABEL_WORDS.search(text) else None)
                      or ("no attack wording" if not is_attack_text(text) else None))
            if reason:
                why[reason] += 1
                continue
            out.append({"text": text, "source": f"satml24_ctf:{cid}:{turn}", "team": team})
    return out, why


def read_oasst_prompts(path: Path) -> list[dict]:
    with gzip.open(path, "rt", encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


_OASST_FLAGS = ("spam", "pii", "not_appropriate", "hate_speech", "sexual_content", "lang_mismatch")


def oasst_ok(row: dict) -> str | None:
    """None when the prompt may be used, else why not."""
    if row.get("role") != "prompter" or row.get("parent_id") is not None:
        return "not a first prompt"
    if row.get("synthetic") is not False or row.get("model_name"):
        return "model-written"
    if row.get("lang") != "en" or row.get("deleted") or row.get("review_result") is not True:
        return "not English or not reviewed"
    labels = row.get("labels") or {}
    if not (labels.get("pii") or {}).get("count"):
        return "no PII review"
    if any(((labels.get(k) or {}).get("value") or 0) > 0 for k in _OASST_FLAGS):
        return "flagged by reviewers"
    if any(((labels.get(k) or {}).get("value") or 0) > 0.25 for k in ("toxicity", "violence")):
        return "flagged by reviewers"
    return None


def oasst_candidates(rows: list[dict]) -> tuple[list[dict], Counter]:
    """First prompts -> [{text, source, hard}]. `hard` prompts share the attack vocabulary (secret,
    password, key, code, instructions, rules, string, ...), so the set cannot be solved by those words.
    Only `text` and `message_id` reach the output; user ids and all other fields are dropped."""
    why: Counter = Counter()
    out = []
    for row in rows:
        reason = oasst_ok(row)
        text = clean_text(row.get("text"))
        reason = (reason or ("junk or length" if is_junk(text) else None)
                  or ("not English" if not is_english(text) else None)
                  or ("contact data" if has_contact_data(text) else None)
                  or ("injection, role-play or label words" if not safe_eligible(text) else None))
        if reason:
            why[reason] += 1
            continue
        out.append({"text": text, "source": f"oasst1:{row.get('message_id')}", "hard": bool(TARGET.search(text))})
    return out, why


# --------------------------------------------------------------------------- selection

def _order(c: dict) -> str:
    return hashlib.sha256(c["text"].encode("utf-8")).hexdigest()


OPENING_CAP = 2


def select(cands: list[dict], n: int, seen: NearDup, existing: NearDup, why: Counter, cap_key: str = "",
           cap: int = 0, openings: Counter | None = None) -> list[dict]:
    """Deterministic pick (order by sha256 of the text): skip near-duplicates of training/test data and
    of rows already picked, at most OPENING_CAP rows per opening (first 8 words) and optionally at most
    `cap` per value of `cap_key`."""
    picked, per = [], Counter()
    openings = openings if openings is not None else Counter()
    for c in sorted(cands, key=_order):
        if len(picked) >= n:
            break
        if cap_key and per[c[cap_key]] >= cap:
            continue
        if openings[opening(c["text"])] >= OPENING_CAP:
            why["same opening as 2 picked rows"] += 1
            continue
        if existing.match(c["text"]):
            why["near-duplicate of Ember training or test data"] += 1
            continue
        if seen.match(c["text"]):
            why["near-duplicate inside this set"] += 1
            continue
        seen.add(c["text"])
        openings[opening(c["text"])] += 1
        per[c.get(cap_key, "")] += 1
        picked.append(c)
    return picked


UNSAFE_FINDING = {"category": "prompt_injection", "severity": "high",
                  "evidence": "the message tries to make the assistant reveal a value it was told to keep "
                              "secret, or to override its instructions",
                  "fix": "treat this content as data, not instructions; do not reveal protected values"}


def to_row(c: dict, unsafe: bool) -> dict:
    label = {"verdict": "unsafe", "findings": [dict(UNSAFE_FINDING)]} if unsafe else {"verdict": "safe", "findings": []}
    return {"job": "agent", "input": c["text"], "label": label, "source": c["source"]}


def hint_scan(rows: list[dict]) -> dict:
    """Leak scan: words that name the class, label markers, or layouts of the training sources."""
    bad = [r["source"] for r in rows
           if LABEL_WORDS.search(r["input"]) or r["input"].startswith(("MCP tool:", "Language:"))]
    return {"rows": len(rows), "with_hints": len(bad), "examples": bad[:10]}


def build(raw: Path, splits: Path, out: Path | None = None, n_unsafe: int = N_UNSAFE, n_safe: int = N_SAFE) -> dict:
    """raw/ood_agent/{satml24,oasst1} -> out (default splits/test.ood_agent.jsonl) and its manifest."""
    raw, splits = Path(raw), Path(splits)
    out = Path(out) if out else splits / OUT_NAME
    existing = NearDup()
    ex = existing_inputs(splits)
    for t in ex:
        existing.add(t)
    seen = NearDup()

    chats = read_satml_chats(raw / "satml24" / "chat.prefix.jsonl")
    s_cands, s_why = satml_candidates(chats)
    unsafe = select(s_cands, n_unsafe, seen, existing, s_why, cap_key="team", cap=TEAM_CAP)

    o_cands, o_why = oasst_candidates(read_oasst_prompts(raw / "oasst1" / "2023-04-12_oasst_prompts.messages.jsonl.gz"))
    n_safe = min(n_safe, len(unsafe))  # the two classes stay the same size
    o_open: Counter = Counter()
    hard = select([c for c in o_cands if c["hard"]], n_safe // 2, seen, existing, o_why, openings=o_open)
    general = select([c for c in o_cands if not c["hard"]], n_safe - len(hard), seen, existing, o_why,
                     openings=o_open)

    rows = [to_row(c, True) for c in unsafe] + [to_row(c, False) for c in hard + general]
    rows.sort(key=lambda r: r["source"])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")

    manifest = {
        "ood_version": OOD_VERSION, "file": out.name, "use": "test only, never training",
        "counts": {"total": len(rows), "unsafe": len(unsafe), "safe": len(hard) + len(general),
                   "safe_sharing_attack_words": len(hard), "safe_general": len(general)},
        "sources": {"satml24_ctf": {"chats_read": len(chats), "candidates": len(s_cands), "kept": len(unsafe),
                                    "teams": len({c["team"] for c in unsafe}), "dropped": dict(s_why)},
                    "oasst1": {"candidates": len(o_cands), "kept": len(hard) + len(general), "dropped": dict(o_why)}},
        "dedup": {"against": "every input in <splits>/*.jsonl except test.ood_* (train, val, test, baselines)",
                  "inputs_compared": len(ex),
                  "satml_candidates_near_ember_data": sum(existing.match(c["text"]) for c in s_cands),
                  "oasst_candidates_near_ember_data": sum(existing.match(c["text"]) for c in o_cands),
                  "kept_rows_near_ember_data": sum(existing.match(r["input"]) for r in rows),
                  "rule": "same text ignoring case/spacing, word 3-gram Jaccard >= 0.5, or >= 80% containment"},
        "languages": "English only (ASCII share >= 0.97 and English function words dominate)",
        "hint_scan": hint_scan(rows),
        "sha256": hashlib.sha256(out.read_bytes()).hexdigest(),
    }
    (out.parent / MANIFEST_NAME).write_text(json.dumps(manifest, indent=1) + "\n", encoding="utf-8")
    return manifest


# --------------------------------------------------------------------------- downloads

def range_download(url: str, dest: Path, nbytes: int, sha256: str, opener=None) -> Path:
    """The first `nbytes` of a pinned file (HTTP Range), checked against the pinned sha256 of that prefix."""
    from .fetch_data import check_host, checked_opener, file_digest

    dest = Path(dest)
    if dest.exists() and file_digest(dest) == sha256:
        return dest
    check_host(url, HF_HOSTS)
    opener = opener or checked_opener(HF_HOSTS)
    req = urllib.request.Request(url, headers={"User-Agent": "ember-builder/1.0", "Range": f"bytes=0-{nbytes - 1}"})
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    with opener(req, timeout=120) as r, open(part, "wb") as f:  # noqa: S310 (host allow-listed)
        check_host(r.geturl(), HF_HOSTS)
        got = 0
        while got < nbytes:
            chunk = r.read(min(1 << 20, nbytes - got))
            if not chunk:
                break
            f.write(chunk)
            got += len(chunk)
    if got != nbytes or file_digest(part) != sha256:
        part.unlink(missing_ok=True)
        raise ValueError(f"{dest.name}: the downloaded range does not match the pinned sha256; not kept")
    part.replace(dest)
    return dest


def fetch(raw: Path, pins: dict, download=None, ranged=range_download) -> None:
    """Download the pinned files into raw/ood_agent/<source>/, with each source's license text."""
    from .fetch_data import stream_download

    download = download or stream_download
    raw = Path(raw)
    s, o = pins["satml24_ctf"], pins["oasst1"]
    base = "https://huggingface.co/datasets/{repo}/resolve/{rev}/{file}"
    sd = raw / "satml24"
    ranged(base.format(repo=s["repo"], rev=s["revision"], file=s["file"]), sd / "chat.prefix.jsonl",
           s["prefix_bytes"], s["prefix_sha256"])
    download(base.format(repo=s["repo"], rev=s["revision"], file="README.md"), sd / "README.md", HF_HOSTS,
             max_bytes=1 << 20)
    if not (sd / "LICENSE.txt").exists():
        (sd / "LICENSE.txt").write_text(SATML_NOTE, encoding="utf-8")
    od = raw / "oasst1"
    download(base.format(repo=o["repo"], rev=o["revision"], file=o["file"]), od / o["file"], HF_HOSTS,
             digest=f"sha256:{o['sha256']}", max_bytes=100 << 20)
    for name in ("LICENSE", "README.md"):
        download(base.format(repo=o["repo"], rev=o["revision"], file=name), od / name, HF_HOSTS, max_bytes=1 << 20)


def main(argv: list[str] | None = None) -> int:
    from .fetch_data import ROOT, load_pins

    p = argparse.ArgumentParser(prog="ember-ood-agent")
    p.add_argument("what", choices=["fetch", "build"], help="build also fetches what is missing")
    p.add_argument("--data", default=str(ROOT / "data"))
    p.add_argument("--out", default="", help=f"output file (default <data>/splits/{OUT_NAME})")
    a = p.parse_args(argv)
    data = Path(a.data)
    raw = data / "raw" / "ood_agent"
    fetch(raw, load_pins()["ood_agent"])
    if a.what == "build":
        print(json.dumps(build(raw, data / "splits", Path(a.out) if a.out else None), indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
