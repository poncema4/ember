// Setup's device-aware model list: the recommended Ember size first when it is installed or
// published on GitHub Releases, sizes with no release as "no release found", and a clear message when an
// Ember size can't be downloaded yet. Ollama is a fake node:http server, GitHub and the device
// are fakes; nothing touches the real Ollama on 11434 or the network.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { register } from "tsx/esm/api";

import {
  EMBER_NOT_PUBLISHED_MESSAGE,
  emberListNotes,
  emberModelOf,
  localModelOptions,
  localOptionNote,
  planEmberSizes,
  pullFailureMessage,
} from "../src/setupLogic.ts";

register();
const { runSetupWizard } = await import("../src/setup.tsx");

const GIB = 1024 ** 3;
const fakeDevice = (gb, gpus = []) => ({ totalRamBytes: Math.round(gb * GIB * 0.98), freeRamBytes: 4 * GIB, cpuCores: 8, gpus });

const fakeRel = (model, bytes = 833_590_240) => ({ model, tag: `${model}-20261221`, publishedAt: "2026-12-21", bytes, assets: [] });
const published = (...models) => new Map(models.map((m) => [m, fakeRel(m)]));

test("localModelOptions, offline or nothing published: no Ember size is offered, the base model is recommended", () => {
  const installed = [
    { name: "qwen3.5:2b", size: 1 },
    { name: "nomic-embed-text:latest", size: 1 },
    { name: "llama3.2:3b", size: 1 },
  ];
  const opts = localModelOptions(installed, "ember-pro", new Map());
  assert.deepEqual(
    opts.map((o) => [o.name, o.installed]),
    [
      ["qwen3.5:2b", true],
      ["llama3.2:3b", true],
    ],
  );
  assert.equal(localOptionNote(opts[0]), "installed, recommended, base model");
  const plan = planEmberSizes("ember-pro", installed, new Map());
  assert.equal(plan.pick, null);
  assert.deepEqual(emberListNotes(plan), [
    "ember-pro (4B) fits this computer but no release of it was found on GitHub.",
    "No release found on GitHub for: ember-mini (0.8B), ember (2B), ember-pro (4B), ember-max (9B).",
  ]);
  // When GitHub could not be asked, the list says so instead of listing every size as having no release.
  assert.deepEqual(emberListNotes(plan, "Could not check GitHub for Ember downloads (timed out)."), [
    "ember-pro (4B) fits this computer but no release of it was found on GitHub.",
    "Could not check GitHub for Ember downloads (timed out). Only Ember sizes already on this computer are listed.",
  ]);
});

test("localModelOptions, ember-mini published and installed, 16 GB laptop: ember-mini is recommended, ember has no release", () => {
  const installed = [{ name: "ember-mini:latest", size: GIB }, { name: "qwen3.5:2b", size: 1 }];
  const opts = localModelOptions(installed, "ember", published("ember-mini"));
  assert.deepEqual(
    opts.map((o) => [o.name, o.installed]),
    [
      ["ember-mini", true],
      ["qwen3.5:2b", true],
    ],
  );
  assert.equal(localOptionNote(opts[0]), "installed, recommended for this computer, 0.8B");
  assert.equal(opts[0].release, undefined, "an installed size is not downloaded again");
  const plan = planEmberSizes("ember", installed, published("ember-mini"));
  assert.equal(plan.pick, "ember-mini");
  assert.deepEqual(emberListNotes(plan), [
    "ember (2B) fits this computer but no release of it was found on GitHub, so ember-mini is recommended.",
    "No release found on GitHub for: ember (2B), ember-pro (4B), ember-max (9B).",
  ]);
});

