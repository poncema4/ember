// Ember sizes from GitHub Releases: tag matching, manifest and Modelfile checks, checked downloads
// with an allow-listed redirect, joining parts and `ollama create`. GitHub is a fake fetch and
// `ollama` a fake exec; nothing touches the network or the real Ollama.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  checkManifest,
  checkModelfile,
  findPublishedEmber,
  installEmberRelease,
  installedRecordPath,
  isNewerRelease,
  modelsRoot,
  readInstalledRecord,
  recordInstalled,
  pickRelease,
  publishedFromReleases,
  tagPattern,
} from "../src/releases.ts";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const DL = "https://github.com/poncema4/ember/releases/download";

test("tagPattern: ember-<size>-YYYYMMDD(-N); ember never matches ember-mini or ember-pro", () => {
  assert.ok(tagPattern("ember").test("ember-20261222"));
  assert.ok(tagPattern("ember").test("ember-20261222-2"));
  assert.ok(!tagPattern("ember").test("ember-mini-20261221"));
  assert.ok(!tagPattern("ember").test("ember-pro-20261222"));
  assert.ok(tagPattern("ember-mini").test("ember-mini-20261221"));
  assert.ok(!tagPattern("ember-mini").test("ember-mini-2026122"));
  assert.ok(!tagPattern("ember-mini").test("xember-mini-20261221"));
  assert.ok(!tagPattern("ember.mini").test("emberxmini-20261221"), "the name is matched literally");
});

test("pickRelease: newest published, drafts skipped, null when none", () => {
  const releases = [
    { tag_name: "ember-mini-20261221", published_at: "2026-12-21T12:00:00Z" },
    { tag_name: "ember-mini-20261230", published_at: "2026-12-30T12:00:00Z", draft: true },
    { tag_name: "ember-mini-20261225", published_at: "2026-12-25T12:00:00Z" },
    { tag_name: "ember-pro-20261226", published_at: "2026-12-26T12:00:00Z" },
  ];
  assert.equal(pickRelease(releases, "ember-mini").tag_name, "ember-mini-20261225");
  assert.equal(pickRelease(releases, "ember"), null);
  assert.equal(pickRelease(releases, "ember-pro").tag_name, "ember-pro-20261226");
});

test("publishedFromReleases: sizes with a manifest, with the .gguf size from the asset list", () => {
  const asset = (name, size) => ({ name, size, browser_download_url: `${DL}/t/${name}` });
  const sizes = publishedFromReleases([
    { tag_name: "ember-mini-20261221", published_at: "2026-12-21", assets: [asset("ember-mini.q8_0.gguf", 800), asset("manifest.json", 1), asset("Modelfile", 1)] },
    { tag_name: "ember-max-20261222", published_at: "2026-12-22", assets: [asset("m.gguf.part001", 100), asset("m.gguf.part002", 50), asset("manifest.json", 1)] },
    { tag_name: "ember-pro-20261222", published_at: "2026-12-22", assets: [asset("p.gguf", 5)] }, // no manifest
  ]);
  assert.deepEqual([...sizes.keys()], ["ember-mini", "ember-max"]);
  assert.equal(sizes.get("ember-mini").bytes, 800);
  assert.equal(sizes.get("ember-max").bytes, 150);
});

const goodManifest = (over = {}) => ({
  name: "ember",
  gguf: "ember.q8_0.gguf",
  bytes: 10,
  sha256: "a".repeat(64),
  parts: [{ file: "ember.q8_0.gguf", bytes: 10, sha256: "a".repeat(64) }],
  modelfile: "Modelfile",
  ...over,
});

test("checkManifest: accepts a good one; rejects the wrong model and unsafe file names", () => {
  assert.equal(checkManifest(goodManifest(), "ember").gguf, "ember.q8_0.gguf");
  assert.throws(() => checkManifest(goodManifest({ name: "ember-pro" }), "ember"), /holds ember-pro, not ember/);
  assert.throws(() => checkManifest(goodManifest({ name: "llama3" }), "ember"), /unexpected model name/);
  for (const bad of ["../evil.gguf", "a/b.gguf", "a\\b.gguf", ".hidden.gguf", "x..gguf", ""]) {
    assert.throws(() => checkManifest(goodManifest({ gguf: bad }), "ember"), /unsafe file name/, bad);
  }
  assert.throws(
    () => checkManifest(goodManifest({ parts: [{ file: "../../x", bytes: 10, sha256: "a".repeat(64) }] }), "ember"),
    /unsafe file name/,
  );
  assert.throws(() => checkManifest(goodManifest({ modelfile: "C:\\Modelfile" }), "ember"), /unsafe file name/);
  assert.throws(() => checkManifest(goodManifest({ gguf: "ember.bin" }), "ember"), /no \.gguf parts/);
  assert.throws(() => checkManifest(goodManifest({ parts: [] }), "ember"), /no \.gguf parts/);
  assert.throws(() => checkManifest(goodManifest({ sha256: "nope" }), "ember"), /SHA-256/);
  assert.throws(() => checkManifest(goodManifest({ bytes: 11 }), "ember"), /add up/);
});

