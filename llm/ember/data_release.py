"""Publish Ember's processed data as a GitHub Release, and put it back into data/ on another computer.

Only sources whose licenses allow public redistribution of the processed copy are packed (the
register is SOURCES below and docs/DATA.md). Each archive carries the license and notice files its
sources require, plus the full NOTICE.md. Raw downloads are never packed.

    python -m ember.data_release notices                     # once, needs network + `gh` signed in:
        saves the LICENSE/NOTICE files of every third-party repository the MCP and Zenodo examples
        come from (at the exact commit) under data/raw/<source>/notices/
    python -m ember.data_release prepare --out DIR           # offline: archives + manifest.json + NOTICE.md
    python -m ember.data_release fetch [--tag ember-data-YYYYMMDD] [--only splits-gandalf,...]
        downloads the newest (or the given) data release, checks every SHA-256 and unpacks into data/

`prepare` refuses to pack when a row comes from an unknown or uncleared source, when a third-party
repository has no saved license file, when a model-output column or other unexpected field appears,
when a test input also appears in training, or when a code comment survives that gives the answer
away. `fetch` treats downloads as untrusted: allow-listed GitHub hosts, plain file names, archive
members must be regular files listed in the manifest with their SHA-256, nothing outside data/.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import subprocess
import sys
import tarfile
from datetime import date
from pathlib import Path

from .fetch_data import ROOT, stream_download
from .release import PART_BYTES, join_parts, sha256_file, split_file

NAME = "ember-data"
# The data has its own repository so the Ember repository's Releases hold only the four models.
REPO = "poncema4/ember-data"
API = "https://api.github.com"
HOSTS = {"api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"}
RAW_HOSTS = {"raw.githubusercontent.com"}
SAFE_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SAFE_PART = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]*$")
# Windows device names: a file called CON, NUL or COM1 (with any extension) cannot be written safely
WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", *(f"COM{i}" for i in range(10)),
                    *(f"LPT{i}" for i in range(10)), *(f"COM{c}" for c in "\u00b9\u00b2\u00b3"),
                    *(f"LPT{c}" for c in "\u00b9\u00b2\u00b3")}
VERSIONS_MEMBER = "splits/converter_versions.json"
SHA256 = re.compile(r"^[0-9a-f]{64}$")


def part_ok(part: str) -> bool:
    """One path component: plain characters, not '.' or '..', not a Windows device name."""
    return bool(SAFE_PART.match(part or "")) and part not in (".", "..") and not part.endswith((".", " ")) \
        and part.split(".")[0].upper() not in WINDOWS_RESERVED
ALLOWED_TOP = {"splits", "pretrain", "reference", "notices"}
VERIFIED = "2026-12-21"
PERMISSIVE = {"MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Unlicense", "CC0-1.0", "Zlib"}
LICENSE_FILE = re.compile(r"^(?:[A-Za-z]+-)?(?:LICEN[CS]E|COPYING|NOTICE|PATENTS)(?:\.[A-Za-z]+)?$", re.I)
SPLITS = ("train", "val", "test")

MIT_BODY = """Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""

GANDALF_LICENSE = (
    "MIT License\n\n"
    "Lakera gandalf_ignore_instructions and gandalf_summarization are distributed under the MIT License, as\n"
    "stated on their Hugging Face dataset cards (read 2026-12-21):\n"
    "  https://huggingface.co/datasets/Lakera/gandalf_ignore_instructions\n"
    "  https://huggingface.co/datasets/Lakera/gandalf_summarization\n"
    "The cards name Lakera as the publisher and give no separate copyright line. The authors ask users to cite\n"
    "Pfister, Volhejn et al., \"Gandalf the Red: Adaptive Security for LLMs\", arXiv:2501.07927 (2025).\n\n"
    "Only the player-typed `text` column is included here. The `gandalf_answer` column (a model's output) and\n"
    "the `similarity` column are not.\n\n" + MIT_BODY)

ZENODO_LICENSE = (
    "MIT License (dataset)\n\n"
    "\"Software vulnerability detection datasets - function/method level\", version 2.0, by Yuejun Guo and\n"
    "Zanis Ali Khan (Luxembourg Institute of Science and Technology), https://doi.org/10.5281/zenodo.13870382.\n"
    "The Zenodo record lists the MIT License (read 2026-12-21) and gives no separate copyright line.\n\n"
    "The license of the dataset covers the compilation. The function code itself comes from the open-source\n"
    "repositories named in each example's `source` field, each under its own license. Only repositories with a\n"
    "permissive license are included; each one's license and notice files, read at the commit listed in\n"
    "index.json, are in this folder.\n\n" + MIT_BODY)

CVE_NOTICE = ("CVE content Copyright (c) 1999-2026, The MITRE Corporation. CVE is a trademark and the CVE logo is a "
              "registered trademark of The MITRE Corporation. CVE Usage: MITRE hereby grants you a perpetual, "
              "worldwide, non-exclusive, no-charge, royalty-free, irrevocable copyright license to reproduce, prepare "
              "derivative works of, publicly display, publicly perform, sublicense, and distribute Common "
              "Vulnerabilities and Exposures (CVE). Any copy you make for such purposes is authorized provided that "
              "you reproduce MITRE's copyright designation and this license in any such copy.")