test("localModelOptions, ember published but not installed: offered as a GitHub download with its real size", () => {
  const rel = fakeRel("ember", 2_076_672_544);
  const opts = localModelOptions([{ name: "qwen3.5:2b", size: 1 }], "ember", new Map([["ember", rel], ["ember-mini", fakeRel("ember-mini")]]));
  assert.deepEqual(
    opts.map((o) => o.name),
    ["ember-mini", "ember", "qwen3.5:2b"], // size order; the recommended size is marked, not moved
  );
  assert.equal(opts[1].release, rel);
  assert.equal(localOptionNote(opts[1]), "recommended for this computer, 2B, not installed: download about 2.1 GB from GitHub?");
  assert.equal(localOptionNote(opts[0]), "Ember 0.8B, not installed: download about 834 MB from GitHub?");
  assert.equal(localOptionNote(opts[2]), "installed, base model");
  assert.deepEqual(planEmberSizes("ember", [], new Map([["ember", rel]])), { pick: "ember", unavailable: ["ember-mini", "ember-pro", "ember-max"] });
});

test("planEmberSizes: never recommends a size bigger than the device's; a size above it is still listed when usable", () => {
  assert.equal(planEmberSizes("ember-mini", [], published("ember-pro")).pick, null);
  assert.equal(planEmberSizes("ember-max", [], published("ember-mini", "ember")).pick, "ember");
  const opts = localModelOptions([], "ember", published("ember-mini", "ember-pro"));
  assert.deepEqual(
    opts.map((o) => o.name),
    ["ember-mini", "ember-pro", "qwen3.5:2b"],
  );
});

test("localModelOptions: an installed Ember size is marked installed (ember:latest counts as ember)", () => {
  const opts = localModelOptions([{ name: "ember:latest", size: 2 * GIB }], "ember");
  assert.equal(opts[0].name, "ember");
  assert.equal(opts[0].installed, true);
  assert.equal(localOptionNote(opts[0]), "installed, recommended for this computer, 2B");
  assert.equal(opts.filter((o) => o.name.startsWith("ember")).length, 1, "no duplicate for ember:latest, unpublished sizes left out");
});

test("localModelOptions: an installed size with an older recorded release offers the update; no record or same tag shows plain installed", () => {
  const installed = [{ name: "ember:latest", size: 2 * GIB }, { name: "ember-mini", size: GIB }];
  const newer = { ...fakeRel("ember", 2_076_672_544), tag: "ember-20261230" };
  const pub = new Map([["ember", newer], ["ember-mini", fakeRel("ember-mini")]]);
  const tags = new Map([["ember", "ember-20261221"], ["ember-mini", "ember-mini-20261221"]]);
  const opts = localModelOptions(installed, "ember", pub, tags);
  assert.equal(opts.find((o) => o.name === "ember").name, "ember");
  assert.equal(opts.find((o) => o.name === "ember").installed, true);
  assert.equal(opts.find((o) => o.name === "ember").update, newer);
  assert.equal(opts.find((o) => o.name === "ember").release, undefined);
  assert.equal(localOptionNote(opts.find((o) => o.name === "ember")), "recommended for this computer, 2B, installed, update available (download about 2.1 GB from GitHub)?");
  assert.equal(opts[0].update, undefined, "the same tag is current");
  assert.equal(localOptionNote(opts[0]), "installed, Ember 0.8B");

  const noRecord = localModelOptions(installed, "ember", pub);
  assert.equal(noRecord[1].update, undefined, "no record: nothing is compared");
  assert.equal(localOptionNote(noRecord[1]), "installed, recommended for this computer, 2B");

  const offline = localModelOptions(installed, "ember", new Map(), tags);
  assert.equal(offline[1].update, undefined, "nothing published: no update");

  const notInstalled = localModelOptions([], "ember", pub, tags);
  assert.equal(notInstalled[1].update, undefined, "a record without the model in Ollama offers a download, not an update");
  assert.equal(notInstalled[1].release, newer);
});

test("emberModelOf: only the plain or :latest name maps to a release", () => {
  assert.equal(emberModelOf("ember"), "ember");
  assert.equal(emberModelOf("Ember-Pro:latest"), "ember-pro");
  assert.equal(emberModelOf("ember:q4"), null);
  assert.equal(emberModelOf("qwen3.5:2b"), null);
});

