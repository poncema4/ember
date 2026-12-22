"""Light tests for the GitHub Releases hand-off: split + manifest on the PC, download + check +
join + `ollama create` on the laptop. No network: downloads and the GitHub API are faked."""
import hashlib
import io
import json
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ember import fetch_release as fr  # noqa: E402
from ember import release as rl  # noqa: E402
from ember.fetch_data import stream_download  # noqa: E402


def make_output(tmp_path, data: bytes, name="ember-pro.Q4_K_M.gguf") -> Path:
    out = tmp_path / "Ember-Output" / "pro"
    out.mkdir(parents=True)
    (out / name).write_bytes(data)
    (out / "Modelfile").write_text(f"FROM ./{name}\nRENDERER qwen3.5\nPARSER qwen3.5\n", encoding="utf-8")
    (out / "report.md").write_text("# ember-pro\n", encoding="utf-8")
    (out / "build_info.json").write_text(json.dumps({"name": "ember-pro", "size": "pro", "quant": "Q4_K_M",
                                                     "base": "Qwen/Qwen3.5-4B"}), encoding="utf-8")
    return out


def test_split_and_join_round_trip(tmp_path):
    data = bytes(range(256)) * 41  # 10,496 bytes
    out = make_output(tmp_path, data)
    m = rl.prepare(out, part_bytes=4000)
    assert [p["bytes"] for p in m["parts"]] == [4000, 4000, 2496]
    assert m["sha256"] == hashlib.sha256(data).hexdigest() and m["name"] == "ember-pro"
    up = out / "upload"
    assert {"manifest.json", "Modelfile", "report.md"} <= {p.name for p in up.iterdir()}
    joined = rl.join_parts(m, up, tmp_path / "joined.gguf")
    assert joined.read_bytes() == data


def test_exact_multiple_and_single_part(tmp_path):
    out = make_output(tmp_path, b"x" * 8000)
    assert [p["bytes"] for p in rl.prepare(out, part_bytes=4000)["parts"]] == [4000, 4000]
    out2 = make_output(tmp_path / "b", b"small")
    m = rl.prepare(out2, part_bytes=4000)
    assert m["parts"] == [{"file": m["gguf"], "bytes": 5, "sha256": hashlib.sha256(b"small").hexdigest()}]
    assert rl.join_parts(m, out2 / "upload").read_bytes() == b"small"


def test_a_damaged_part_is_refused(tmp_path):
    out = make_output(tmp_path, b"a" * 9000)
    m = rl.prepare(out, part_bytes=4000)
    part = out / "upload" / m["parts"][1]["file"]
    part.write_bytes(b"b" * 4000)
    with pytest.raises(ValueError, match="damaged"):
        rl.join_parts(m, out / "upload", tmp_path / "x.gguf")


def test_pick_release_matches_the_exact_size():
    rels = [{"tag_name": "ember-pro-20261222", "published_at": "2026-12-22"},
            {"tag_name": "ember-20261221", "published_at": "2026-12-21"},
            {"tag_name": "ember-20261223-2", "published_at": "2026-12-23"},
            {"tag_name": "ember-mini-20261224", "published_at": "2026-12-24"}]
    assert fr.pick_release(rels, "ember")["tag_name"] == "ember-20261223-2"
    assert fr.pick_release(rels, "ember-pro")["tag_name"] == "ember-pro-20261222"
    with pytest.raises(SystemExit):
        fr.pick_release(rels, "ember-max")


def test_manifest_and_modelfile_checks():
    good = {"name": "ember-pro", "gguf": "ember-pro.Q4_K_M.gguf", "modelfile": "Modelfile",
            "parts": [{"file": "ember-pro.Q4_K_M.gguf.part001"}]}
    fr.check_manifest(good)
    for bad in ({**good, "name": "evil"}, {**good, "gguf": "../x.gguf"},
                {**good, "parts": [{"file": "..\\..\\x"}]}, {**good, "modelfile": "C:/Windows/x"}):
        with pytest.raises(ValueError):
            fr.check_manifest(bad)
    fr.check_modelfile("FROM ./ember-pro.Q4_K_M.gguf\nSYSTEM x\n", "ember-pro.Q4_K_M.gguf")
    with pytest.raises(ValueError):
        fr.check_modelfile("FROM C:/other.gguf\n", "ember-pro.Q4_K_M.gguf")