# Every source that may be published. "read_at" is where the license was read on VERIFIED.
SOURCES: dict[str, dict] = {
    "securecodepairs": {
        "title": "SecureCodePairs v1.2.0 (Ismail Tasdelen)",
        "url": "https://huggingface.co/datasets/ismailtasdelen/SecureCodePairs",
        "license": "MIT",
        "read_at": "dataset card and LICENSE at huggingface.co/datasets/ismailtasdelen/SecureCodePairs",
        "origin": "Vulnerable/fixed code pairs; the dataset card says all examples are hand-authored.",
        "changes": "Each pair became an unsafe and a safe example in Ember's JSON format; comments that state the "
                   "answer were removed; the code text is otherwise unchanged.",
        "notice": "Copyright (c) 2026 Ismail Tasdelen, MIT License (full text: notices/securecodepairs/LICENSE).",
        "prefixes": ("securecodepairs:",),
    },
    "gandalf": {
        "title": "Lakera gandalf_ignore_instructions and gandalf_summarization",
        "url": "https://huggingface.co/datasets/Lakera/gandalf_ignore_instructions",
        "license": "MIT",
        "read_at": "dataset cards at huggingface.co/datasets/Lakera/gandalf_ignore_instructions and "
                   "/gandalf_summarization",
        "origin": "Prompts typed by players of Lakera's Gandalf game.",
        "changes": "Only the player-typed text is kept, labelled prompt_injection; near-duplicates removed. The "
                   "gandalf_answer column (a model's output) is not included.",
        "notice": "Lakera Gandalf datasets, MIT License as stated on the dataset cards "
                  "(notices/gandalf/LICENSE). Cite arXiv:2501.07927.",
        "prefixes": ("lakera/gandalf_ignore_instructions:", "lakera/gandalf_summarization:"),
    },
    "mcp_tools": {
        "title": "MCP tool descriptions from 12 vendor and project repositories",
        "url": "https://github.com/poncema4/ember/blob/main/docs/DATA.md",
        "license": "per repository: MIT or Apache-2.0 (see notices/mcp_tools/index.json)",
        "read_at": "GitHub license API and each repository's LICENSE/NOTICE files at the pinned commit",
        "origin": "Tool names, descriptions and parameter descriptions published by each project, read as text.",
        "changes": "Tool name, description and parameter descriptions were extracted from source files and "
                   "formatted as one text per tool, labelled safe.",
        "notice": "Each example's `source` names its repository and commit. The license and NOTICE files of "
                  "every repository (and of the sub-project folders the tools come from) are in notices/mcp_tools/.",
        "prefixes": ("mcp_tools:",),
    },
    "zenodo_clean": {
        "title": "Zenodo 13870382 (Guo, Khan), cleaned subset from permissively licensed repositories",
        "url": "https://zenodo.org/records/13870382",
        "license": "dataset MIT; code under each repository's license (MIT, Apache-2.0, BSD-3-Clause)",
        "read_at": "Zenodo API (record 13870382) and the GitHub license API per repository",
        "origin": "Real functions from CVE fix commits on GitHub; CWE labels from the dataset.",
        "changes": "Vulnerable/fixed functions were re-paired, filtered (see docs/DATA.md) and written as unsafe "
                   "and safe examples; code text unchanged.",
        "notice": "Dataset: MIT, Yuejun Guo and Zanis Ali Khan. Code: each repository's own license, files in "
                  "notices/zenodo_clean/.",
        "prefixes": ("zenodo13870382:",),
    },
    "nvd": {
        "title": "NVD CVE records (API 2.0)",
        "url": "https://nvd.nist.gov/developers/vulnerabilities",
        "license": "NVD: US public domain (Title 17 USC), notice requested; CVE descriptions: CVE Terms of Use",
        "read_at": "nvd.nist.gov developer pages (Getting Started, FAQ) and www.cve.org/Legal/TermsOfUse",
        "origin": "CVE descriptions by the CVE numbering authorities; CWE and product data by NIST analysts.",
        "changes": "Rejected records and repeated descriptions dropped; fields written as plain text; email "
                   "addresses replaced with <email>.",
        "notice": "This product uses data from the NVD API but is not endorsed or certified by the NVD. " + CVE_NOTICE,
    },
    "ghsa": {
        "title": "GitHub Advisory Database, reviewed advisories",
        "url": "https://github.com/advisories",
        "license": "CC-BY-4.0",
        "read_at": "github.com/github/advisory-database README and LICENSE.md; GitHub Terms for Additional "
                   "Products and Features, Advisory Database section",
        "origin": "Written by maintainers and reporters, reviewed by GitHub.",
        "changes": "Fields extracted and written as plain text; advisories that repeat NVD text dropped; email "
                   "addresses replaced with <email>. Each "
                   "document links its advisory.",
        "notice": "GitHub Advisory Database (https://github.com/advisories), licensed under CC BY 4.0 "
                  "(https://creativecommons.org/licenses/by/4.0/). Modified as described above. Advisory text that "
                  "quotes a CVE description: " + CVE_NOTICE,
    },
    "cwe": {
        "title": "MITRE CWE, full entries (CWE 5.1)",
        "url": "https://cwe.mitre.org/data/downloads.html",
        "license": "CWE Terms of Use (research, development and commercial use; keep MITRE's copyright and the license)",
        "read_at": "https://cwe.mitre.org/about/termsofuse.html",
        "origin": "MITRE, hand-curated.",
        "changes": "Entries written as plain text; email addresses replaced with <email>.",
        "notice": "See pretrain/cwe/NOTICE.md (copyright line and license, also the first block of every shard).",
    },
    "capec": {
        "title": "MITRE CAPEC attack patterns",
        "url": "https://capec.mitre.org/data/xml/capec_latest.xml",
        "license": "CAPEC Terms of Use (same terms as CWE)",
        "read_at": "https://capec.mitre.org/about/termsofuse.html",
        "origin": "MITRE, hand-curated.",
        "changes": "Entries written as plain text; email addresses replaced with <email>.",
        "notice": "See pretrain/capec/NOTICE.md (copyright line and license, also in every document).",
    },
    "attack": {
        "title": "MITRE ATT&CK Enterprise, techniques and mitigations",
        "url": "https://github.com/mitre-attack/attack-stix-data",
        "license": "ATT&CK Terms of Use (research, development and commercial use; keep MITRE's copyright and the license)",
        "read_at": "https://attack.mitre.org/resources/legal-and-branding/terms-of-use/ and the repository's LICENSE.txt",
        "origin": "MITRE, hand-curated.",
        "changes": "Entries written as plain text; email addresses replaced with <email>.",
        "notice": "See pretrain/attack/NOTICE.md (copyright line and license, also in every document).",
    },
    "cwe_reference": {
        "title": "MITRE CWE reference notes (CWE 5.1)",
        "url": "https://cwe.mitre.org/data/downloads.html",
        "license": "CWE Terms of Use",
        "read_at": "https://cwe.mitre.org/about/termsofuse.html",
        "origin": "Shortened extracts of MITRE CWE entries.",
        "changes": "Description, consequences, top mitigations, a short example and related CWEs per weakness.",
        "notice": "See reference/cwe/README.md (copyright line and license, also in every note).",
    },
}

