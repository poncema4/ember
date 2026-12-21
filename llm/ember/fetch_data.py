"""Download Ember's approved data sources and build the labelled splits and the pre-training corpus.

Every source here is listed as approved in docs/DATA.md; the exact versions are pinned in
ember/data_pins.json so a rebuild on another computer gives the same splits.

Labelled splits (data/splits/<split>.<source>.jsonl):
  securecodepairs  Hugging Face dataset files at a pinned revision          (no account needed)
  gandalf          Hugging Face parquet files at pinned revisions          (no account needed)
  mcp_tools        MCP tool descriptions at pinned commits, via `gh api`    (needs GitHub sign-in)
  zenodo_clean     Zenodo CSVs (md5-checked) + repo licenses via `gh api`   (needs GitHub sign-in)
Corpus (data/pretrain/): MITRE CWE, CAPEC, ATT&CK and NVD need no account; the GitHub Advisory
Database needs a GitHub token (GITHUB_TOKEN, or `gh auth token` when gh is signed in).

A source that needs a sign-in it doesn't have is skipped with a message saying so. Everything is
resume-safe: finished downloads are kept, and a rerun continues.

Usage (from llm/):
    .venv/Scripts/python.exe -m ember.fetch_data splits
    .venv/Scripts/python.exe -m ember.fetch_data corpus
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Callable

LLM = Path(__file__).resolve().parents[1]
ROOT = LLM.parent
PINS = Path(__file__).with_name("data_pins.json")
SPLIT_SOURCES = ("securecodepairs", "gandalf", "mcp_tools", "zenodo_clean")
GANDALF_NOTE = ("Lakera gandalf_ignore_instructions and gandalf_summarization: MIT (Hugging Face dataset cards). "
                "Source: https://huggingface.co/Lakera\n")


def load_pins() -> dict:
    return json.loads(PINS.read_text(encoding="utf-8"))


# ----------------------------------------------------------------------------- downloads

def check_host(url: str, allowed: set[str]) -> str:
    p = urllib.parse.urlsplit(url)
    if p.scheme != "https" or p.hostname not in allowed:
        raise ValueError(f"refusing URL outside the allow-list: {url!r}")
    return url


def file_digest(path: Path, algo: str = "sha256") -> str:
    h = hashlib.new(algo)
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class CheckedRedirects(urllib.request.HTTPRedirectHandler):
    """Follows a redirect only to an allow-listed HTTPS host, checked before each hop is requested."""

    def __init__(self, allowed: set[str]):
        super().__init__()
        self.allowed = allowed

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_host(urllib.parse.urljoin(req.full_url, newurl), self.allowed)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def checked_opener(allowed: set[str]):
    return urllib.request.build_opener(CheckedRedirects(allowed)).open


def stream_download(url: str, dest: Path, allowed: set[str], digest: str = "", max_bytes: int = 4 << 30,
                    headers: dict | None = None, opener=None, log=print) -> Path:
    """Download to dest via dest.part, checking the host before every redirect hop and again on the
    final URL, a size cap and an optional 'sha256:...' or 'md5:...' digest. An existing dest with the
    right digest is kept."""
    dest = Path(dest)
    algo, _, want = digest.partition(":") if digest else ("", "", "")
    if dest.exists() and (not want or file_digest(dest, algo) == want):
        return dest
    check_host(url, allowed)
    opener = opener or checked_opener(allowed)
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "ember-builder/1.0", **(headers or {})})
    got = 0
    with opener(req, timeout=120) as r, open(part, "wb") as f:  # noqa: S310 (host allow-listed)
        check_host(r.geturl(), allowed)
        total = int(r.headers.get("Content-Length") or 0)
        next_report = 1 << 28
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            got += len(chunk)
            if got > max_bytes:
                raise ValueError(f"{url} is larger than {max_bytes} bytes")
            f.write(chunk)
            if got >= next_report:
                log(f"  {dest.name}: {got >> 20} MB" + (f" of {total >> 20} MB" if total else ""))
                next_report += 1 << 28
    if total and got != total:
        part.unlink(missing_ok=True)
        raise ConnectionError(f"{url}: got {got} of {total} bytes; run again to retry")
    if want and file_digest(part, algo) != want:
        part.unlink(missing_ok=True)
        raise ValueError(f"{dest.name}: {algo} does not match the pinned value; the file was not kept")
    os.replace(part, dest)
    return dest


# ----------------------------------------------------------------------------- GitHub sign-in

def github_status(runner=subprocess.run) -> dict:
    """{'gh': gh installed and signed in, 'token': a token for the advisories API or ''}.
    The token comes from GITHUB_TOKEN, else from `gh auth token`; it is never written to disk."""
    token = os.environ.get("GITHUB_TOKEN", "")
    gh_ok = False
    if shutil.which("gh"):
        try:
            gh_ok = runner(["gh", "auth", "status"], capture_output=True, text=True).returncode == 0
            if gh_ok and not token:
                p = runner(["gh", "auth", "token"], capture_output=True, text=True)
                token = p.stdout.strip() if p.returncode == 0 else ""
        except OSError:
            gh_ok = False
    return {"gh": gh_ok, "token": token}


# ----------------------------------------------------------------------------- labelled sources

def fetch_securecodepairs(raw: Path, pins: dict, hf_download=None) -> None:
    if hf_download is None:
        from huggingface_hub import hf_hub_download as hf_download
    pin = pins["securecodepairs"]
    out = raw / "securecodepairs"
    out.mkdir(parents=True, exist_ok=True)
    for name in pin["files"]:
        if not (out / name).exists():
            hf_download(repo_id=pin["repo"], filename=name, repo_type="dataset", revision=pin["revision"],
                        local_dir=str(out))


def parquet_rows(path: Path) -> list[dict]:
    import pyarrow.parquet as pq

    return pq.read_table(str(path)).to_pylist()


def fetch_gandalf(raw: Path, pins: dict, hf_list=None, hf_download=None, read_rows=parquet_rows) -> None:
    """Parquet splits -> <dataset>.<split>.jsonl with every column, in file order (the converter
    numbers rows by position and reads only `text`)."""
    if hf_list is None or hf_download is None:
        from huggingface_hub import hf_hub_download, list_repo_files
        hf_list = hf_list or list_repo_files
        hf_download = hf_download or hf_hub_download
    out = raw / "gandalf"
    out.mkdir(parents=True, exist_ok=True)
    for dataset, pin in pins["gandalf"].items():
        files = hf_list(pin["repo"], repo_type="dataset", revision=pin["revision"])
        for split in ("train", "validation", "test"):
            dest = out / f"{dataset}.{split}.jsonl"
            if dest.exists():
                continue
            parquet = sorted(f for f in files if f.startswith(f"data/{split}-") and f.endswith(".parquet"))
            if not parquet:
                raise FileNotFoundError(f"{pin['repo']}: no {split} parquet file at {pin['revision']}")
            rows = []
            for f in parquet:
                local = hf_download(repo_id=pin["repo"], filename=f, repo_type="dataset",
                                    revision=pin["revision"], local_dir=str(out / ".parquet"))
                rows += read_rows(Path(local))
            tmp = dest.with_name(dest.name + ".part")
            tmp.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
            os.replace(tmp, dest)
    if not (out / "LICENSE.txt").exists():
        (out / "LICENSE.txt").write_text(GANDALF_NOTE, encoding="utf-8")


def fetch_zenodo(raw: Path, pins: dict, download=stream_download) -> None:
    pin = pins["zenodo_vuln_fn"]
    out = raw / "zenodo_vuln_fn"
    for name, digest in pin["files"].items():
        url = f"https://zenodo.org/api/records/{pin['record']}/files/{name}/content"
        download(url, out / name, {"zenodo.org"}, digest=digest, max_bytes=400 << 20)


def splits_present(splits: Path, source: str) -> bool:
    return all((Path(splits) / f"{s}.{source}.jsonl").exists() for s in ("train", "val", "test"))


VERSIONS_FILE = "converter_versions.json"


def split_versions(splits: Path) -> dict[str, int]:
    """The converter version each source's splits were built with (1 when not recorded)."""
    f = Path(splits) / VERSIONS_FILE
    recorded = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    return {s: int(recorded.get(s, 1)) for s in SPLIT_SOURCES}