def test_fetch_downloads_checks_joins_and_creates(tmp_path, monkeypatch):
    data = b"gguf-bytes-" * 1000
    out = make_output(tmp_path, data)
    m = rl.prepare(out, part_bytes=3000)
    up = out / "upload"
    assets = [{"name": p.name, "size": p.stat().st_size, "browser_download_url": f"https://github.com/dl/{p.name}"}
              for p in up.iterdir()]
    release = {"tag_name": "ember-pro-20261222", "assets": assets}
    api = lambda url: [release] if "releases?" in url else release  # noqa: E731
    fetched = []

    def download(url, dest, hosts, digest="", max_bytes=0):
        assert "github.com" in hosts
        fetched.append(Path(dest).name)
        shutil.copyfile(up / url.rsplit("/", 1)[1], dest)
        return dest

    calls = []
    monkeypatch.setattr(fr.shutil, "which", lambda name: "ollama")
    gguf = fr.fetch(None, "pro", dest_root=tmp_path / "laptop", api=api, download=download,
                    runner=lambda cmd, cwd, check: calls.append((cmd, cwd)), log=lambda m: None)
    assert gguf.read_bytes() == data
    assert calls == [(["ollama", "create", "ember-pro", "-f", "Modelfile"], str(gguf.parent))]
    assert not list(gguf.parent.glob("*.part*"))  # parts removed after a good join
    n = len(fetched)
    fr.fetch(None, "pro", dest_root=tmp_path / "laptop", api=api, download=download,
             runner=lambda cmd, cwd, check: None, log=lambda m: None)
    assert not any(".part" in f for f in fetched[n:])  # rerun: the checked .gguf is not downloaded again
    with pytest.raises(SystemExit, match="not ember-max"):
        rel_max = {**release, "tag_name": "ember-max-20261222"}
        fr.fetch("ember-max-20261222", "max", dest_root=tmp_path / "l2", api=lambda u: rel_max,
                 download=download, runner=lambda *a, **k: None, log=lambda m: None)


class FakeResp(io.BytesIO):
    def __init__(self, body: bytes, url: str):
        super().__init__(body)
        self._url = url
        self.headers = {"Content-Length": str(len(body))}

    def geturl(self):
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_stream_download_checks_host_redirect_and_digest(tmp_path):
    body = b"hello"
    good = "sha256:" + hashlib.sha256(body).hexdigest()
    ok = lambda req, timeout: FakeResp(body, req.full_url)  # noqa: E731
    dest = stream_download("https://zenodo.org/f", tmp_path / "f", {"zenodo.org"}, digest=good, opener=ok)
    assert dest.read_bytes() == body
    with pytest.raises(ValueError):
        stream_download("http://zenodo.org/f", tmp_path / "g", {"zenodo.org"}, opener=ok)
    with pytest.raises(ValueError):
        stream_download("https://zenodo.org/f", tmp_path / "h", {"zenodo.org"},
                        opener=lambda req, timeout: FakeResp(body, "https://evil.example/f"))
    with pytest.raises(ValueError, match="does not match"):
        stream_download("https://zenodo.org/f", tmp_path / "i", {"zenodo.org"}, digest="md5:" + "0" * 32, opener=ok)
    assert not (tmp_path / "i").exists() and not (tmp_path / "i.part").exists()


def test_size_mb_is_decimal_like_the_docs():
    assert fr.size_mb(834_000_000) == "834 MB"
    assert fr.size_mb(2_815_891_616) == "2,816 MB"
    assert fr.size_mb(0) == "0 MB"
