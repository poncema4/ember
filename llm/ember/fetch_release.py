"""Install an Ember model built on another computer: download it from GitHub Releases, check it,
join the parts and add it to Ollama.

    .venv/Scripts/python.exe -m ember.fetch_release --size pro          # newest ember-pro-YYYYMMDD release
    .venv/Scripts/python.exe -m ember.fetch_release --tag ember-pro-20261221

Steps: find the release; download manifest.json, every .gguf part and the Modelfile into
models/release/<tag>/ (finished parts that already match their SHA-256 are not downloaded again);
check every part and the joined file against the manifest; `ollama create <name> -f Modelfile`.
No GitHub account is needed for a public repo. Downloads are treated as untrusted: allow-listed
HTTPS hosts only, plain file names only, the Modelfile must point at the downloaded .gguf.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

from .fetch_data import ROOT, stream_download
from .release import join_parts, sha256_file

REPO = "poncema4/ember"
API = "https://api.github.com"
HOSTS = {"api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"}
NAMES = {"mini": "ember-mini", "ember": "ember", "pro": "ember-pro", "max": "ember-max"}
SAFE_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def size_mb(nbytes: int) -> str:
    """A download size in decimal megabytes, as the docs write it: 834,000,000 bytes -> '834 MB'."""
    return f"{round((nbytes or 0) / 1_000_000):,} MB"


def tag_pattern(name: str) -> re.Pattern:
    return re.compile(rf"^{re.escape(name)}-\d{{8}}(?:-\d+)?$")


def pick_release(releases: list[dict], name: str) -> dict:
    """Newest release whose tag is <name>-YYYYMMDD (optionally -N). 'ember' never matches 'ember-pro-...'."""
    pat = tag_pattern(name)
    hits = [r for r in releases if pat.match(r.get("tag_name", "")) and not r.get("draft")]
    if not hits:
        raise SystemExit(f"no release named {name}-YYYYMMDD found; build one with `python -m ember.build_model` and publish it first")
    return max(hits, key=lambda r: (r.get("published_at") or "", r["tag_name"]))


def api_json(url: str, opener=urllib.request.urlopen):
    req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json",
                                               "User-Agent": "ember-fetch-release/1.0"})
    with opener(req, timeout=60) as r:  # noqa: S310 (fixed https host)
        return json.loads(r.read().decode("utf-8"))


def check_manifest(m: dict) -> None:
    if m.get("name") not in NAMES.values():
        raise ValueError(f"unexpected model name in manifest: {m.get('name')!r}")
    files = [m.get("gguf", ""), m.get("modelfile", "")] + [p.get("file", "") for p in m.get("parts", [])]
    for f in files:
        if not SAFE_FILE.match(f or ""):
            raise ValueError(f"unsafe file name in manifest: {f!r}")
    if not m["gguf"].endswith(".gguf") or not m.get("parts"):
        raise ValueError("manifest has no .gguf parts")


def check_modelfile(text: str, gguf: str) -> None:
    froms = [ln.strip() for ln in text.splitlines() if ln.strip().upper().startswith("FROM ")]
    if froms != [f"FROM ./{gguf}"]:
        raise ValueError(f"Modelfile must contain exactly 'FROM ./{gguf}', found {froms}")


def fetch(tag: str | None, size: str | None, repo: str = REPO, dest_root: Path | None = None,
          create: bool = True, keep_parts: bool = False, api=api_json, download=stream_download,
          runner=subprocess.run, log=print) -> Path:
    name = NAMES[size] if size else None
    if tag:
        rel = api(f"{API}/repos/{repo}/releases/tags/{tag}")
    else:
        rel = pick_release(api(f"{API}/repos/{repo}/releases?per_page=100"), name)
    tag = rel["tag_name"]
    assets = {a["name"]: a for a in rel.get("assets", [])}
    if "manifest.json" not in assets:
        raise SystemExit(f"release {tag} has no manifest.json")
    dest = Path(dest_root or ROOT / "models" / "release") / tag
    dest.mkdir(parents=True, exist_ok=True)
    log(f"release {tag}: {len(assets)} files -> {dest}")

    def get(fname: str, sha: str = ""):
        a = assets.get(fname)
        if a is None:
            raise SystemExit(f"release {tag} is missing {fname}")
        digest = sha or (a.get("digest") or "")
        log(f"downloading {fname} ({size_mb(a.get('size', 0))})")
        return download(a["browser_download_url"], dest / fname, HOSTS, digest=digest, max_bytes=2_200_000_000)

    (dest / "manifest.json").unlink(missing_ok=True)
    get("manifest.json")
    manifest = json.loads((dest / "manifest.json").read_text(encoding="utf-8"))
    check_manifest(manifest)
    if name and manifest["name"] != name:
        raise SystemExit(f"release {tag} holds {manifest['name']}, not {name}")
    gguf = dest / manifest["gguf"]
    if gguf.exists() and gguf.stat().st_size == manifest["bytes"] and sha256_file(gguf) == manifest["sha256"]:
        log(f"{gguf.name} already downloaded and checked")
    else:
        for p in manifest["parts"]:
            get(p["file"], "sha256:" + p["sha256"])
        log("checking and joining the parts")
        join_parts(manifest, dest, gguf)
        if not keep_parts:
            for p in manifest["parts"]:
                if p["file"] != gguf.name:
                    (dest / p["file"]).unlink(missing_ok=True)
    get(manifest["modelfile"])
    check_modelfile((dest / manifest["modelfile"]).read_text(encoding="utf-8"), manifest["gguf"])
    for extra in ("report.md", "scores.json"):
        if extra in assets:
            get(extra)
    log(f"{gguf.name}: SHA-256 matches the manifest")
    if create:
        if not shutil.which("ollama"):
            log("Ollama is not installed (https://ollama.com/download); the model is downloaded but not added")
        else:
            cmd = ["ollama", "create", manifest["name"], "-f", manifest["modelfile"]]
            log(" ".join(cmd))
            runner(cmd, cwd=str(dest), check=True)
            log(f"done: try it with `ollama run {manifest['name']} --think=false`")
    return gguf


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-fetch-release", description=__doc__.split("\n\n")[0])
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--size", choices=sorted(NAMES), help="newest release of this size")
    g.add_argument("--tag", help="an exact release tag, e.g. ember-pro-20261221")
    p.add_argument("--repo", default=REPO)
    p.add_argument("--dest", default="", help="download folder (default models/release/)")
    p.add_argument("--no-create", action="store_true", help="download and check only; skip `ollama create`")
    p.add_argument("--keep-parts", action="store_true", help="keep the .partNNN files after joining")
    a = p.parse_args(argv)
    try:
        fetch(a.tag, a.size, a.repo, Path(a.dest) if a.dest else None, create=not a.no_create, keep_parts=a.keep_parts)
    except (OSError, ValueError, subprocess.CalledProcessError) as e:
        first = (str(e).strip().splitlines() or [""])[0][:300]
        print(f"stopped: {type(e).__name__}: {first}\n"
              "If this is a network problem, check the connection. Run the "
              "same command again to resume: parts that are already complete and correct are kept.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