def splits_current(splits: Path, source: str) -> bool:
    """Splits exist and were built by the current converter (datasets.CONVERTER_VERSIONS)."""
    from .datasets import CONVERTER_VERSIONS

    return splits_present(splits, source) and split_versions(splits)[source] == CONVERTER_VERSIONS[source]


def record_version(splits: Path, source: str) -> None:
    from .datasets import CONVERTER_VERSIONS

    f = Path(splits) / VERSIONS_FILE
    versions = split_versions(splits)
    versions[source] = CONVERTER_VERSIONS[source]
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(versions, indent=1, sort_keys=True) + "\n", encoding="utf-8")


def build_splits(data: Path, gh: dict | None = None, pins: dict | None = None, log=print, steps=None) -> dict:
    """Build every labelled source that is missing, and convert again a source whose splits were built
    by an older converter (data/splits/converter_versions.json). Returns {source: 'present' | 'built' |
    'rebuilt' | 'skipped: why'}. `steps` lets tests replace the per-source work."""
    from . import collect_mcp_tools, datasets

    data = Path(data)
    raw, splits, held = data / "raw", data / "splits", data / "held"
    pins = pins or load_pins()
    gh = gh if gh is not None else github_status()

    def scp():
        fetch_securecodepairs(raw, pins)
        datasets.convert_securecodepairs(raw / "securecodepairs", splits)

    def gandalf():
        fetch_gandalf(raw, pins)
        datasets.convert_gandalf(raw / "gandalf", splits)

    def mcp():
        if not (raw / "mcp_tools" / "tools.jsonl").exists():
            collect_mcp_tools.collect(raw / "mcp_tools", log=log, pins=pins["mcp_tools"])
        datasets.convert_mcp_tools(raw / "mcp_tools", splits)

    def zenodo():
        fetch_zenodo(raw, pins)
        zdir = raw / "zenodo_vuln_fn"
        repos = {r for lang in datasets.ZENODO_LANGS if (f := zdir / f"data_{lang}.csv").exists()
                 for row in datasets._zenodo_read(f) if (r := datasets.zenodo_repo(row.get("repo_url", "")))}
        log(f"  looking up the licenses of {len(repos)} repositories (cached; about 15 minutes the first time)")
        datasets.fetch_repo_licenses(zdir, sorted(repos))
        datasets.convert_zenodo_vuln_fn(zdir, held)
        datasets.convert_zenodo_clean(held, splits)

    steps = steps or {"securecodepairs": (scp, False), "gandalf": (gandalf, False),
                      "mcp_tools": (mcp, True), "zenodo_clean": (zenodo, True)}
    report = {}
    for source in SPLIT_SOURCES:
        fn, needs_gh = steps[source]
        if splits_current(splits, source):
            report[source] = "present"
            continue
        stale = splits_present(splits, source)
        if needs_gh and not gh.get("gh"):
            report[source] = ("skipped: needs GitHub sign-in (gh auth login)"
                              + ("; the older splits are kept" if stale else ""))
            log(f"  {source}: skipped, it needs GitHub sign-in (run `gh auth login`, then run again)")
            continue
        log(f"  {source}: " + ("the converter changed since these splits were built: converting again" if stale
                               else "downloading and converting"))
        fn()
        record_version(splits, source)
        report[source] = "rebuilt" if stale else "built"
    return report