test("pullFailureMessage: Ember sizes say 'no release found', others show the error", () => {
  assert.equal(pullFailureMessage("ember-max", new Error("file does not exist")), EMBER_NOT_PUBLISHED_MESSAGE);
  assert.equal(pullFailureMessage("ember", new Error("x")), EMBER_NOT_PUBLISHED_MESSAGE);
  assert.match(EMBER_NOT_PUBLISHED_MESSAGE, /this Ember size could not be downloaded: no release was found on GitHub/i);
  assert.equal(pullFailureMessage("qwen3:4b", new Error("disk full")), "Download failed: disk full");
});

// --- the wizard, with fake keystrokes ---------------------------------------------------------

class FakeStdin extends EventEmitter {
  isTTY = true;
  queue = [];
  write(data) {
    this.queue.push(data);
    this.emit("readable");
  }
  read() {
    return this.queue.shift() ?? null;
  }
  setEncoding() {}
  setRawMode() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}
}

class FakeStdout extends EventEmitter {
  columns = 160;
  rows = 50;
  isTTY = true;
  frames = [];
  mark = 0;
  write(frame) {
    this.frames.push(frame);
    return true;
  }
  get all() {
    return this.frames.join("");
  }
  get fresh() {
    return this.frames.slice(this.mark).join("");
  }
}

