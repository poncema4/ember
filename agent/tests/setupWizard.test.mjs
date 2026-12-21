// The setup screens, driven with fake keystrokes in a fake terminal, plus the no-terminal start.
// Ollama is a fake node:http server; hosted key checks use a fake fetch. No real network.

import "./testEnv.mjs";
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
import { sandboxedEnv } from "./sandboxEnv.mjs";

register();
const { runSetupWizard, YES_NO_GUARD_MS } = await import("../src/setup.tsx");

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

// A number moves the list cursor; Enter picks.
const pick = async (stdin, number) => {
  await press(stdin, number);
  await press(stdin, "\r");
};

// A y/N question is a one-letter input: type the letter, then Enter confirms it.
const answer = async (stdin, letter) => {
  await press(stdin, letter);
  await press(stdin, "\r");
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
    await pick(stdin, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, "\r"); // qwen3.5:2b, not installed
    await waitFor(stdout, "Download qwen3.5:2b (about 2.7 GB)?");
    await answer(stdin, "n");
    await waitFor(stdout, "Not downloaded. Pick another model.");
    await pick(stdin, "1");
    await waitFor(stdout, "Download qwen3.5:2b");
    await new Promise((r) => setTimeout(r, YES_NO_GUARD_MS)); // a bare Enter counts once the question has been up a moment
    await press(stdin, "\r"); // Enter is no too
    await waitFor(stdout, "Not downloaded.");
    stdin.write("\u0003"); // Ctrl+C quits setup
    assert.equal(await done, null);
    assert.equal(ollama.pulls(), 0, "no download without a yes");
  } finally {
    await ollama.close();
  }
});

test("wizard, lists: a number only moves the cursor, and a stray Enter cannot answer the next y/N question", async () => {
  const ollama = await fakeOllama({ tags: ["qwen3.5:2b", "llama3.2:3b"] });
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base });
    await waitFor(stdout, "Which model do you want Ember to use?");
    await press(stdin, "1");
    assert.ok(!stdout.fresh.includes("Which local model?"), "a number alone does not pick");
    await press(stdin, "\r");
    await waitFor(stdout, "llama3.2:3b");
    await press(stdin, "2"); // moves to llama3.2:3b
    await press(stdin, "\r"); // picks it: "Remember this choice?" appears
    await press(stdin, "\r"); // a second, stray Enter right away: ignored, not "no"
    await new Promise((r) => setTimeout(r, YES_NO_GUARD_MS));
    assert.match(stdout.all, /Remember this choice\?/);
    await answer(stdin, "y");
    assert.deepEqual(await done, { provider: "local", model: "llama3.2:3b", saveChoice: true, saveKey: false });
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
    await answer(stdin, "y");
    await waitFor(stdout, "Remember this choice?");
    assert.equal(ollama.pulls(), 1);
    assert.match(stdout.all, /40%/);
    await answer(stdin, "n");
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
    await pick(stdin, "1");
    await waitFor(stdout, "llama3.2:3b");
    await pick(stdin, "2");
    await waitFor(stdout, "Remember this choice?");
    await answer(stdin, "y");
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
  await pick(stdin, "1");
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
  await pick(stdin, "2");
  await waitFor(stdout, "Paste your Anthropic (Claude) API key");
  await press(stdin, "sk-ant-wrong-key-0000");
  await press(stdin, "\r");
  await waitFor(stdout, "not accepted (HTTP 401)");
  await press(stdin, "sk-ant-good-key-9876");
  await press(stdin, "\r");
  await waitFor(stdout, "Key accepted by api.anthropic.com.");
  await press(stdin, "\r"); // default model
  await waitFor(stdout, "Save the key?");
  assert.match(stdout.all, /9876/);
  await answer(stdin, "y");
  await waitFor(stdout, "Remember this choice?");
  assert.match(stdout.fresh, /Save the key\? answered y/);
  await answer(stdin, "y");
  assert.deepEqual(await done, {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    apiKey: "sk-ant-good-key-9876",
    saveChoice: true,
    saveKey: true,
  });
  assert.equal(calls.length, 3, "two key checks, then the model list");
  assert.ok(calls.every((c) => c.url.startsWith("https://api.anthropic.com/v1/models")));
  assert.equal(calls[2].key, "sk-ant-good-key-9876", "the list is asked with the accepted key");
  assert.ok(!stdout.all.includes("sk-ant-good"), "the key is never shown in full");
  assert.ok(!stdout.all.includes("sk-ant-wrong"), "not even a wrong one");
});