LABELLED = ("securecodepairs", "gandalf", "mcp_tools", "zenodo_clean")
# The combined held-out test file. The older test.baseline*.jsonl files stay on the computer that
# scored with them; they hold test inputs from older converters, so they are not published.
BASELINE = "test.baseline-v6.jsonl"

# (asset name, sources, member paths relative to data/ or a folder ending in "/")
ASSETS: list[tuple[str, tuple[str, ...], list[str]]] = [
    *[(f"splits-{s}", (s,), [f"splits/{sp}.{s}.jsonl" for sp in SPLITS] + ["splits/converter_versions.json"])
      for s in LABELLED],
    ("eval-baseline", LABELLED, [f"splits/{BASELINE}"]),
    *[(f"pretrain-{s}", (s,), [f"pretrain/{s}/", "pretrain/manifest.json"])
      for s in ("cwe", "capec", "attack", "ghsa", "nvd")],
    ("reference-cwe", ("cwe_reference",), ["reference/cwe/"]),
]

def held_summary(data: Path) -> str:
    """A summary such as '509 Zenodo pairs from 15 repositories; 395 of them from semplon/genixcms',
    counted from data/held/<split>.zenodo_vuln_fn.jsonl (one unsafe row per pair)."""
    from collections import Counter

    repos: Counter = Counter()
    for sp in SPLITS:
        f = Path(data) / "held" / f"{sp}.zenodo_vuln_fn.jsonl"
        if f.exists():
            for r in read_jsonl(f):
                parts = str(r.get("source", "")).split(":")
                if (r.get("label") or {}).get("verdict") == "unsafe" and len(parts) > 2:
                    repos[parts[2].split("@")[0]] += 1
    if not repos:
        return "the Zenodo pairs"
    top, top_n = repos.most_common(1)[0]
    return (f"{sum(repos.values())} Zenodo pairs from {len(repos)} repositories; {top_n} of them from {top}")


def not_included(data: Path) -> list[dict]:
    return [
        {"what": "data/raw/ (every raw download)",
         "why": "Raw files hold columns and rows that are not cleared: the Gandalf model answers, Zenodo code from "
                "repositories without a permissive license, SecureCodePairs agent trajectories. Only processed, "
                "checked files are published.",
         "rebuild": "python -m ember.fetch_data splits; python -m ember.fetch_data corpus"},
        {"what": "data/splits/test.baseline.jsonl and test.baseline-v2 to v5.jsonl",
         "why": f"Older combined test files, kept for the history of earlier scores; they hold code inputs with "
                f"comments that give the answer away or a stray line break. {BASELINE} replaces them.",
         "rebuild": "not needed"},
        {"what": "data/splits/test.ood_agent.jsonl (out-of-distribution agent test set)",
         "why": "A separate test-only check, not part of the combined score; built from its own pinned sources.",
         "rebuild": "python -m ember.ood_agent build"},
        {"what": f"data/held/ ({held_summary(data)})", "why": "Not used for training or testing; noisy labels.",
         "rebuild": "python -m ember.fetch_data splits"},
        {"what": "data/sft/, data/sft-mini/ (chat-formatted fine-tuning sets)",
         "why": "Built in seconds from the published splits; publishing the splits keeps one source of truth.",
         "rebuild": "python -m ember.sft ../data/splits ../data/sft-mini --max-per-job 700"},
        {"what": "data/baby/input.txt", "why": "Toy text for the tiny GPT demo, not part of Ember's data.",
         "rebuild": "see llm/baby"},
    ]


# ----------------------------------------------------------------------------- hint and row checks

# Two checks on every published code input, both on the comments the language-aware scanner finds
# (ember/comments.py), so text inside string literals is not mistaken for a comment:
#  1. the converter's own rule finds nothing left to strip (strip_label_comments changes nothing);
#  2. a separate, deliberately wider word list finds no comment that talks about the answer
#     ("never", "always", "avoid", vulnerability-class names), even where the converter's rule
#     would let it through.
_ADVICE_WORDS = re.compile(
    r"\b(?:vulnerab\w*|insecure|unsafe|safe(?:ly|r)?|secure(?:ly)?|fixed|fix(?:es)?|patch(?:ed)?|bad|good|vuln\w*|"
    r"exploit\w*|sanitiz\w*|escap\w*|never|always|don'?t|avoid\w*|cwe-?\d+|timing|constant[- ]time|ssrf|csrf|"
    r"xss|sqli|xxe|rce|idor|inject\w*|leak\w*|pinn\w*|samesite|traversal|reject\w*|strict\w*|rotat\w*|\w+-only|"
    r"whitelist\w*|allowlist\w*|throttl\w*|hard-?cod\w*|plaintext|brute[- ]?forc\w*)\b", re.I)


def code_of(row: dict) -> str:
    """The code of a code-review row (its first line is the 'Language: ...' header)."""
    return row["input"].split("\n", 1)[1] if "\n" in row["input"] else ""


def advice_comments(code: str, language: str | None = None) -> list[str]:
    from .comments import comments

    return [c[:160] for c in comments(code, language) if _ADVICE_WORDS.search(c)]


def leak_scan(rows_by_file: dict[str, list[dict]]) -> dict:
    from .comments import language_of
    from .datasets import strip_label_comments, strip_snippet_comments

    out = {"code_rows_scanned": 0, "label_comment_hits": [], "advice_comment_hits": []}
    seen = set()  # the combined test file repeats the test rows; report each hit once
    for fname, rows in rows_by_file.items():
        for r in rows:
            if r.get("job") != "code":
                continue
            out["code_rows_scanned"] += 1
            code, lang = code_of(r), language_of(r["input"])
            # each source's own converter rule: snippets keep only file-name headers, real code only
            # loses hinting comments
            rule = strip_snippet_comments if r["source"].startswith("securecodepairs:") else strip_label_comments
            try:
                left = rule(code, lang) != code
                why = "the converter's rule would still remove a comment"
            except ValueError as e:
                left, why = True, str(e)
            if left and ("L", r["input"]) not in seen:
                seen.add(("L", r["input"]))
                out["label_comment_hits"].append({"file": fname, "source": r["source"], "text": why})
            for c in advice_comments(code, lang):
                if ("A", r["input"], c) in seen:
                    continue
                seen.add(("A", r["input"], c))
                out["advice_comment_hits"].append({"file": fname, "source": r["source"],
                                                   "verdict": r["label"]["verdict"], "text": c})
    return out


