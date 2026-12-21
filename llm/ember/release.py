"""Prepare a built Ember model for GitHub Releases, and put it back together after download.

GitHub release files must be under 2 GiB each, and a 9B model is bigger than that, so the .gguf is
cut into parts with a manifest listing every part's size and SHA-256 plus the whole file's.

    python -m ember.release prepare <output folder> [--upload-dir DIR]
        -> DIR (default <output folder>/upload) with the .gguf parts, manifest.json, Modelfile, report

fetch_release.py downloads a release, checks every part, joins them and checks the whole file.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
from datetime import date
from pathlib import Path

PART_BYTES = 1_900_000_000  # under GitHub's 2 GiB limit per release file
EXTRA_FILES = ("Modelfile", "report.md", "scores.json", "pretrain_log.jsonl", "finetune_log.jsonl")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def split_file(src: Path, out_dir: Path, part_bytes: int = PART_BYTES) -> list[dict]:
    """Cut src into <name>.partNNN files (or copy it whole when it fits). Returns the part list."""
    src, out_dir = Path(src), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    size = src.stat().st_size
    if size <= part_bytes:
        dest = out_dir / src.name
        if not (dest.exists() and dest.stat().st_size == size):
            shutil.copyfile(src, dest)
        return [{"file": dest.name, "bytes": size, "sha256": sha256_file(dest)}]
    parts = []
    with open(src, "rb") as f:
        n = 0
        while True:
            n += 1
            dest = out_dir / f"{src.name}.part{n:03d}"
            written = 0
            h = hashlib.sha256()
            with open(dest, "wb") as g:
                while written < part_bytes:
                    chunk = f.read(min(1 << 20, part_bytes - written))
                    if not chunk:
                        break
                    g.write(chunk)
                    h.update(chunk)
                    written += len(chunk)
            if written == 0:
                dest.unlink()
                break
            parts.append({"file": dest.name, "bytes": written, "sha256": h.hexdigest()})
            if written < part_bytes:
                break
    return parts


def find_gguf(folder: Path) -> Path:
    ggufs = sorted(Path(folder).glob("*.gguf"))
    if len(ggufs) != 1:
        raise SystemExit(f"expected exactly one .gguf in {folder}, found {len(ggufs)}")
    return ggufs[0]


def prepare(output: Path, upload: Path | None = None, part_bytes: int = PART_BYTES) -> dict:
    output = Path(output)
    upload = Path(upload) if upload else output / "upload"
    gguf = find_gguf(output)
    info = json.loads((output / "build_info.json").read_text(encoding="utf-8")) \
        if (output / "build_info.json").exists() else {}
    parts = split_file(gguf, upload, part_bytes)
    for name in EXTRA_FILES:
        if (output / name).exists():
            shutil.copyfile(output / name, upload / name)
    manifest = {"name": info.get("name", gguf.name.split(".")[0]), "size": info.get("size", ""),
                "base": info.get("base", ""), "quant": info.get("quant", ""), "gguf": gguf.name,
                "bytes": gguf.stat().st_size, "sha256": sha256_file(gguf), "parts": parts,
                "modelfile": "Modelfile", "created": date.today().isoformat()}
    (upload / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def join_parts(manifest: dict, folder: Path, dest: Path | None = None) -> Path:
    """Check every part, join them into the .gguf, check the whole file. Raises on any mismatch."""
    folder = Path(folder)
    dest = Path(dest) if dest else folder / manifest["gguf"]
    for p in manifest["parts"]:
        f = folder / p["file"]
        if not f.exists():
            raise FileNotFoundError(f"missing part {p['file']}")
        if f.stat().st_size != p["bytes"] or sha256_file(f) != p["sha256"]:
            raise ValueError(f"{p['file']} is damaged (size or SHA-256 differs); delete it and download again")
    if len(manifest["parts"]) == 1 and manifest["parts"][0]["file"] == dest.name and dest.parent == folder:
        joined = dest
    else:
        tmp = dest.with_name(dest.name + ".joining")
        with open(tmp, "wb") as out:
            for p in manifest["parts"]:
                with open(folder / p["file"], "rb") as f:
                    shutil.copyfileobj(f, out, 1 << 20)
        os.replace(tmp, dest)
        joined = dest
    if joined.stat().st_size != manifest["bytes"] or sha256_file(joined) != manifest["sha256"]:
        raise ValueError(f"{joined.name}: joined file does not match the manifest")
    return joined


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="ember-release")
    sub = p.add_subparsers(dest="cmd", required=True)
    pr = sub.add_parser("prepare", help="split the .gguf and write manifest.json for upload")
    pr.add_argument("output")
    pr.add_argument("--upload-dir", default="")
    a = p.parse_args(argv)
    m = prepare(Path(a.output), Path(a.upload_dir) if a.upload_dir else None)
    print(json.dumps({"gguf": m["gguf"], "bytes": m["bytes"], "parts": len(m["parts"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