test("no terminal and nothing configured: a clear error, no prompt, nothing written", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-notty-"));
  try {
    const envFile = path.join(dir, ".env");
    const env = { ...sandboxedEnv(process.env, dir), EMBER_ENV_FILE: envFile, OLLAMA_BASE_URL: "http://127.0.0.1:9" };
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

test("wizard, local: any key other than y at the download question answers no", async () => {
  const ollama = await fakeOllama();
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base });
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, "\r");
    await waitFor(stdout, "Download qwen3.5:2b");
    await answer(stdin, "x");
    await waitFor(stdout, "Not downloaded. Pick another model.");
    stdin.write("\u0003");
    assert.equal(await done, null);
    assert.equal(ollama.pulls(), 0);
  } finally {
    await ollama.close();
  }
});

test("wizard, other server: a bad address shows an error; a local server needs no key", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    return new Response("{}", { status: 200 });
  };
  const { stdin, stdout, done } = start({ OPENAI_API_KEY: "sk-saved-key-for-openai-0001" }, { fetchImpl });
  await waitFor(stdout, "Which model do you want Ember to use?");
  await pick(stdin, "0"); // the 10th entry, "Other OpenAI-compatible server"
  await waitFor(stdout, "Which server?");
  await press(stdin, "not a url");
  await press(stdin, "\r");
  await waitFor(stdout, "isn't a valid address");
  await press(stdin, "http://api.example.com/v1");
  await press(stdin, "\r");
  await waitFor(stdout, "Use https://");
  await press(stdin, "http://localhost:1234/v1");
  await press(stdin, "\r");
  await waitFor(stdout, "a key is optional");
  // The saved OpenAI key is not offered for a different server.
  assert.ok(!stdout.fresh.includes("Press Enter to use the key"), "saved key not offered for another server");
  await press(stdin, "\r");
  await waitFor(stdout, "No key needed for a local server.");
  assert.ok(!stdout.fresh.includes("Key accepted."));
  stdin.write("\u0003");
  assert.equal(await done, null);
  // The key check and the model list: both keyless.
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.auth === undefined), "the saved key was never sent to the other server");
});

test("wizard, hosted: a pasted key with a line break is refused and never shown", async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return new Response("{}", { status: 200 });
  };
  const { stdin, stdout, done } = start({}, { fetchImpl });
  await waitFor(stdout, "Which model do you want Ember to use?");
  await pick(stdin, "2");
  await waitFor(stdout, "Paste your Anthropic (Claude) API key");
  await press(stdin, "sk-line1 line2-0000");
  await press(stdin, "\r");
  await waitFor(stdout, "doesn't look like an API key");
  stdin.write("\u0003");
  assert.equal(await done, null);
  assert.equal(called, 0);
  assert.ok(!stdout.all.includes("line2-0000") && !stdout.all.includes("sk-line1"));
});