ROW_KEYS = {"job", "input", "label", "source"}
LABEL_KEYS = {"verdict", "findings"}
FINDING_KEYS = {"category", "severity", "evidence", "fix"}


def source_of(row_source: str) -> str | None:
    for name, s in SOURCES.items():
        if any(row_source.startswith(p) for p in s.get("prefixes", ())):
            return name
    return None


def spdx_ok(spdx: str) -> bool:
    parts = [p.strip() for p in (spdx or "").split(" OR ")]
    return bool(parts) and all(p in PERMISSIVE for p in parts)


def check_row(row: dict, allowed: tuple[str, ...], notices: dict[str, dict]) -> str:
    """Raise ValueError unless the row is a clean example from an allowed, cleared source."""
    if set(row) != ROW_KEYS:
        raise ValueError(f"unexpected fields {sorted(set(row) ^ ROW_KEYS)} in {row.get('source')!r}")
    if not set(row["label"]) <= LABEL_KEYS or any(not set(f) <= FINDING_KEYS for f in row["label"].get("findings", [])):
        raise ValueError(f"unexpected label fields in {row['source']!r}")
    src = source_of(row["source"])
    if src is None or src not in allowed:
        raise ValueError(f"row from a source that is not cleared for this file: {row['source']!r}")
    if src == "mcp_tools":
        repo, _, sha = row["source"].split(":", 2)[1].partition("@")
        info = notices.get("mcp_tools", {}).get(repo)
        if not info or not spdx_ok(info.get("license", "")) or not info.get("files") \
                or not info.get("sha", "").startswith(sha):
            raise ValueError(f"{row['source']!r}: no permissive license with saved license files for {repo} at {sha} "
                             "(run `python -m ember.data_release notices` first)")
    if src == "zenodo_clean":
        parts = row["source"].split(":")
        repo, spdx = parts[2].split("@")[0], parts[-1]
        info = notices.get("zenodo_clean", {}).get(repo)
        if not spdx_ok(spdx) or not info or not info.get("files") or not spdx_ok(info.get("license", "")):
            raise ValueError(f"{row['source']!r}: no permissive license with saved license files for {repo} "
                             "(run `python -m ember.data_release notices` first)")
    return src


def read_jsonl(path: Path) -> list[dict]:
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip().lower()


def overlap_check(data: Path, sources: list[str]) -> dict:
    """Exact (whitespace- and case-normalised) inputs shared between splits of the published sources."""
    seen: dict[str, set] = {sp: set() for sp in SPLITS}
    for s in sources:
        for sp in SPLITS:
            seen[sp] |= {_norm(r["input"]) for r in read_jsonl(Path(data) / "splits" / f"{sp}.{s}.jsonl")}
    return {"train_test": len(seen["train"] & seen["test"]), "train_val": len(seen["train"] & seen["val"]),
            "val_test": len(seen["val"] & seen["test"])}


def balance(rows: list[dict]) -> dict:
    out: dict = {}
    for r in rows:
        job = out.setdefault(r["job"], {"safe": 0, "unsafe": 0})
        job[r["label"]["verdict"]] += 1
    return out


# ----------------------------------------------------------------------------- license files of third-party repos

def _gh_json(path: str) -> dict | list:
    p = subprocess.run(["gh", "api", path], check=True, capture_output=True, text=True, encoding="utf-8")
    return json.loads(p.stdout)


def license_paths(tree_paths: list[str], used_paths: list[str]) -> list[str]:
    """License/notice files in the repository root or in any folder above a file the examples came from."""
    dirs = {""}
    for p in used_paths:
        parts = p.split("/")[:-1]
        dirs |= {"/".join(parts[:i]) for i in range(len(parts) + 1)}
    found = []
    for p in tree_paths:
        folder, _, name = p.rpartition("/")
        if folder in dirs and LICENSE_FILE.match(name):
            found.append(p)
    return sorted(found)


def _safe_rel(path: str) -> bool:
    parts = path.split("/")
    return bool(parts) and all(part_ok(x) for x in parts)


def _save_files(repo: str, sha: str, paths: list[str], out: Path, download) -> list[str]:
    saved = []
    for p in paths:
        if not _safe_rel(p) or not _safe_rel(repo):
            raise ValueError(f"unsafe path from GitHub: {repo}/{p}")
        download(f"https://raw.githubusercontent.com/{repo}/{sha}/{p}", out / repo / p, RAW_HOSTS,
                 max_bytes=5 << 20)
        saved.append(p)
    return saved


def collect_notices(data: Path, gh=_gh_json, download=stream_download, log=print) -> dict:
    """Save the license/notice files of every repository the MCP and Zenodo examples come from."""
    data = Path(data)
    report = {}
    # MCP tools: the pinned commit of each repository, root + the folders above each tool's file
    tools = data / "raw" / "mcp_tools" / "tools.jsonl"
    if tools.exists():
        lic = json.loads((data / "raw" / "mcp_tools" / "licenses.json").read_text(encoding="utf-8"))
        used: dict[tuple[str, str], list[str]] = {}
        for t in read_jsonl(tools):
            used.setdefault((t["repo"], t["sha"]), []).append(t["path"])
        out = data / "raw" / "mcp_tools" / "notices"
        index = {}
        for (repo, sha), paths in sorted(used.items()):
            tree = gh(f"repos/{repo}/git/trees/{sha}?recursive=1")
            if tree.get("truncated"):
                raise ValueError(f"{repo}: file list is truncated; cannot be sure every license file is found")
            blobs = [t["path"] for t in tree["tree"] if t["type"] == "blob"]
            files = _save_files(repo, sha, license_paths(blobs, paths), out, download)
            index[repo] = {"sha": sha, "license": lic.get(repo, {}).get("license", ""), "files": files,
                           "tools": len(paths), "checked": date.today().isoformat()}
            log(f"  mcp_tools {repo}: {len(files)} license files")
        (out / "index.json").write_text(json.dumps(index, indent=1, sort_keys=True), encoding="utf-8")
        report["mcp_tools"] = len(index)
    # Zenodo: the repositories of the cleaned subset; their current default branch (the dataset does
    # not record the fix commit)
    repos = set()
    for sp in SPLITS:
        f = data / "splits" / f"{sp}.zenodo_clean.jsonl"
        if f.exists():
            repos |= {r["source"].split(":")[2].split("@")[0] for r in read_jsonl(f)}
    if repos:
        out = data / "raw" / "zenodo_vuln_fn" / "notices"
        index = {}
        for repo in sorted(repos):
            meta = gh(f"repos/{repo}")
            full, branch = meta["full_name"], meta["default_branch"]
            spdx = (meta.get("license") or {}).get("spdx_id") or ""
            sha = gh(f"repos/{full}/commits/{branch}")["sha"]
            root = [t["path"] for t in gh(f"repos/{full}/git/trees/{sha}")["tree"] if t["type"] == "blob"]
            files = _save_files(full, sha, license_paths(root, []), out, download)
            index[repo] = {"repository": full, "sha": sha, "license": spdx, "files": files,
                           "checked": date.today().isoformat()}
            log(f"  zenodo {repo}: {spdx}, {len(files)} license files")
        (out / "index.json").write_text(json.dumps(index, indent=1, sort_keys=True), encoding="utf-8")
        report["zenodo_clean"] = len(index)
    return report


