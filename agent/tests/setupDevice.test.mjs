// Setup's device-aware model list: the recommended Ember size first, other sizes labelled, and a
// clear message when an Ember size can't be downloaded yet. Ollama is a fake node:http server and
// the device is a fake; nothing touches the real Ollama on 11434.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { register } from "tsx/esm/api";

import {
  EMBER_NOT_PUBLISHED_MESSAGE,
  localModelOptions,
  localOptionNote,
  pullFailureMessage,
} from "../src/setupLogic.ts";

register();
const { runSetupWizard } = await import("../src/setup.tsx");

const GIB = 1024 ** 3;
const fakeDevice = (gb, gpus = []) => ({ totalRamBytes: Math.round(gb * GIB * 0.98), freeRamBytes: 4 * GIB, cpuCores: 8, gpus });

test("localModelOptions with a recommendation: that Ember size first, then the others", () => {
  const opts = localModelOptions(
    [
      { name: "qwen3.5:2b", size: 1 },
      { name: "nomic-embed-text:latest", size: 1 },
      { name: "llama3.2:3b", size: 1 },
    ],
    "ember-pro",
  );
  assert.deepEqual(
    opts.map((o) => [o.name, o.installed]),
    [
      ["ember-pro", false],
      ["ember-mini", false],
      ["ember", false],
      ["ember-max", false],
      ["qwen3.5:2b", true],
      ["llama3.2:3b", true],
    ],
  );
  assert.match(opts[0].note, /^recommended for this computer, 4B$/);
  assert.equal(localOptionNote(opts[0]), "recommended for this computer, 4B, not installed: download about 3 GB?");
  assert.equal(localOptionNote(opts[1]), "Ember 0.8B, not installed: download about 1 GB?");
  assert.equal(localOptionNote(opts[4]), "installed, base model");
});

test("localModelOptions: an installed Ember size is marked installed (ember:latest counts as ember)", () => {
  const opts = localModelOptions([{ name: "ember:latest", size: 2 * GIB }], "ember");
  assert.equal(opts[0].name, "ember");
  assert.equal(opts[0].installed, true);
  assert.equal(localOptionNote(opts[0]), "installed, recommended for this computer, 2B");
  assert.equal(opts.filter((o) => o.name.startsWith("ember")).length, 4, "no duplicate for ember:latest");
});

test("pullFailureMessage: Ember sizes say 'not available yet', others show the error", () => {
  assert.equal(pullFailureMessage("ember-max", new Error("file does not exist")), EMBER_NOT_PUBLISHED_MESSAGE);
  assert.equal(pullFailureMessage("ember", new Error("x")), EMBER_NOT_PUBLISHED_MESSAGE);
  assert.match(EMBER_NOT_PUBLISHED_MESSAGE, /this Ember size isn't available to download yet/i);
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

function start(env, detectDevice) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const done = runSetupWizard({ env, envPath: "/tmp/not-written/.env", stdin, stdout, detectDevice });
  return { stdin, stdout, done };
}

test("wizard: shows the device summary and lists the recommended Ember size first", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b"] });
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(16));
    await waitFor(stdout, "Which model do you want Ember to use?");
    await press(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    const screen = stdout.fresh.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    assert.match(screen, /16 GB RAM, no NVIDIA GPU -> ember \(2B\)/);
    const first = screen.indexOf("1. ember ");
    assert.ok(first >= 0, "item 1 is ember");
    assert.match(screen.slice(first, first + 200), /recommended for this computer/);
    assert.ok(screen.indexOf("2. ember-mini") > first);
    assert.ok(screen.indexOf("qwen3.5:2b") > screen.indexOf("ember-max"), "other models come after the Ember sizes");
    assert.match(screen, /not installed: download about 2 GB\?/);
    stdin.write("\u0003");
    assert.equal(await done, null);
    assert.deepEqual(ollama.pulls, [], "nothing downloads without a yes");
  } finally {
    await ollama.close();
  }
});

test("wizard: an Ember size that can't be downloaded yet gives a clear message and the list again", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b"] });
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base }, async () => fakeDevice(64));
    await waitFor(stdout, "Which model do you want Ember to use?");
    await press(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, stdout, "\r"); // the recommended size, ember-max
    await waitFor(stdout, "Download ember-max (about 6 GB)?");
    await press(stdin, stdout, "n");
    await waitFor(stdout, "Not downloaded. Pick another model.");
    assert.deepEqual(ollama.pulls, [], "no means no download");
    await press(stdin, stdout, "1");
    await waitFor(stdout, "Download ember-max");
    await press(stdin, stdout, "y");
    await waitFor(stdout, "isn't available to download yet");
    assert.match(stdout.fresh, /Which local model\?/);
    assert.deepEqual(ollama.pulls, ["ember-max"]);
    // The base model still works from the same list.
    await press(stdin, stdout, "5");
    await waitFor(stdout, "Remember this choice?");
    await press(stdin, stdout, "n");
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
    await press(stdin, stdout, "1");
    await waitFor(stdout, "Which local model?");
    assert.ok(!stdout.fresh.includes("recommended for this computer"));
    assert.match(stdout.fresh, /1\. qwen3\.5:2b/);
    stdin.write("\u0003");
    assert.equal(await done, null);
  } finally {
    await ollama.close();
  }
});
