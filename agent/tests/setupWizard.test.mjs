// The setup screens, driven with fake keystrokes in a fake terminal, plus the no-terminal start.
// Ollama is a fake node:http server; hosted key checks use a fake fetch. No real network.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";

register();
const { runSetupWizard } = await import("../src/setup.tsx");

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
  columns = 120;
  rows = 40;
  isTTY = true;
  frames = [];
  write(frame) {
    this.frames.push(frame);
    return true;
  }
  get last() {
    return this.frames.at(-1) ?? "";
  }
  get all() {
    return this.frames.join("");
  }
  // Output written since the last key press, so a wait never matches an older screen.
  mark = 0;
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
  // A screen's key handlers attach just after its first frame is drawn; give them a moment.
  await new Promise((r) => setTimeout(r, 80));
}

let currentStdout = null;
const press = async (stdin, keys) => {
  if (currentStdout) currentStdout.mark = currentStdout.frames.length;
  stdin.write(keys);
  await new Promise((r) => setTimeout(r, 60));
};

async function fakeOllama({ tags = [] } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === "/api/version") return res.end(JSON.stringify({ version: "0.12.0" }));
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: tags.map((name) => ({ name, size: 1 })) }));
      if (req.url === "/api/pull") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ status: "pulling abc", total: 100, completed: 40 })}\n`);
        setTimeout(() => res.end(`${JSON.stringify({ status: "success" })}\n`), 50);
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    pulls: () => requests.filter((r) => r === "POST /api/pull").length,
    close: () => new Promise((r) => server.close(r)),
  };
}

function start(env, extra = {}) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  currentStdout = stdout;
  const done = runSetupWizard({ env, envPath: "/tmp/not-written/.env", stdin, stdout, ...extra });
  return { stdin, stdout, done };
}

test("wizard, local: model not installed, answering no never downloads", async () => {
  const ollama = await fakeOllama();
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base });
    await waitFor(stdout, "Which model do you want Ember to use?");
    await press(stdin, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, "\r"); // qwen3.5:2b, not installed
    await waitFor(stdout, "Download qwen3.5:2b (about 2.7 GB)?");
    await press(stdin, "n");
    await waitFor(stdout, "Not downloaded. Pick another model.");
    await press(stdin, "1");
    await waitFor(stdout, "Download qwen3.5:2b");
    await press(stdin, "\r"); // Enter is no too
    await waitFor(stdout, "Not downloaded.");
    stdin.write("\u0003"); // Ctrl+C quits setup
    assert.equal(await done, null);
    assert.equal(ollama.pulls(), 0, "no download without a yes");
  } finally {
    await ollama.close();
  }
});

test("wizard, local: yes downloads with progress, then asks before saving", async () => {
  const ollama = await fakeOllama();
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base });
    await waitFor(stdout, "Which model do you want Ember to use?");
    await press(stdin, "\r"); // Local is the default
    await waitFor(stdout, "Which local model?");
    await press(stdin, "\r");
    await waitFor(stdout, "Download qwen3.5:2b");
    await press(stdin, "y");
    await waitFor(stdout, "Remember this choice?");
    assert.equal(ollama.pulls(), 1);
    assert.match(stdout.all, /40%/);
    await press(stdin, "n");
    assert.deepEqual(await done, { provider: "local", model: "qwen3.5:2b", saveChoice: false, saveKey: false });
  } finally {
    await ollama.close();
  }
});

test("wizard, local: an installed model is used without any download question", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b", "llama3.2:3b"] });
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base });
    await waitFor(stdout, "Which model do you want Ember to use?");
    await press(stdin, "1");
    await waitFor(stdout, "llama3.2:3b");
    await press(stdin, "2");
    await waitFor(stdout, "Remember this choice?");
    await press(stdin, "y");
    assert.deepEqual(await done, { provider: "local", model: "llama3.2:3b", saveChoice: true, saveKey: false });
    assert.equal(ollama.pulls(), 0);
    assert.ok(!stdout.all.includes("Download"), "no download prompt for an installed model");
  } finally {
    await ollama.close();
  }
});

test("wizard, Ollama down: explains how to install it and offers a retry", async () => {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${s.address().port}`;
  await new Promise((r) => s.close(r));
  const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: base });
  await waitFor(stdout, "Which model do you want Ember to use?");
  await press(stdin, "1");
  await waitFor(stdout, "Ollama is not running");
  assert.match(stdout.all, /ollama\.com\/download/);
  stdin.write("\u0003");
  assert.equal(await done, null);
});

test("wizard, hosted: bad key is re-asked, good key masked, then model and save questions", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, key: init.headers["x-api-key"] });
    return new Response("{}", { status: init.headers["x-api-key"] === "sk-ant-good-key-9876" ? 200 : 401 });
  };
  const { stdin, stdout, done } = start({}, { fetchImpl });
  await waitFor(stdout, "Which model do you want Ember to use?");
  await press(stdin, "3");
  await waitFor(stdout, "Paste your Anthropic / Claude API key");
  await press(stdin, "sk-ant-wrong-key-0000");
  await press(stdin, "\r");
  await waitFor(stdout, "not accepted (HTTP 401)");
  await press(stdin, "sk-ant-good-key-9876");
  await press(stdin, "\r");
  await waitFor(stdout, "Key accepted.");
  await press(stdin, "\r"); // default model
  await waitFor(stdout, "Save the key?");
  assert.match(stdout.all, /9876/);
  await press(stdin, "y");
  await waitFor(stdout, "Remember this choice?");
  await press(stdin, "y");
  assert.deepEqual(await done, {
    provider: "anthropic",
    model: "claude-sonnet-4-20250514",
    apiKey: "sk-ant-good-key-9876",
    saveChoice: true,
    saveKey: true,
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.url.startsWith("https://api.anthropic.com/v1/models")));
  assert.ok(!stdout.all.includes("sk-ant-good"), "the key is never shown in full");
  assert.ok(!stdout.all.includes("sk-ant-wrong"), "not even a wrong one");
});

test("no terminal and nothing configured: a clear error, no prompt, nothing written", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-notty-"));
  try {
    const envFile = path.join(dir, ".env");
    const env = { ...process.env, EMBER_ENV_FILE: envFile, OLLAMA_BASE_URL: "http://127.0.0.1:9" };
    delete env.EMBER_PROVIDER;
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "hello"], {
      cwd: AGENT_DIR,
      env,
      input: "",
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /not set up yet/);
    assert.match(r.stderr, /--provider/);
    assert.equal(existsSync(envFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