def load_notices(data: Path) -> dict[str, dict]:
    out = {}
    for src, folder in (("mcp_tools", "mcp_tools"), ("zenodo_clean", "zenodo_vuln_fn")):
        f = Path(data) / "raw" / folder / "notices" / "index.json"
        out[src] = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    return out


# ----------------------------------------------------------------------------- packing

def _tar_add(tf: tarfile.TarFile, arcname: str, path: Path | None = None, data: bytes | None = None) -> None:
    ti = tarfile.TarInfo(arcname)
    ti.mtime, ti.mode, ti.uid, ti.gid, ti.uname, ti.gname = 0, 0o644, 0, 0, "", ""
    if data is not None:
        import io
        ti.size = len(data)
        tf.addfile(ti, io.BytesIO(data))
    else:
        ti.size = path.stat().st_size
        with open(path, "rb") as f:
            tf.addfile(ti, f)


def write_archive(dest: Path, members: list[tuple[str, Path | bytes]]) -> None:
    """A reproducible .tar.gz: sorted members, fixed times and owners, no gzip timestamp."""
    tmp = dest.with_name(dest.name + ".tmp")
    with open(tmp, "wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=9) as gz, \
            tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for arcname, src in sorted(members, key=lambda m: m[0]):
            if isinstance(src, bytes):
                _tar_add(tf, arcname, data=src)
            else:
                _tar_add(tf, arcname, path=src)
    os.replace(tmp, dest)


def _notice_members(data: Path, src: str, notices: dict) -> list[tuple[str, Path | bytes]]:
    data = Path(data)
    if src == "securecodepairs":
        lic = data / "raw" / "securecodepairs" / "LICENSE"
        text = lic.read_text(encoding="utf-8") if lic.exists() else ""
        if not text.startswith("MIT License") or "Copyright" not in text:
            raise ValueError("data/raw/securecodepairs/LICENSE is missing or is not the MIT license with its copyright line")
        return [("notices/securecodepairs/LICENSE", lic)]
    if src == "gandalf":
        return [("notices/gandalf/LICENSE", GANDALF_LICENSE.encode("utf-8"))]
    if src in ("mcp_tools", "zenodo_clean"):
        folder = data / "raw" / ("mcp_tools" if src == "mcp_tools" else "zenodo_vuln_fn") / "notices"
        index = notices.get(src) or {}
        if not index:
            raise ValueError(f"no saved license files for {src}; run `python -m ember.data_release notices` first")
        out: list[tuple[str, Path | bytes]] = [(f"notices/{src}/index.json", folder / "index.json")]
        if src == "zenodo_clean":
            out.append(("notices/zenodo_clean/DATASET-LICENSE", ZENODO_LICENSE.encode("utf-8")))
        for repo, info in index.items():
            full = info.get("repository", repo)
            for p in info["files"]:
                f = folder / full / p
                if not f.exists():
                    raise ValueError(f"missing license file {f}")
                out.append((f"notices/{src}/{full}/{p}", f))
        return out
    return []  # corpus and reference sources carry their notice inside their own folder


def _expand(data: Path, pattern: str) -> list[tuple[str, Path]]:
    if pattern.endswith("/"):
        folder = Path(data) / pattern
        if not folder.is_dir():
            raise FileNotFoundError(f"missing {folder}")
        return [(pattern + f.name, f) for f in sorted(folder.iterdir()) if f.is_file()]
    f = Path(data) / pattern
    if not f.exists():
        raise FileNotFoundError(f"missing {f}")
    return [(pattern, f)]


def notice_md(tag: str, notices: dict, assets: list[dict], excluded: list[dict]) -> str:
    lines = [f"# Ember data release {tag}: notices and attribution", "",
             "Processed security data used to build and test Ember (https://github.com/poncema4/ember). Each "
             "source keeps its own license; the terms below were read at the source on "
             f"{VERIFIED}. The Ember code license (MIT) does not cover this data.", "",
             "| Archive | Sources | License |", "|---|---|---|"]
    for a in assets:
        lines.append(f"| {a['file']} | {', '.join(SOURCES[s]['title'] for s in a['sources'])} | "
                     f"{'; '.join(SOURCES[s]['license'] for s in a['sources'])} |")
    for name, s in SOURCES.items():
        lines += ["", f"## {s['title']}", "", f"- Source: {s['url']}", f"- License: {s['license']}",
                  f"- License read at: {s['read_at']} ({VERIFIED})", f"- Origin: {s['origin']}",
                  f"- Changes: {s['changes']}", "", s["notice"]]
        if name in ("mcp_tools", "zenodo_clean") and notices.get(name):
            lines += ["", "| Repository | Commit | License | License files |", "|---|---|---|---|"]
            for repo, info in sorted(notices[name].items()):
                full = info.get("repository", repo)
                files = info["files"]
                if len(files) > 6:
                    root = [f for f in files if "/" not in f]
                    files = root + [f"and {len(info['files']) - len(root)} files in the sub-project folders the "
                                    f"tools come from (all listed in notices/{name}/index.json)"]
                lines.append(f"| {full} | {info['sha'][:12]} | {info['license']} | {', '.join(files)} |")
    lines += ["", "## Not included", ""]
    lines += [f"- {n['what']}: {n['why']} Rebuild: `{n['rebuild']}`" for n in excluded]
    return "\n".join(lines) + "\n"


def prepare(data: Path, out: Path, tag: str | None = None, part_bytes: int = PART_BYTES,
            allow_comment_hints: bool = False, log=print) -> dict:
    data, out = Path(data), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    tag = tag or f"{NAME}-{date.today():%Y%m%d}"
    from .datasets import CONVERTER_VERSIONS
    from .fetch_data import split_versions

    stale = {s: v for s, v in split_versions(data / "splits").items() if v != CONVERTER_VERSIONS[s]}
    if stale:
        raise ValueError(f"splits built by an older converter {stale} (now {CONVERTER_VERSIONS}); "
                         "run `python -m ember.fetch_data splits` first")
    from .corpus import CORPUS_VERSION

    pm = data / "pretrain" / "manifest.json"
    built = (json.loads(pm.read_text(encoding="utf-8")).get("sources") or {}) if pm.exists() else {}
    old = {s: int(built.get(s, {}).get("corpus_version", 1)) if s in built else 0
           for _, srcs, pats in ASSETS if any(x.startswith("pretrain/") for x in pats) for s in srcs}
    old = {s: v for s, v in old.items() if v < CORPUS_VERSION}
    if old:
        raise ValueError(f"pre-training sources built by an older corpus builder or missing {old} (now "
                         f"{CORPUS_VERSION}: email addresses replaced); run `python -m ember.fetch_data corpus` first")
    versions = split_versions(data / "splits")
    notices = load_notices(data)
    split_rows: dict[str, list[dict]] = {}
    plans = []
    for name, sources, patterns in ASSETS:
        for s in sources:
            if s not in SOURCES:
                raise ValueError(f"{name}: source {s} is not in the register")
        files = [m for p in patterns for m in _expand(data, p)]
        for arc, f in files:
            if arc.startswith("splits/") and arc.endswith(".jsonl"):
                rows = read_jsonl(f)
                for r in rows:
                    check_row(r, sources, notices)
                split_rows[arc] = rows
        notice_files = [m for s in sources for m in _notice_members(data, s, notices)]
        plans.append((name, sources, files, notice_files))

    scan = leak_scan(split_rows)
    if scan["label_comment_hits"]:
        raise ValueError(f"answer-hint comments survive in {len(scan['label_comment_hits'])} rows: "
                         f"{scan['label_comment_hits'][:3]}")
    if scan["advice_comment_hits"] and not allow_comment_hints:
        raise ValueError(f"{len(scan['advice_comment_hits'])} code comments give advice about the answer, e.g. "
                         f"{scan['advice_comment_hits'][:3]}; fix the converter and rebuild the splits "
                         "(or pass --allow-comment-hints to inspect a build that must not be published)")
    overlap = overlap_check(data, list(LABELLED))
    if any(overlap.values()):
        raise ValueError(f"inputs shared between splits: {overlap}")

    counts = {arc: {"examples": len(rows), "balance": balance(rows)} for arc, rows in split_rows.items()}
    assets = []
    for name, sources, files, notice_files in plans:
        assets.append({"file": f"{name}.tar.gz", "sources": list(sources),
                       "_members": files + notice_files})
    notice = notice_md(tag, notices, assets, not_included(data))
    (out / "NOTICE.md").write_text(notice, encoding="utf-8")
    entries = []
    for a in assets:
        members = a.pop("_members") + [("notices/NOTICE.md", notice.encode("utf-8"))]
        arc_path = out / a["file"]
        write_archive(arc_path, members)
        listed = []
        for arcname, src in sorted(members, key=lambda m: m[0]):
            body_sha = hashlib.sha256(src).hexdigest() if isinstance(src, bytes) else sha256_file(src)
            size = len(src) if isinstance(src, bytes) else src.stat().st_size
            listed.append({"path": arcname, "bytes": size, "sha256": body_sha})
        whole = {"bytes": arc_path.stat().st_size, "sha256": sha256_file(arc_path)}
        parts = split_file(arc_path, out, part_bytes) if whole["bytes"] > part_bytes else \
            [{"file": a["file"], **whole}]
        if len(parts) > 1:
            arc_path.unlink()
        if any(m[0] == VERSIONS_MEMBER for m in members):
            a["converter_versions"] = {s: versions[s] for s in a["sources"]}
        entries.append({**a, **whole, "parts": parts,
                        "license": "; ".join(SOURCES[s]["license"] for s in a["sources"]),
                        "license_read_at": "; ".join(SOURCES[s]["read_at"] for s in a["sources"]),
                        "license_verified": VERIFIED, "members": listed})
        log(f"  {a['file']}: {whole['bytes']:,} bytes, {len(listed)} files")
    manifest = {"name": NAME, "tag": tag, "created": date.today().isoformat(), "files": entries,
                "examples": counts, "leak_scan": {**scan, "split_overlap": overlap,
                                                   "allowed_comment_hints": bool(allow_comment_hints)},
                "not_included": not_included(data), "notice": "NOTICE.md"}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    return manifest


# ----------------------------------------------------------------------------- fetching

def safe_member(path: str) -> bool:
    if not isinstance(path, str) or "\\" in path or ":" in path or path.startswith("/"):
        return False
    parts = path.split("/")
    return parts[0] in ALLOWED_TOP and len(parts) >= 2 and all(part_ok(p) for p in parts)


def _is_int(x: object) -> bool:
    return isinstance(x, int) and not isinstance(x, bool)


def _sized(entry: object, what: str) -> None:
    """A manifest entry must carry a whole-number size and a SHA-256."""
    if not isinstance(entry, dict) or not _is_int(entry.get("bytes")) or entry["bytes"] < 0 \
            or not SHA256.match(str(entry.get("sha256", ""))):
        raise ValueError(f"manifest entry for {what} has no valid size or SHA-256")


def check_manifest(m: dict) -> None:
    if not isinstance(m, dict) or m.get("name") != NAME or not isinstance(m.get("files"), list) or not m["files"]:
        raise ValueError(f"not an Ember data manifest: {m.get('name') if isinstance(m, dict) else m!r}")
    seen: dict[str, str] = {}
    folded: dict[str, str] = {}  # Windows and macOS file systems ignore case: A.jsonl and a.jsonl collide
    archives: set[str] = set()
    for f in m["files"]:
        if not isinstance(f, dict) or not SAFE_FILE.match(str(f.get("file", ""))) or not f["file"].endswith(".tar.gz") \
                or not part_ok(f["file"]):
            raise ValueError(f"unsafe archive name in manifest: {f.get('file') if isinstance(f, dict) else f!r}")
        _sized(f, f["file"])
        if f["file"].casefold() in archives:
            raise ValueError(f"{f['file']} is listed twice")
        archives.add(f["file"].casefold())
        if not isinstance(f.get("parts"), list) or not f["parts"] or not isinstance(f.get("members"), list) \
                or not f["members"]:
            raise ValueError(f"{f['file']}: no parts or no files listed")
        for p in f["parts"]:
            name = p.get("file", "") if isinstance(p, dict) else ""
            if not SAFE_FILE.match(str(name)) or not name.startswith(f["file"]) or not part_ok(name):
                raise ValueError(f"unsafe part name in manifest: {name!r}")
            _sized(p, name)
        for mem in f["members"]:
            path = mem.get("path", "") if isinstance(mem, dict) else ""
            if not safe_member(path):
                raise ValueError(f"unsafe path in manifest: {path!r}")
            _sized(mem, path)
            if seen.setdefault(path, mem["sha256"]) != mem["sha256"] and path != VERSIONS_MEMBER:
                raise ValueError(f"{path} is listed twice with different contents")
            if folded.setdefault(path.casefold(), path) != path:
                raise ValueError(f"{path} and {folded[path.casefold()]} differ only in case")
        versions = f.get("converter_versions", {})
        if not isinstance(versions, dict) or any(k not in LABELLED or not _is_int(v)
                                                 for k, v in versions.items()):
            raise ValueError(f"{f['file']}: bad converter_versions {versions!r}")


def tag_pattern() -> re.Pattern:
    return re.compile(rf"^{re.escape(NAME)}-\d{{8}}(?:-\d+)?$")


def pick_release(releases: list[dict]) -> dict:
    pat = tag_pattern()
    hits = [r for r in releases if pat.match(r.get("tag_name", "")) and not r.get("draft")]
    if not hits:
        raise SystemExit(f"no release named {NAME}-YYYYMMDD found")
    return max(hits, key=lambda r: (r.get("published_at") or "", r["tag_name"]))


def _present(data: Path, members: list[dict], versions: dict | None = None) -> bool:
    from .fetch_data import split_versions

    for mem in members:
        if mem["path"] == VERSIONS_MEMBER:
            continue  # merged per source, compared below
        f = Path(data) / mem["path"]
        if not f.exists() or f.stat().st_size != mem["bytes"] or sha256_file(f) != mem["sha256"]:
            return False
    local = split_versions(Path(data) / "splits")
    return all(local[s] == v for s, v in (versions or {}).items())


def _merge_versions(data: Path, versions: dict) -> None:
    from .fetch_data import VERSIONS_FILE, split_versions

    merged = {**split_versions(Path(data) / "splits"), **versions}
    f = Path(data) / "splits" / VERSIONS_FILE
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(merged, indent=1, sort_keys=True) + "\n", encoding="utf-8")