test("no terminal with --setup: says setup needs a terminal, not 'not set up yet'", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-notty-"));
  try {
    const envFile = path.join(dir, ".env");
    const env = { ...sandboxedEnv(process.env, dir), EMBER_ENV_FILE: envFile, EMBER_PROVIDER: "local" };
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--setup"], {
      cwd: AGENT_DIR,
      env,
      input: "",
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /needs an interactive terminal/);
    assert.doesNotMatch(r.stderr, /not set up yet/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wizard, y/N: the typed letter shows before Enter, Backspace changes it, the answer stays visible", async () => {
  const ollama = await fakeOllama();
  try {
    const { stdin, stdout, done } = start({ OLLAMA_BASE_URL: ollama.base });
    await waitFor(stdout, "Which model do you want Ember to use?");
    await pick(stdin, "1");
    await waitFor(stdout, "Which local model?");
    await press(stdin, "\r");
    await waitFor(stdout, "Download qwen3.5:2b");
    await press(stdin, "y");
    await waitFor(stdout, "[y/N] y");
    assert.equal(ollama.pulls(), 0, "a letter alone does not answer");
    await press(stdin, "\x7f"); // Backspace
    await new Promise((r) => setTimeout(r, 80));
    assert.doesNotMatch(stdout.last.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), /\[y\/N\] y/);
    await press(stdin, "n");
    await waitFor(stdout, "[y/N] n");
    await press(stdin, "\r");
    await waitFor(stdout, "Not downloaded. Pick another model.");
    assert.match(stdout.fresh, /Download qwen3\.5:2b \(about 2\.7 GB\)\? answered n/);
    stdin.write("\u0003");
    assert.equal(await done, null);
    assert.equal(ollama.pulls(), 0);
  } finally {
    await ollama.close();
  }
});

test("wizard, Kimi preset: no URL to type, its own key variable, Moonshot's address", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    return new Response("{}", { status: 200 });
  };
  // A saved OpenAI key must never be offered to (or sent to) Moonshot.
  const { stdin, stdout, done } = start({ OPENAI_API_KEY: "sk-saved-key-for-openai-0001" }, { fetchImpl });
  await waitFor(stdout, "Which model do you want Ember to use?");
  await pick(stdin, "6");
  await waitFor(stdout, "Paste your Kimi (Moonshot AI) API key");
  assert.match(stdout.fresh, /Ember reads it from MOONSHOT_API_KEY\./);
  assert.ok(!stdout.fresh.includes("Press Enter to use the key"));
  await press(stdin, "sk-moonshot-test-key-4242");
  await press(stdin, "\r");
  await waitFor(stdout, "Key accepted by ");
  assert.match(stdout.fresh, /kimi-k3\.1-pro/);
  await press(stdin, "\r"); // the default model
  await waitFor(stdout, "Save the key?");
  assert.match(stdout.fresh, /as MOONSHOT_API_KEY/);
  await answer(stdin, "n");
  await waitFor(stdout, "Remember this choice?");
  await answer(stdin, "y");
  assert.deepEqual(await done, {
    provider: "openai",
    model: "kimi-k3.1-pro",
    apiKey: "sk-moonshot-test-key-4242",
    baseURL: "https://api.moonshot.ai/v1",
    preset: "kimi",
    saveChoice: true,
    saveKey: false,
  });
  // The key check, then the model list, both on Moonshot's own server with the Kimi key.
  const call = { url: "https://api.moonshot.ai/v1/models", auth: "Bearer sk-moonshot-test-key-4242" };
  assert.deepEqual(calls, [call, call]);
});

test("wizard, provider list: Local first, cloud presets alphabetical, Other last", async () => {
  const { stdin, stdout, done } = start({});
  await waitFor(stdout, "Which model do you want Ember to use?");
  const screen = stdout.all.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const order = [
    "Local model with Ollama",
    "Anthropic (Claude)",
    "DeepSeek",
    "Gemini (Google)",
    "Groq",
    "Kimi (Moonshot AI)",
    "OpenAI (ChatGPT)",
    "OpenRouter",
    "Qwen (Alibaba Cloud Model Studio)",
    "Other OpenAI-compatible server",
  ];
  const at = order.map((label) => screen.indexOf(label));
  assert.ok(at.every((i) => i >= 0), `all listed: ${at}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, "in this order");
  // No line wider than the 120-column fake terminal (nothing wraps into the next entry).
  for (const line of screen.split("\n")) assert.ok(line.length <= 120, `too wide: ${line}`);
  stdin.write("\u0003");
  assert.equal(await done, null);
});