test("checkModelfile: exactly one FROM ./<gguf>", () => {
  checkModelfile("FROM ./ember.q8_0.gguf\nPARAMETER temperature 0\n", "ember.q8_0.gguf");
  assert.throws(() => checkModelfile("FROM ember\n", "ember.q8_0.gguf"), /exactly/);
  assert.throws(() => checkModelfile("FROM ./ember.q8_0.gguf\nFROM ./other.gguf\n", "ember.q8_0.gguf"), /exactly/);
  assert.throws(() => checkModelfile("FROM /etc/x.gguf\n", "ember.q8_0.gguf"), /exactly/);
  assert.throws(() => checkModelfile("PARAMETER x 1\n", "ember.q8_0.gguf"), /exactly/);
});

test("modelsRoot: %LOCALAPPDATA%\\ember\\models on Windows, ~/.cache/ember/models elsewhere", () => {
  assert.equal(modelsRoot({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "win32", "C:\\Users\\a"), path.join("C:\\Users\\a\\AppData\\Local", "ember", "models"));
  assert.equal(modelsRoot({}, "linux", "/home/a"), path.join("/home/a", ".cache", "ember", "models"));
});

// --- a fake GitHub ------------------------------------------------------------------------------

/**
 * A release of `model` whose .gguf is split into the given chunks. github.com answers every file
 * with a redirect to release-assets.githubusercontent.com, as the real one does.
 */
function fakeRelease(model, chunks, { tamper, redirectHost = "release-assets.githubusercontent.com", modelfile } = {}) {
  const tag = `${model}-20261222`;
  const gguf = `${model}.q8_0.gguf`;
  const whole = Buffer.concat(chunks);
  const parts = chunks.length === 1 ? [{ file: gguf, data: chunks[0] }] : chunks.map((data, i) => ({ file: `${gguf}.part${String(i + 1).padStart(3, "0")}`, data }));
  const manifest = {
    name: model,
    gguf,
    bytes: whole.length,
    sha256: sha(whole),
    parts: parts.map((p) => ({ file: p.file, bytes: p.data.length, sha256: sha(p.data) })),
    modelfile: "Modelfile",
  };
  const files = new Map([
    ["manifest.json", Buffer.from(JSON.stringify(manifest))],
    ["Modelfile", Buffer.from(modelfile ?? `FROM ./${gguf}\nPARAMETER temperature 0\n`)],
    ...parts.map((p) => [p.file, p.data]),
  ]);
  if (tamper) files.set(tamper.file, tamper.data);
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.split("/").pop());
    if (u.hostname === "github.com") {
      return new Response(null, { status: 302, headers: { location: `https://${redirectHost}/blob/${encodeURIComponent(name)}?sig=x` } });
    }
    const body = files.get(name);
    return body ? new Response(body, { status: 200 }) : new Response("missing", { status: 404 });
  };
  const release = {
    model,
    tag,
    publishedAt: "2026-12-22T00:00:00Z",
    bytes: whole.length,
    assets: [...files.keys()].map((name) => ({ name, size: files.get(name).length, url: `${DL}/${tag}/${name}` })),
  };
  return { release, fetchImpl, requests, gguf, whole };
}

function tmpRoot() {
  return mkdtempSync(path.join(os.tmpdir(), "ember-releases-"));
}

// Records each `ollama create` and what the folder held at that moment (it is deleted afterwards).
function fakeExec({ fail } = {}) {
  const calls = [];
  const exec = async (command, args, opts) => {
    const files = readdirSync(opts.cwd).sort();
    const gguf = readFileSync(path.join(opts.cwd, files.find((f) => f.endsWith(".gguf"))));
    calls.push({ command, args, cwd: opts.cwd, files, gguf });
    if (fail) throw new Error(fail);
  };
  return { calls, exec };
}