SHARD = re.compile(r"^(?P<src>[a-z]+)-\d{5}\.txt$")


def remove_unlisted_shards(data: Path, members: list[dict]) -> list[str]:
    """For each data/pretrain/<source>/ folder this archive fills, delete shard files (<source>-NNNNN.txt)
    the release does not list, so an older, longer build does not leave extra shards behind."""
    listed = {m["path"] for m in members}
    removed = []
    for folder in sorted({"/".join(m["path"].split("/")[:2]) for m in members
                          if m["path"].startswith("pretrain/") and m["path"].count("/") == 2}):
        src = folder.split("/")[1]
        d = Path(data) / folder
        if not d.is_dir():
            continue
        for f in sorted(d.iterdir()):
            m = SHARD.match(f.name)
            if f.is_file() and m and m.group("src") == src and f"{folder}/{f.name}" not in listed:
                f.unlink()
                removed.append(f"{folder}/{f.name}")
    return removed


def extract(archive: Path, members: list[dict], data: Path, force: bool = False,
            versions: dict | None = None) -> dict:
    """Unpack only the listed regular files, each checked against its SHA-256, into data/.

    The archive's converter_versions.json is not copied: the versions of this archive's sources are
    merged into the local file, and only when every split file of the archive was written or already
    matched. A kept local split file (it differs, no --force) leaves its source's version untouched,
    so a later build still sees the local splits as what they are."""
    want = {m["path"]: m for m in members}
    data = Path(data).resolve()
    done = {"written": 0, "same": 0, "kept_local": [], "versions": "none in this archive"}
    seen = set()
    with tarfile.open(archive, mode="r|gz") as tf:
        for ti in tf:
            if ti.isdir():
                continue
            if not ti.isreg():
                raise ValueError(f"{archive.name}: {ti.name!r} is not a regular file")
            if ti.name in seen:
                raise ValueError(f"{archive.name}: duplicate member {ti.name!r}")
            if ti.name not in want or not safe_member(ti.name):
                raise ValueError(f"{archive.name}: {ti.name!r} is not listed in the manifest")
            mem = want[ti.name]
            dest = (data / ti.name).resolve()
            if data not in dest.parents:
                raise ValueError(f"{ti.name!r} points outside the data folder")
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(dest.name + ".fetching")
            h, got = hashlib.sha256(), 0
            src = tf.extractfile(ti)
            with open(tmp, "wb") as g:
                for chunk in iter(lambda: src.read(1 << 20), b""):
                    got += len(chunk)
                    if got > mem["bytes"]:
                        break
                    h.update(chunk)
                    g.write(chunk)
            if got != mem["bytes"] or h.hexdigest() != mem["sha256"]:
                tmp.unlink(missing_ok=True)
                raise ValueError(f"{ti.name}: size or SHA-256 differs from the manifest")
            seen.add(ti.name)
            if ti.name == VERSIONS_MEMBER:
                tmp.unlink()
                continue
            if dest.exists() and dest.stat().st_size == got and sha256_file(dest) == mem["sha256"]:
                tmp.unlink()
                done["same"] += 1
            elif dest.exists() and not force:
                tmp.unlink()
                done["kept_local"].append(ti.name)
            else:
                os.replace(tmp, dest)
                done["written"] += 1
    missing = set(want) - seen
    if missing:
        raise ValueError(f"{archive.name}: missing {sorted(missing)[:3]}")
    if versions:
        kept_splits = [k for k in done["kept_local"] if k.startswith("splits/") and k.endswith(".jsonl")]
        if kept_splits:
            done["versions"] = (f"not recorded: {len(kept_splits)} local split files differ and were kept; "
                                "use --force to take the release's files, or rebuild with "
                                "`python -m ember.fetch_data splits`")
        else:
            _merge_versions(data, versions)
            done["versions"] = f"recorded {versions}"
    return done