# ----------------------------------------------------------------------------- corpus

CORPUS_SOURCES = ("cwe", "capec", "attack", "nvd", "ghsa")


def corpus_present(pretrain: Path) -> bool:
    """A corpus built by the current corpus builder (an older one is built again from the raw files)."""
    from .corpus import CORPUS_VERSION

    f = Path(pretrain) / "manifest.json"
    if not f.exists():
        return False
    m = json.loads(f.read_text(encoding="utf-8"))
    sources = m.get("sources") or {}
    return bool(sources) and all(int(e.get("corpus_version", 1)) >= CORPUS_VERSION for e in sources.values())


def build_corpus(data: Path, gh: dict | None = None, log=print, collect=None, build=None) -> dict:
    """Collect the corpus sources (resume-safe) and build data/pretrain. GitHub advisories need a
    token and are skipped without one."""
    from . import corpus

    data = Path(data)
    raw, out = data / "raw", data / "pretrain"
    gh = gh if gh is not None else github_status()

    def default_collect(source: str):
        if source == "nvd":
            log("  NVD: about 450,000 CVE records at the public rate limit (5 requests / 30 s): about an hour")
            corpus.collect_nvd(raw)
        elif source == "ghsa":
            corpus.collect_ghsa(raw, token=gh["token"])
        elif source == "capec":
            corpus.collect_file(raw, "capec", [(corpus.CAPEC_XML, "capec_latest.xml", 50 << 20),
                                               (corpus.CAPEC_TERMS, "termsofuse.html", 1 << 20)])
        elif source == "attack":
            corpus.collect_file(raw, "attack", [(corpus.ATTACK_JSON, "enterprise-attack.json", 200 << 20),
                                                (corpus.ATTACK_LICENSE, "LICENSE.txt", 1 << 20)])
        else:
            corpus.collect_file(raw, "cwe", [(corpus.CWE_ZIP, "cwec_latest.xml.zip", 50 << 20),
                                             (corpus.CWE_TERMS, "termsofuse.html", 1 << 20)])

    collect = collect or default_collect
    build = build or (lambda: corpus.build(raw, out))
    report = {}
    for source in CORPUS_SOURCES:
        if source == "ghsa" and not gh.get("token"):
            report[source] = "skipped: needs a GitHub token (gh auth login, or set GITHUB_TOKEN)"
            log("  ghsa (GitHub advisories): skipped, it needs GitHub sign-in (run `gh auth login`, then run again)")
            continue
        log(f"  {source}: collecting (resumes where it stopped)")
        collect(source)
        report[source] = "collected"
    build()
    return report


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-fetch-data")
    p.add_argument("what", choices=["splits", "corpus"])
    p.add_argument("--data", default=str(ROOT / "data"))
    a = p.parse_args(argv)
    if a.what == "splits":
        print(json.dumps(build_splits(Path(a.data)), indent=2))
    else:
        print(json.dumps(build_corpus(Path(a.data)), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