test("installEmberRelease: downloads parts through the allowed redirect, checks, joins, deletes parts, runs ollama create, removes the folder", async () => {
  const root = tmpRoot();
  try {
    const gh = fakeRelease("ember", [Buffer.from("first part "), Buffer.from("second part")]);
    const { calls, exec } = fakeExec();
    const progress = [];
    const dir = await installEmberRelease(gh.release, { fetchImpl: gh.fetchImpl, root, exec, onProgress: (p) => progress.push(p) });
    assert.equal(dir, path.join(root, "ember-20261222"));
    assert.equal(calls.length, 1);
    const { command, args, cwd, files, gguf } = calls[0];
    assert.deepEqual({ command, args, cwd }, { command: "ollama", args: ["create", "ember", "-f", "Modelfile"], cwd: dir });
    assert.deepEqual(files, ["Modelfile", "ember.q8_0.gguf", "manifest.json"], "parts deleted after the join");
    assert.deepEqual(gguf, gh.whole);
    assert.ok(!existsSync(dir), "the download folder is removed once Ollama has the model");
    const last = progress.at(-1);
    assert.equal(last.status, "success");
    assert.equal(last.completed, gh.whole.length);
    assert.equal(last.total, gh.whole.length);
    assert.ok(gh.requests.some((u) => u.startsWith("https://release-assets.githubusercontent.com/")));
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, "installed.json"), "utf8")), { sizes: { ember: "ember-20261222" } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installEmberRelease: a failed ollama create keeps the checked download, so a retry needs no new download", async () => {
  const root = tmpRoot();
  try {
    const gh = fakeRelease("ember-mini", [Buffer.from("tiny model")]);
    const dir = path.join(root, "ember-mini-20261222");
    await assert.rejects(
      installEmberRelease(gh.release, { fetchImpl: gh.fetchImpl, root, exec: fakeExec({ fail: "ollama is not running" }).exec }),
      /ollama is not running/,
    );
    assert.deepEqual(readFileSync(path.join(dir, gh.gguf)), gh.whole, "a single-file release (as ember-mini's) is kept as is");
    // Retry: the .gguf already matches, so it is not downloaded a second time.
    gh.requests.length = 0;
    const { calls, exec } = fakeExec();
    await installEmberRelease(gh.release, { fetchImpl: gh.fetchImpl, root, exec });
    assert.ok(!gh.requests.some((u) => u.endsWith(".gguf")), "the checked .gguf is not downloaded again");
    assert.equal(calls.length, 1);
    assert.ok(!existsSync(dir));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installEmberRelease: a part whose SHA-256 differs fails, is not kept, and nothing is installed", async () => {
  const root = tmpRoot();
  try {
    const gh = fakeRelease("ember", [Buffer.from("first part "), Buffer.from("second part")], {
      tamper: { file: "ember.q8_0.gguf.part002", data: Buffer.from("SECOND PART") },
    });
    const { calls, exec } = fakeExec();
    await assert.rejects(installEmberRelease(gh.release, { fetchImpl: gh.fetchImpl, root, exec }), /SHA-256 does not match/);
    assert.equal(calls.length, 0);
    const dir = path.join(root, "ember-20261222");
    assert.ok(!existsSync(path.join(dir, "ember.q8_0.gguf.part002")));
    assert.ok(!existsSync(path.join(dir, "ember.q8_0.gguf.part002.part")));
    assert.ok(!existsSync(path.join(dir, gh.gguf)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installEmberRelease: a redirect to a host outside the allow-list is refused", async () => {
  const root = tmpRoot();
  try {
    const gh = fakeRelease("ember", [Buffer.from("x")], { redirectHost: "evil.example.com" });
    const { calls, exec } = fakeExec();
    await assert.rejects(installEmberRelease(gh.release, { fetchImpl: gh.fetchImpl, root, exec }), /outside the allowed GitHub hosts/);
    assert.ok(!gh.requests.some((u) => u.includes("evil.example.com")), "the disallowed host is never contacted");
    assert.equal(calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installEmberRelease: a manifest for another model or a Modelfile pointing elsewhere is refused", async () => {
  const root = tmpRoot();
  try {
    const gh = fakeRelease("ember", [Buffer.from("x")]);
    await assert.rejects(
      installEmberRelease({ ...gh.release, model: "ember-pro", tag: "ember-pro-20261222" }, { fetchImpl: gh.fetchImpl, root, exec: fakeExec().exec }),
      /holds ember, not ember-pro/,
    );
    const bad = fakeRelease("ember", [Buffer.from("x")], { modelfile: "FROM /somewhere/else.gguf\n" });
    const { calls, exec } = fakeExec();
    await assert.rejects(installEmberRelease(bad.release, { fetchImpl: bad.fetchImpl, root, exec }), /Modelfile must contain/);
    assert.equal(calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installEmberRelease: cancelling stops the download", async () => {
  const root = tmpRoot();
  try {
    const gh = fakeRelease("ember", [Buffer.from("x")]);
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = async (url, init) => {
      init.signal?.throwIfAborted();
      return gh.fetchImpl(url, init);
    };
    const { calls, exec } = fakeExec();
    await assert.rejects(installEmberRelease(gh.release, { fetchImpl, root, exec, signal: controller.signal }), { name: "AbortError" });
    assert.equal(calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findPublishedEmber: offline, rate limited or a bad answer means nothing published, with a reason", async () => {
  const offline = await findPublishedEmber({
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  assert.equal(offline.sizes.size, 0);
  assert.match(offline.problem, /Could not check GitHub/);

  const limited = await findPublishedEmber({
    fetchImpl: async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
  });
  assert.equal(limited.sizes.size, 0);
  assert.match(limited.problem, /rate limit/);

  const slow = await findPublishedEmber({
    timeoutMs: 20,
    fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
  });
  assert.match(slow.problem, /timed out/);

  const ok = await findPublishedEmber({
    fetchImpl: async (url) => {
      assert.equal(url, "https://api.github.com/repos/poncema4/ember/releases?per_page=100");
      return Response.json([
        {
          tag_name: "ember-mini-20261221",
          published_at: "2026-12-21T12:21:37Z",
          assets: [{ name: "manifest.json", size: 454, browser_download_url: `${DL}/ember-mini-20261221/manifest.json` }],
        },
      ]);
    },
  });
  assert.equal(ok.problem, undefined);
  assert.deepEqual([...ok.sizes.keys()], ["ember-mini"]);
});

// --- which release is installed -----------------------------------------------------------------

test("installedRecordPath: next to the per-user models folder", () => {
  assert.equal(
    installedRecordPath({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "win32", "C:\\Users\\a"),
    path.join("C:\\Users\\a\\AppData\\Local", "ember", "installed.json"),
  );
  assert.equal(installedRecordPath({}, "linux", "/home/x"), path.join("/home/x", ".cache", "ember", "installed.json"));
  assert.equal(path.dirname(installedRecordPath({}, "darwin", "/Users/x")), path.dirname(modelsRoot({}, "darwin", "/Users/x")));
});

test("recordInstalled / readInstalledRecord: keeps other sizes, ignores a broken file and foreign tags", async () => {
  const root = tmpRoot();
  try {
    const file = path.join(root, "sub", "installed.json");
    assert.equal((await readInstalledRecord(file)).size, 0, "no file: nothing recorded");
    await recordInstalled("ember-mini", "ember-mini-20261221", file);
    await recordInstalled("ember", "ember-20261222", file);
    await recordInstalled("ember-mini", "ember-mini-20261230", file);
    assert.deepEqual(Object.fromEntries(await readInstalledRecord(file)), { "ember-mini": "ember-mini-20261230", ember: "ember-20261222" });
    assert.deepEqual(readdirSync(path.dirname(file)), ["installed.json"], "no temporary file left behind");

    writeFileSync(file, "{not json");
    assert.equal((await readInstalledRecord(file)).size, 0);
    writeFileSync(file, JSON.stringify({ sizes: { ember: "ember-mini-20261221", "ember-pro": 5, "not-ember": "x-20261221", "ember-max": "ember-max-20261222" } }));
    assert.deepEqual(Object.fromEntries(await readInstalledRecord(file)), { "ember-max": "ember-max-20261222" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isNewerRelease: later date or same-day number wins; other forms never compare", () => {
  assert.equal(isNewerRelease("ember", "ember-20261230", "ember-20261222"), true);
  assert.equal(isNewerRelease("ember", "ember-20261222-2", "ember-20261222"), true);
  assert.equal(isNewerRelease("ember", "ember-20261222-10", "ember-20261222-9"), true);
  assert.equal(isNewerRelease("ember", "ember-20261222", "ember-20261222"), false);
  assert.equal(isNewerRelease("ember", "ember-20261221", "ember-20261222"), false);
  assert.equal(isNewerRelease("ember", "ember-mini-20261230", "ember-20261222"), false);
  assert.equal(isNewerRelease("ember", "ember-20261230", "hand-made"), false);
});

test("installEmberRelease: a failed ollama create records nothing; an install records next to the given root", async () => {
  const root = tmpRoot();
  try {
    const gh = fakeRelease("ember-mini", [Buffer.from("tiny model")]);
    await assert.rejects(installEmberRelease(gh.release, { fetchImpl: gh.fetchImpl, root, exec: fakeExec({ fail: "no" }).exec }));
    assert.ok(!existsSync(path.join(root, "installed.json")));
    const recordFile = path.join(root, "elsewhere", "installed.json");
    await installEmberRelease(gh.release, { fetchImpl: gh.fetchImpl, root, exec: fakeExec().exec, recordFile });
    assert.deepEqual(Object.fromEntries(await readInstalledRecord(recordFile)), { "ember-mini": "ember-mini-20261222" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