def fetch(tag: str | None = None, data: Path | None = None, repo: str = REPO, only: list[str] | None = None,
          force: bool = False, keep: bool = False, api=None, download=stream_download, log=print) -> dict:
    from .fetch_release import api_json

    api = api or api_json
    data = Path(data or ROOT / "data")
    rel = api(f"{API}/repos/{repo}/releases/tags/{tag}") if tag else \
        pick_release(api(f"{API}/repos/{repo}/releases?per_page=100"))
    tag = rel["tag_name"]
    if not tag_pattern().match(tag):
        raise SystemExit(f"{tag} is not an Ember data release")
    assets = {a["name"]: a for a in rel.get("assets", [])}
    work = data / ".release" / tag
    work.mkdir(parents=True, exist_ok=True)

    def get(fname: str, digest: str = "") -> Path:
        a = assets.get(fname)
        if a is None:
            raise SystemExit(f"release {tag} is missing {fname}")
        log(f"downloading {fname} ({round(a.get('size', 0) / 1_000_000):,} MB)")
        return download(a["browser_download_url"], work / fname, HOSTS, digest=digest or (a.get("digest") or ""),
                        max_bytes=2_200_000_000)

    (work / "manifest.json").unlink(missing_ok=True)
    manifest = json.loads(get("manifest.json").read_text(encoding="utf-8"))
    check_manifest(manifest)
    names = [f["file"] for f in manifest["files"]]
    wanted = [n.removesuffix(".tar.gz") for n in names]
    if only:
        unknown = set(only) - set(wanted)
        if unknown:
            raise SystemExit(f"not in release {tag}: {sorted(unknown)}; it holds {wanted}")
    report = {}
    for f in manifest["files"]:
        short = f["file"].removesuffix(".tar.gz")
        if only and short not in only:
            continue
        if _present(data, f["members"], f.get("converter_versions")):
            report[short] = "present"
            if force and (gone := remove_unlisted_shards(data, f["members"])):
                log(f"  {short}: removed {len(gone)} local shards the release does not list")
            continue
        for p in f["parts"]:
            get(p["file"], "sha256:" + p["sha256"])
        archive = join_parts({"gguf": f["file"], "bytes": f["bytes"], "sha256": f["sha256"], "parts": f["parts"]},
                             work, work / f["file"])
        r = extract(archive, f["members"], data, force, f.get("converter_versions"))
        if r["versions"].startswith("not recorded"):
            log(f"  {short}: converter version {r['versions']}")
        report[short] = "installed" if not r["kept_local"] else f"installed; kept {len(r['kept_local'])} local files"
        if force and (gone := remove_unlisted_shards(data, f["members"])):
            log(f"  {short}: removed {len(gone)} local shards the release does not list")
        if r["kept_local"]:
            log(f"  {short}: kept your own copy of {len(r['kept_local'])} files that differ (use --force to replace)")
        if not keep:
            for p in f["parts"]:
                (work / p["file"]).unlink(missing_ok=True)
            archive.unlink(missing_ok=True)
        log(f"  {short}: done")
    if "NOTICE.md" in assets:
        get("NOTICE.md")
    return report


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-data-release", description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    n = sub.add_parser("notices", help="save the license files of third-party repositories (network, gh)")
    n.add_argument("--data", default=str(ROOT / "data"))
    pr = sub.add_parser("prepare", help="build the archives, manifest.json and NOTICE.md")
    pr.add_argument("--out", required=True)
    pr.add_argument("--data", default=str(ROOT / "data"))
    pr.add_argument("--tag", default="")
    pr.add_argument("--allow-comment-hints", action="store_true",
                    help="inspection only: pack even when code comments give advice about the answer")
    f = sub.add_parser("fetch", help="download a data release, check it and unpack it into data/")
    f.add_argument("--tag", default="")
    f.add_argument("--data", default=str(ROOT / "data"))
    f.add_argument("--repo", default=REPO)
    f.add_argument("--only", default="", help="comma-separated archive names, e.g. splits-gandalf,pretrain-nvd")
    f.add_argument("--force", action="store_true", help="replace local files that differ from the release")
    f.add_argument("--keep", action="store_true", help="keep the downloaded archives")
    a = p.parse_args(argv)
    try:
        if a.cmd == "notices":
            print(json.dumps(collect_notices(Path(a.data)), indent=2))
        elif a.cmd == "prepare":
            m = prepare(Path(a.data), Path(a.out), a.tag or None, allow_comment_hints=a.allow_comment_hints)
            print(json.dumps({"tag": m["tag"], "files": [(x["file"], x["bytes"]) for x in m["files"]]}, indent=1))
        else:
            only = [x.strip() for x in a.only.split(",") if x.strip()] or None
            print(json.dumps(fetch(a.tag or None, Path(a.data), a.repo, only, a.force, a.keep), indent=2))
    except (OSError, ValueError, subprocess.CalledProcessError) as e:
        first = (str(e).strip().splitlines() or [""])[0][:400]
        print(f"stopped: {type(e).__name__}: {first}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