async function waitFor(stdout, text, ms = 4000) {
  const start = Date.now();
  while (!stdout.fresh.includes(text)) {
    if (Date.now() - start > ms) {
      const tail = stdout.all.slice(-1500).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      throw new Error(`timed out waiting for ${JSON.stringify(text)}\n--- tail:\n${tail}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 80));
}

async function press(stdin, stdout, keys) {
  stdout.mark = stdout.frames.length;
  stdin.write(keys);
  await new Promise((r) => setTimeout(r, 60));
}

// A number moves the list cursor; Enter picks.
async function pick(stdin, stdout, number) {
  await press(stdin, stdout, number);
  await press(stdin, stdout, "\r");
}

// A fake Ollama whose registry does not have any Ember size yet.
async function fakeOllama({ tags = [] } = {}) {
  const pulls = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url === "/api/version") return res.end(JSON.stringify({ version: "0.12.0" }));
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: tags.map((name) => ({ name, size: 1 })) }));
      if (req.url === "/api/pull") {
        const { model } = JSON.parse(raw);
        pulls.push(model);
        if (model.startsWith("ember")) {
          res.writeHead(500, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: "pull model manifest: file does not exist" }));
        }
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        return res.end(`${JSON.stringify({ status: "success" })}\n`);
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, pulls, close: () => new Promise((r) => server.close(r)) };
}

// A fake GitHub: which sizes are published, and a recorded install with fake progress.
function fakeReleases(models = [], { problem, fail, tag, installedTags } = {}) {
  const installs = [];
  const tags = [];
  const rel = (m) => (tag ? { ...fakeRel(m, 2 * GIB), tag: `${m}-${tag}` } : fakeRel(m, 2 * GIB));
  return {
    installs,
    tags,
    find: async () => ({ sizes: new Map(models.map((m) => [m, rel(m)])), ...(problem ? { problem } : {}) }),
    ...(installedTags ? { installed: async () => new Map(Object.entries(installedTags)) } : {}),
    install: async (release, { onProgress }) => {
      installs.push(release.model);
      tags.push(release.tag);
      onProgress({ status: `downloading ${release.model} from GitHub`, completed: GIB, total: 2 * GIB });
      await new Promise((r) => setTimeout(r, 50));
      if (fail) throw new Error(fail);
      onProgress({ status: "success", completed: 2 * GIB, total: 2 * GIB });
    },
  };
}

function start(env, detectDevice, emberReleases = fakeReleases()) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const done = runSetupWizard({ env, envPath: "/tmp/not-written/.env", stdin, stdout, detectDevice, emberReleases });
  return { stdin, stdout, done };
}

test("wizard, 16 GB laptop with only ember-mini published: ember-mini is recommended, ember has no release", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b"] });
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(16), fakeReleases(["ember-mini"]));
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    const screen = stdout.fresh.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    assert.match(screen, /16 GB RAM, no NVIDIA GPU -> ember \(2B\)/);
    assert.match(screen, /ember \(2B\) fits this computer but no release of it was found on GitHub, so ember-mini is recommended\./);
    assert.match(screen, /No release found on GitHub for: ember \(2B\), ember-pro \(4B\), ember-max \(9B\)\./);
    const first = screen.indexOf("1. ember-mini");
    assert.ok(first >= 0, "item 1 is ember-mini");
    assert.match(screen.slice(first, first + 200), /recommended for this computer, 0\.8B, not installed: download about 2.1 GB from GitHub\?/);
    assert.ok(!/\d\. ember /.test(screen), "ember (2B) is not offered");
    stdin.write("\u0003");
    assert.equal(await done, null);
    assert.deepEqual(ollama.pulls, [], "nothing downloads without a yes");
  } finally {
    await ollama.close();
  }
});

test("wizard: a published Ember size downloads from GitHub after a yes, never from the Ollama registry", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b"] });
  try {
    const gh = fakeReleases(["ember-mini", "ember"]);
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(16), gh);
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, stdout, "\r"); // ember, recommended
    await waitFor(stdout, "Download ember (about 2.1 GB) from GitHub?");
    await press(stdin, stdout, "n");

    await press(stdin, stdout, "\r"); // Enter confirms the letter
    await waitFor(stdout, "Not downloaded. Pick another model.");
    assert.deepEqual(gh.installs, [], "no means no download");
    await pick(stdin, stdout, "2"); // ember is entry 2 (after ember-mini)
    await waitFor(stdout, "from GitHub?");
    await press(stdin, stdout, "y");

    await press(stdin, stdout, "\r"); // Enter confirms the letter
    await waitFor(stdout, "Remember this choice?");
    assert.deepEqual(gh.installs, ["ember"]);
    assert.deepEqual(ollama.pulls, [], "Ember sizes never go through /api/pull");
    await press(stdin, stdout, "n");

    await press(stdin, stdout, "\r"); // Enter confirms the letter
    assert.deepEqual(await done, { provider: "local", model: "ember", saveChoice: false, saveKey: false });
  } finally {
    await ollama.close();
  }
});

test("wizard: a failed GitHub download shows why and the list again", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b"] });
  try {
    const gh = fakeReleases(["ember-mini"], { fail: "ember-mini.q8_0.gguf: SHA-256 does not match the release; the file was not kept" });
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(4), gh);
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, stdout, "\r");
    await waitFor(stdout, "from GitHub?");
    await press(stdin, stdout, "y");

    await press(stdin, stdout, "\r"); // Enter confirms the letter
    await waitFor(stdout, "Download of ember-mini from GitHub failed: ember-mini.q8_0.gguf: SHA-256 does not match");
    assert.match(stdout.fresh, /Which local model\?/);
    stdin.write("\u0003");
    assert.equal(await done, null);
  } finally {
    await ollama.close();
  }
});

test("wizard: an installed size with a newer release asks first; no keeps the installed one, y downloads it from GitHub", async () => {
  const ollama = await fakeOllama({ tags: ["ember:latest", "qwen3.5:2b"] });
  try {
    const gh = fakeReleases(["ember"], { tag: "20261230", installedTags: { ember: "ember-20261221" } });
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(16), gh);
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    const screen = stdout.fresh.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    const first = screen.indexOf("1. ember");
    assert.ok(first >= 0, "item 1 is ember");
    assert.match(screen.slice(first, first + 200), /installed, update available \(download about 2.1 GB from GitHub\)\?/);
    await press(stdin, stdout, "\r");
    await waitFor(stdout, "Download ember-20261230 (about 2.1 GB) from GitHub and replace the installed ember?");
    await press(stdin, stdout, "n");
    await press(stdin, stdout, "\r"); // Enter confirms the letter
    await waitFor(stdout, "Remember this choice?");
    assert.deepEqual(gh.installs, [], "no keeps the installed one without a download");
    stdin.write("\u0003");
    assert.equal(await done, null);
  } finally {
    await ollama.close();
  }

  const ollama2 = await fakeOllama({ tags: ["ember:latest"] });
  try {
    const gh = fakeReleases(["ember"], { tag: "20261230", installedTags: { ember: "ember-20261221" } });
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama2.base }, async () => fakeDevice(16), gh);
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, stdout, "\r");
    await waitFor(stdout, "and replace the installed ember?");
    await press(stdin, stdout, "y");
    await press(stdin, stdout, "\r"); // Enter confirms the letter
    await waitFor(stdout, "Remember this choice?");
    assert.deepEqual(gh.tags, ["ember-20261230"], "the newer release is installed from GitHub");
    assert.deepEqual(ollama2.pulls, [], "never through the Ollama registry");
    await press(stdin, stdout, "n");
    await press(stdin, stdout, "\r");
    assert.deepEqual(await done, { provider: "local", model: "ember", saveChoice: false, saveKey: false });
  } finally {
    await ollama2.close();
  }
});

test("wizard: an installed size with no record (or the newest tag) starts right away, no update question", async () => {
  const ollama = await fakeOllama({ tags: ["ember:latest"] });
  try {
    for (const installedTags of [undefined, { ember: "ember-20261230" }]) {
      const gh = fakeReleases(["ember"], { tag: "20261230", ...(installedTags ? { installedTags } : {}) });
      const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(16), gh);
      await waitFor(stdout, "Which model do you want Ember to use?");
      await pick(stdin, stdout, "1");
      await waitFor(stdout, "Which local model?");
      assert.ok(!stdout.fresh.includes("update available"));
      await press(stdin, stdout, "\r");
      await waitFor(stdout, "Remember this choice?");
      assert.ok(!stdout.all.includes("replace the installed"));
      assert.deepEqual(gh.installs, []);
      stdin.write("\u0003");
      assert.equal(await done, null);
    }
  } finally {
    await ollama.close();
  }
});

test("wizard, offline: says GitHub could not be checked; a typed unpublished Ember size is refused without a download", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b"] });
  try {
    const gh = fakeReleases([], { problem: "Could not check GitHub for Ember downloads (timed out)." });
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(64), gh);
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    assert.match(stdout.fresh, /Could not check GitHub for Ember downloads \(timed out\)\. Only Ember sizes already on this computer are listed\./);
    assert.match(stdout.fresh, /1\. qwen3\.5:2b/);
    await pick(stdin, stdout, "2"); // type another model name
    await waitFor(stdout, "Type an Ollama model name");
    await press(stdin, stdout, "ember-max");
    await press(stdin, stdout, "\r");
    await waitFor(stdout, "no release was found on GitHub");
    assert.deepEqual(ollama.pulls, [], "ember-max is never pulled from the Ollama registry");
    assert.deepEqual(gh.installs, []);
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Remember this choice?");
    await press(stdin, stdout, "n");

    await press(stdin, stdout, "\r"); // Enter confirms the letter
    assert.deepEqual(await done, { provider: "local", model: "qwen3.5:2b", saveChoice: false, saveKey: false });
  } finally {
    await ollama.close();
  }
});

test("wizard: a failed device check falls back to the plain list", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b"] });
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => {
      throw new Error("no os info");
    });
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    assert.ok(!stdout.fresh.includes("recommended for this computer"));
    assert.match(stdout.fresh, /1\. qwen3\.5:2b/);
    stdin.write("\u0003");
    assert.equal(await done, null);
  } finally {
    await ollama.close();
  }
});

test("localModelOptions: Ember sizes in size order, then the Qwen bases, then other models; the recommended one is marked", () => {
  const installed = [
    { name: "llama3.2:3b", size: 2 * GIB }, { name: "qwen3.5:2b", size: GIB }, { name: "ember:latest", size: 2 * GIB },
    { name: "qwen3.5:0.8b", size: GIB }, { name: "ember-mini", size: GIB }, { name: "nomic-embed-text", size: 1 },
  ];
  const pub = new Map([["ember-mini", fakeRel("ember-mini")], ["ember", fakeRel("ember")], ["ember-pro", fakeRel("ember-pro")]]);
  const opts = localModelOptions(installed, "ember", pub);
  assert.deepEqual(opts.map((o) => o.name), ["ember-mini", "ember", "ember-pro", "qwen3.5:0.8b", "qwen3.5:2b", "llama3.2:3b"]);
  assert.deepEqual(opts.filter((o) => o.recommended).map((o) => o.name), ["ember"]);
});
