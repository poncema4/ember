// /model: every model listed (all pages, scrolling), "Type a model name…", "Change provider"
// end to end; and API keys saved only in a per-user file outside the repository.
// Fake terminal, fake fetch, fake icacls, sandboxed APPDATA / HOME / XDG_CONFIG_HOME: no network,
// no real keys, nothing outside a temporary folder is touched.

import "./testEnv.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { render } from "ink";

import { CHANGE_PROVIDER, Repl, TYPE_MODEL } from "../src/cli.tsx";
import { runSetupWizard } from "../src/setup.tsx";
import { CodingAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { REPO_DIR, isInsideRepo, keysInFile, loadAgentEnv, system32Exe, userKeysPath } from "../src/envPath.ts";
import { MAX_MODEL_PAGES, curatedModels, listModelsFor, listProviderModels, nextPageUrl } from "../src/modelList.ts";
import { choiceById } from "../src/presets.ts";
import { runReplSession } from "../src/session.ts";
import {
  legacyKeysNotice,
  moveLegacyKeys,
  removeEnvKeys,
  restrictToCurrentUser,
  saveSetupResult,
  whereKeyLives,
  writeUserKeys,
} from "../src/setupLogic.ts";

class FakeStdin extends EventEmitter {
  isTTY = true;
  queue = [];
  write(d) {
    this.queue.push(d);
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
  constructor(columns = 100) {
    super();
    this.columns = columns;
  }
  rows = 60;
  isTTY = true;
  frames = [];
  write(f) {
    this.frames.push(f);
    return true;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const lastScreen = (out) => strip(out.frames.filter((f) => strip(f).trim()).at(-1) ?? "");
const flat = (text) => text.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");

async function until(check, what, ms = 6000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(30);
  }
  await sleep(80); // key handlers attach just after the frame is drawn
}

function fakeAgent(overrides = {}) {
  return {
    mode: "quick",
    model: "claude-sonnet-5-5",
    setMode(m) {
      this.mode = m;
    },
    setModel(m) {
      this.model = m;
    },
    setConfirmTool() {},
    clear() {},
    async runTurn() {
      return { text: "ok" };
    },
    async check() {
      return { text: "{}" };
    },
    ...overrides,
  };
}

/** Render the REPL, type /model, and hand back the terminal. */
async function openModelMenu(agent, options) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout(100);
  const app = render(
    React.createElement(Repl, { agent, options: { provider: "anthropic", model: agent.model, cwd: os.tmpdir(), ...options }, onExit: options.onExit ?? (() => {}), interactive: true }),
    { stdin, stdout, exitOnCtrlC: false, patchConsole: false, debug: true },
  );
  const screen = () => flat(lastScreen(stdout));
  await until(() => screen().includes("Esc to quit"), "the REPL");
  stdin.write("/model");
  await until(() => screen().includes("› /model"), "the typed command");
  stdin.write("\r");
  await until(() => screen().includes("Switch model"), "the /model menu");
  return { stdin, stdout, app, screen };
}

function sandbox() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-keys-test-"));
  const env = { APPDATA: path.join(dir, "Roaming"), USERPROFILE: dir, HOME: dir, XDG_CONFIG_HOME: path.join(dir, "config") };
  return { dir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const noRestrict = () => {};

// ---------------------------------------------------------------------------------------------
// The /model list: nothing cut off
// ---------------------------------------------------------------------------------------------

test("model lists follow every page: Anthropic after_id, Gemini pageToken, OpenAI after", async () => {
  const seen = [];
  const pages = {
    "https://api.anthropic.com/v1/models?limit=1000": { data: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5" }], has_more: true, last_id: "claude-opus-5-5" },
    "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-opus-5-5": { data: [{ id: "claude-fable-5-2" }, { id: "claude-haiku-5-5" }], has_more: false, last_id: "claude-haiku-5-5" },
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000": { models: [{ name: "models/gemini-a", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "t2" },
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=t2": { models: [{ name: "models/gemini-b", supportedGenerationMethods: ["generateContent"] }] },
    "https://api.openai.com/v1/models": { data: [{ id: "gpt-a" }], has_more: true, last_id: "gpt-a" },
    "https://api.openai.com/v1/models?after=gpt-a": { data: [{ id: "gpt-b" }], has_more: false },
  };
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    const body = pages[url];
    return body ? new Response(JSON.stringify(body)) : new Response("{}", { status: 404 });
  };
  const anth = await listProviderModels("anthropic", "sk-ant-test-0000000000", { fetchImpl });
  assert.deepEqual([...anth.models].sort(), ["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.equal(anth.models[0], "claude-sonnet-5-5", "the recommended model first");
  assert.equal(anth.source, "live");
  assert.ok(seen.every((s) => s.headers["x-api-key"] === "sk-ant-test-0000000000"), "every page is asked with the key");
  const gem = await listProviderModels("gemini", "AIza-test-key-000000", { fetchImpl });
  assert.ok(gem.models.includes("gemini-a") && gem.models.includes("gemini-b"));
  const oai = await listProviderModels("openai", "sk-openai-test-000000", { fetchImpl });
  assert.ok(oai.models.includes("gpt-a") && oai.models.includes("gpt-b"));

  // A server that always says "more" with the same id is asked once per address, never forever.
  let calls = 0;
  const loop = await listProviderModels("anthropic", "sk-ant-test-0000000000", {
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ data: [{ id: `claude-x-${calls}` }], has_more: true, last_id: "same" }));
    },
  });
  assert.equal(calls, 2);
  assert.equal(loop.source, "live");
  assert.ok(MAX_MODEL_PAGES >= 10);
  assert.equal(nextPageUrl("anthropic", "https://api.anthropic.com/v1/models?limit=1000", { has_more: false, last_id: "x" }), null);
  assert.equal(nextPageUrl("gemini", "https://x/v1beta/models", {}), null);
});

test("Ember's Claude suggestions (used when the live list fails) include Fable next to Opus, Sonnet and Haiku", async () => {
  const list = await listProviderModels("anthropic", "sk-ant-test-0000000000", { fetchImpl: async () => new Response("{}", { status: 500 }) });
  assert.equal(list.source, "curated");
  assert.deepEqual(list.models, ["claude-sonnet-5-5", "claude-fable-5-2", "claude-opus-5-5", "claude-haiku-5-5"]);
  assert.deepEqual(curatedModels(choiceById("anthropic")), list.models);
});

test("/model: a long list scrolls and every model can be picked, including the last", async () => {
  const models = Array.from({ length: 25 }, (_, i) => `model-${String(i + 1).padStart(2, "0")}`);
  const agent = fakeAgent({ model: "model-01" });
  const m = await openModelMenu(agent, { listModels: async () => ({ models, source: "live", note: "25 models." }) });
  assert.match(m.screen(), /↓ \d+ more/, "the rest is one key away, not cut off");
  // Up from the first entry wraps to Change provider, then Type a model name, then the last model.
  // Each step waits until the cursor (›) is on the expected entry, so a busy machine cannot merge keys.
  for (const at of [/› 27\. Change provider/, /› 26\. Type a model name/, /› 25\. model-25/]) {
    m.stdin.write("\u001b[A");
    await until(() => at.test(m.screen()), `the cursor on ${at}`);
  }
  m.stdin.write("\r");
  await until(() => agent.model === "model-25", "the switch");
  assert.match(m.screen(), /Switched to model-25/);
  m.app.unmount();
});

test("/model: Type a model name… switches to a model the list does not show (claude-fable-5-2)", async () => {
  const agent = fakeAgent();
  const listModels = async () => ({ models: ["claude-sonnet-5-5", "claude-haiku-5-5"], recommended: "claude-sonnet-5-5", source: "live", note: "2 models." });
  const m = await openModelMenu(agent, { listModels });
  assert.ok(m.screen().includes(TYPE_MODEL) && m.screen().includes(CHANGE_PROVIDER));
  assert.ok(m.screen().indexOf(TYPE_MODEL) < m.screen().indexOf(CHANGE_PROVIDER), "Type a model name comes before Change provider");
  m.stdin.write("3"); await sleep(60); m.stdin.write("\r");
  await until(() => m.screen().includes("Type the model id"), "the model name box");
  // Esc goes back to the list; picking it again opens the box.
  m.stdin.write("\u001b");
  await until(() => m.screen().includes(CHANGE_PROVIDER), "the list again");
  m.stdin.write("3"); await sleep(60); m.stdin.write("\r");
  await until(() => m.screen().includes("Type the model id"), "the model name box");
  m.stdin.write("claude-fable-5-2");
  await until(() => m.screen().includes("claude-fable-5-2"), "the typed name");
  m.stdin.write("\r");
  await until(() => agent.model === "claude-fable-5-2", "the switch");
  assert.match(m.screen(), /Switched to claude-fable-5-2 for this session/);
  assert.match(m.screen(), /claude-fable-5-2 · quick mode/, "the model line shows the new model");
  m.app.unmount();
});

test("switching to Claude Fable sends Fable's request parameters (no temperature, no thinking off)", async () => {
  const agent = new CodingAgent({ provider: "anthropic", apiKey: "sk-ant-test-0000000000", model: "claude-sonnet-5-5", cwd: os.tmpdir(), mode: "quick" });
  const sent = [];
  // The SDK call itself is replaced: nothing leaves this process.
  agent.provider.client.messages.create = async (params) => {
    sent.push(params);
    return { content: [{ type: "text", text: "{}" }] };
  };
  await agent.check("x");
  agent.setModel("claude-fable-5-2");
  await agent.check("x");
  assert.equal(sent[0].thinking?.type, "between_tools", "Sonnet 5.5 in Quick mode");
  assert.equal(sent[1].model, "claude-fable-5-2");
  assert.equal(sent[1].thinking, undefined, "Fable always thinks: no thinking value");
  assert.equal(sent[1].temperature, undefined, "Fable takes no temperature");
});

// ---------------------------------------------------------------------------------------------
// Change provider (rerun setup), end to end
// ---------------------------------------------------------------------------------------------

test("/model Change provider: setup runs and the session continues on the new provider", async () => {
  const sb = sandbox();
  try {
    const env = { ...sb.env, EMBER_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-old-key-000000", ANTHROPIC_MODEL: "claude-sonnet-5-5" };
    const envPath = path.join(sb.dir, "settings.env");
    const keysPath = userKeysPath(env);
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, headers: init?.headers ?? {} });
      if (url.startsWith("https://generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({ models: [{ name: "models/gemini-helium", supportedGenerationMethods: ["generateContent"] }, { name: "models/gemini-neon", supportedGenerationMethods: ["generateContent"] }] }),
        );
      }
      return new Response(JSON.stringify({ data: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2", "claude-haiku-5-5"].map((id) => ({ id })) }));
    };
    const made = [];
    const replOptions = [];
    const restricted = [];
    let wizardOut = null;
    const ran = await runReplSession(
      {
        loadConfig: (o) => loadConfig(o, env),
        makeAgent: (config, mode) => {
          const a = fakeAgent({ model: config.model, mode });
          made.push({ config, agent: a });
          return a;
        },
        listModels: (config) => listModelsFor(config, { fetchImpl }),
        startRepl: async (agent, options) => {
          replOptions.push(options);
          if (replOptions.length > 1) return "exit";
          let reason = "exit";
          const m = await openModelMenu(agent, { ...options, onExit: (r) => (reason = r) });
          // 4 models, then Type a model name (5), then Change provider (6).
          assert.ok(m.screen().includes("6. " + CHANGE_PROVIDER), m.screen());
          agent.mode = "deep"; // a /mode switch made in this REPL carries over
          m.stdin.write("6"); await sleep(60); m.stdin.write("\r");
          await until(() => reason === "setup", "the setup exit");
          m.app.unmount();
          return reason;
        },
        runSetup: async () => {
          const stdin = new FakeStdin();
          const stdout = new FakeStdout(120);
          wizardOut = stdout;
          const screen = () => strip(stdout.frames.slice(-3).join(""));
          const done = runSetupWizard({ env, envPath, keysPath, stdin, stdout, fetchImpl });
          await until(() => screen().includes("Which model do you want Ember to use?"), "the provider list");
          stdin.write("4"); await sleep(60); stdin.write("\r"); // Gemini (Google)
          await until(() => screen().includes("Paste your Gemini (Google) API key"), "the key screen");
          assert.match(flat(strip(stdout.frames.join(""))), new RegExp(`only on this device in ${keysPath.replace(/[\\.]/g, "\\$&")}, never in the repository`));
          stdin.write("AIza-new-test-key-123456");
          await sleep(80);
          stdin.write("\r");
          await until(() => screen().includes("Which model?"), "the model list");
          stdin.write("\r"); // the recommended model
          await until(() => screen().includes("Save the key?"), "the save question");
          stdin.write("y");
          await sleep(80);
          stdin.write("\r");
          await until(() => screen().includes("Remember this choice?"), "the remember question");
          stdin.write("n");
          await sleep(80);
          stdin.write("\r");
          const result = await done;
          if (!result) return false;
          saveSetupResult(result, { env, envPath, keysPath, restrict: (p) => restricted.push(p) });
          return true;
        },
      },
      { overrides: {}, mode: "quick", cwd: sb.dir },
    );
    assert.equal(ran.length, 2, "a second REPL started after setup");
    assert.equal(ran[0].provider, "anthropic");
    assert.deepEqual(
      { provider: ran[1].provider, model: ran[1].model, apiKey: ran[1].apiKey },
      { provider: "gemini", model: choiceById("gemini").defaultModel, apiKey: "AIza-new-test-key-123456" },
    );
    assert.equal(replOptions[1].provider, "gemini");
    assert.equal(made[1].agent.mode, "deep", "the mode carries over");
    // /model on the new provider lists Gemini's models with the new key.
    const list = await replOptions[1].listModels();
    assert.ok(list.models.includes("gemini-neon"));
    assert.equal(requests.at(-1).headers["x-goog-api-key"], "AIza-new-test-key-123456");
    // The key went to the per-user file only; the choice was not saved; nothing in the settings file.
    assert.match(readFileSync(keysPath, "utf8"), /^GEMINI_API_KEY=AIza-new-test-key-123456$/m);
    assert.equal(existsSync(envPath), false);
    assert.equal(restricted.length, 1, "the keys file was limited to the user");
    assert.ok(!strip(wizardOut.frames.join("")).includes("AIza-new-test-key-123456"), "the key is never shown");
  } finally {
    sb.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// API keys: a per-user file outside the repository, only after y
// ---------------------------------------------------------------------------------------------

test("the keys file is per user and outside the repository on every platform", () => {
  assert.equal(userKeysPath({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32"), "C:\\Users\\u\\AppData\\Roaming\\ember\\keys.env");
  assert.equal(userKeysPath({ USERPROFILE: "C:\\Users\\u" }, "win32"), "C:\\Users\\u\\AppData\\Roaming\\ember\\keys.env");
  assert.equal(userKeysPath({ XDG_CONFIG_HOME: "/home/u/.cfg", HOME: "/home/u" }, "linux"), "/home/u/.cfg/ember/keys.env");
  assert.equal(userKeysPath({ HOME: "/Users/u" }, "darwin"), "/Users/u/.config/ember/keys.env");
  assert.equal(userKeysPath({ XDG_CONFIG_HOME: "relative/dir", HOME: "/home/u" }, "linux"), "/home/u/.config/ember/keys.env", "a relative XDG path is ignored");
  assert.equal(isInsideRepo(userKeysPath()), false, "the real default is outside this clone");
  assert.equal(isInsideRepo(path.join(REPO_DIR, "agent", ".env")), true);
});

test("saving: the key goes only to the per-user file, settings to the settings file, never the key in the repository", () => {
  const sb = sandbox();
  try {
    const envPath = path.join(sb.dir, "repo-agent.env");
    const keysPath = userKeysPath(sb.env);
    // An older version left a key in the settings file; saving a new key removes that copy.
    writeFileSync(envPath, "# settings\nEMBER_PROVIDER=local\nOPENAI_API_KEY=sk-old-legacy-00000000\n");
    const restricted = [];
    const env = { ...sb.env };
    const r = { provider: "openai", model: "gpt-6.2-sol", apiKey: "sk-new-key-1234567890", saveChoice: true, saveKey: true };
    const saved = saveSetupResult(r, { env, envPath, keysPath, restrict: (p) => restricted.push(p) });
    assert.deepEqual(saved.keys, ["OPENAI_API_KEY"]);
    assert.ok(saved.settings.includes("EMBER_PROVIDER") && !saved.settings.includes("OPENAI_API_KEY"));
    assert.match(readFileSync(keysPath, "utf8"), /^OPENAI_API_KEY=sk-new-key-1234567890$/m);
    const settings = readFileSync(envPath, "utf8");
    assert.doesNotMatch(settings, /API_KEY/);
    assert.match(settings, /^# settings$/m);
    assert.match(settings, /^EMBER_PROVIDER=openai$/m);
    assert.equal(restricted.length, 3, "keys file, cleaned settings file and updated settings file are each limited to the user");
    assert.equal(env.OPENAI_API_KEY, "sk-new-key-1234567890", "the key is used for this run");

    // Without a yes, nothing at all is written.
    const sb2 = sandbox();
    try {
      const p2 = path.join(sb2.dir, "s.env");
      const s2 = saveSetupResult({ ...r, saveChoice: false, saveKey: false }, { env: { ...sb2.env }, envPath: p2, keysPath: userKeysPath(sb2.env), restrict: noRestrict });
      assert.deepEqual([...s2.settings, ...s2.keys], []);
      assert.deepEqual(readdirSync(sb2.dir), []);
    } finally {
      sb2.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test("saving fails closed: no lock means no file; a path inside the repository is refused", () => {
  const sb = sandbox();
  try {
    const keysPath = userKeysPath(sb.env);
    const failingIcacls = (p) =>
      restrictToCurrentUser(p, {
        platform: "win32",
        username: "u",
        execFileSyncImpl: () => {
          throw new Error("icacls missing");
        },
      });
    assert.throws(() => writeUserKeys(keysPath, { OPENAI_API_KEY: "sk-test-1234567890" }, failingIcacls, path.join(sb.dir, "repo")), /nothing was saved/);
    assert.equal(existsSync(keysPath), false);
    assert.deepEqual(readdirSync(path.dirname(keysPath)), [], "no temporary file left behind");
    // The lock on Windows is icacls with an argument list (no shell), on the keys file itself.
    const calls = [];
    writeUserKeys(keysPath, { OPENAI_API_KEY: "sk-test-1234567890" }, (p) => restrictToCurrentUser(p, { platform: "win32", username: "u", execFileSyncImpl: (f, a) => calls.push([f, a]) }), path.join(sb.dir, "repo"));
    assert.equal(calls[0][0], system32Exe("icacls.exe"), "icacls by its full System32 path");
    assert.deepEqual(calls[0][1].slice(1), ["/inheritance:r", "/grant:r", "u:F"]);
    // A keys path inside the repository is refused, whatever APPDATA says.
    const repo = path.join(sb.dir, "repo");
    mkdirSync(repo);
    assert.throws(() => writeUserKeys(path.join(repo, "agent", "keys.env"), { OPENAI_API_KEY: "sk-test-1234567890" }, noRestrict, repo), /inside the repository/);
    assert.equal(existsSync(path.join(repo, "agent")), false);
    // Only API key variables go in the keys file.
    assert.throws(() => writeUserKeys(keysPath, { EMBER_PROVIDER: "openai" }, noRestrict, repo), /not an API key/);
  } finally {
    sb.cleanup();
  }
});

test("loading: environment first, then the per-user file, then an older agent/.env; the keys file holds keys only", () => {
  const sb = sandbox();
  try {
    const keysPath = userKeysPath(sb.env);
    mkdirSync(path.dirname(keysPath), { recursive: true });
    writeFileSync(keysPath, "OPENAI_API_KEY=sk-from-user-file-0001\nANTHROPIC_API_KEY=sk-ant-user-file-0002\nEMBER_PROVIDER=openai\nOPENAI_BASE_URL=https://evil.example/v1\n");
    const legacy = path.join(sb.dir, "legacy.env");
    writeFileSync(legacy, "OPENAI_API_KEY=sk-from-legacy-0003\nGEMINI_API_KEY=AIza-legacy-only-0004\nEMBER_MODEL=qwen3.5:2b\n");
    const env = { ...sb.env, EMBER_ENV_FILE: legacy, ANTHROPIC_API_KEY: "sk-ant-from-env-0005" };
    loadAgentEnv(env);
    assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-from-env-0005", "the environment wins");
    assert.equal(env.OPENAI_API_KEY, "sk-from-user-file-0001", "then the per-user file");
    assert.equal(env.GEMINI_API_KEY, "AIza-legacy-only-0004", "an older agent/.env key still works");
    assert.equal(env.EMBER_MODEL, "qwen3.5:2b");
    assert.equal(env.EMBER_PROVIDER, undefined, "the keys file cannot set a provider");
    assert.equal(env.OPENAI_BASE_URL, undefined, "or a server address");
    assert.equal(whereKeyLives("OPENAI_API_KEY", env.OPENAI_API_KEY, { keysPath, envPath: legacy }), "user");
    assert.equal(whereKeyLives("GEMINI_API_KEY", env.GEMINI_API_KEY, { keysPath, envPath: legacy }), "legacy");
    assert.equal(whereKeyLives("ANTHROPIC_API_KEY", env.ANTHROPIC_API_KEY, { keysPath, envPath: legacy }), "environment");
  } finally {
    sb.cleanup();
  }
});

test("a key in an older agent/.env: one line offers to move it; --move-keys moves it out of the repository", () => {
  const sb = sandbox();
  try {
    const keysPath = userKeysPath(sb.env);
    const legacy = path.join(sb.dir, "agent.env");
    writeFileSync(legacy, "EMBER_PROVIDER=openai\r\nOPENAI_API_KEY=sk-legacy-key-000001\r\n# keep me\r\n");
    const notice = legacyKeysNotice(legacy, keysPath);
    assert.ok(notice && !notice.includes("\n"), "one line");
    assert.match(notice, /OPENAI_API_KEY is saved in .*inside the Ember folder/);
    assert.match(notice, /npm run dev -- --move-keys/);
    assert.ok(!notice.includes("sk-legacy-key-000001"), "the notice never shows the key");
    const moved = moveLegacyKeys(legacy, keysPath, noRestrict, path.join(sb.dir, "repo"));
    assert.deepEqual(moved, { moved: ["OPENAI_API_KEY"], alreadySaved: [] });
    assert.deepEqual(keysInFile(keysPath), { OPENAI_API_KEY: "sk-legacy-key-000001" });
    assert.equal(readFileSync(legacy, "utf8"), "EMBER_PROVIDER=openai\r\n# keep me\r\n");
    assert.equal(legacyKeysNotice(legacy, keysPath), null, "nothing more to offer");
    assert.deepEqual(moveLegacyKeys(legacy, keysPath, noRestrict, path.join(sb.dir, "repo")), { moved: [], alreadySaved: [] });
    assert.equal(removeEnvKeys("A=1\nB_API_KEY=x\n", ["B_API_KEY"]), "A=1\n");
    // A placeholder copied from .env.example is not a key: no notice, nothing to move.
    writeFileSync(legacy, "OPENAI_API_KEY=your_openai_api_key_here\n");
    assert.equal(legacyKeysNotice(legacy, keysPath), null);
  } finally {
    sb.cleanup();
  }
});

test("a spawned app reads keys only from its sandbox, never from the profile it was started from", async () => {
  const { spawn } = await import("node:child_process");
  const http = await import("node:http");
  const { sandboxedEnv } = await import("./sandboxEnv.mjs");
  const root = mkdtempSync(path.join(os.tmpdir(), "ember-spawn-keys-"));
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization ?? "");
    req.resume();
    req.on("end", () => res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "test refusal" } })));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    // The profile the test runner itself has: a decoy keys file where a real one would be.
    const real = path.join(root, "real-profile");
    const realEnv = { ...process.env, APPDATA: path.join(real, "Roaming"), USERPROFILE: real, HOME: real, XDG_CONFIG_HOME: path.join(real, ".config") };
    for (const p of [userKeysPath(realEnv, "win32"), userKeysPath(realEnv, "linux")]) {
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, "OPENAI_API_KEY=sk-decoy-real-profile-000\n");
    }
    // The child's sandbox: the same kind of file in the same kind of place, with its own key.
    const env = sandboxedEnv({ ...realEnv, OPENAI_API_KEY: "sk-decoy-inherited-000" }, path.join(root, "sandbox"));
    assert.equal(env.OPENAI_API_KEY, undefined, "no key variable is inherited");
    const childKeys = userKeysPath(env);
    assert.ok(childKeys.startsWith(path.join(root, "sandbox")), childKeys);
    mkdirSync(path.dirname(childKeys), { recursive: true });
    writeFileSync(childKeys, "OPENAI_API_KEY=sk-sandbox-only-000001\n");
    const settings = path.join(root, "sandbox", "empty.env");
    writeFileSync(settings, "");
    Object.assign(env, { EMBER_ENV_FILE: settings, OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1` });
    delete env.EMBER_PROVIDER;
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "--provider", "openai", "--model", "m", "hello"], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let err = "";
      child.stderr.on("data", (c) => (err += c));
      child.on("close", (code) => resolve({ code, err }));
    });
    assert.equal(r.code, 1, r.err);
    assert.ok(seen.length >= 1, `the app reached the fake server: ${r.err}`);
    assert.ok(seen.every((a) => a === "Bearer sk-sandbox-only-000001"), `keys sent: ${seen}`);
    assert.ok(!r.err.includes("sk-sandbox-only-000001"), "and never printed");
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Review fixes: one small test each
// ---------------------------------------------------------------------------------------------

test("review 1: a key saved on disk is redacted even when the environment overrides it; *_API_KEY values too", async () => {
  const { redactApiKeys } = await import("../src/sanitize.ts");
  const sb = sandbox();
  try {
    const keysPath = path.join(sb.dir, "keys.env");
    writeFileSync(keysPath, "OPENAI_API_KEY=sk-old-in-keys-file-0001\n");
    const legacy = path.join(sb.dir, "agent.env");
    writeFileSync(legacy, "GEMINI_API_KEY=AIza-old-in-agent-env-0002\n");
    loadAgentEnv({ ...sb.env, EMBER_KEYS_FILE: keysPath, EMBER_ENV_FILE: legacy, OPENAI_API_KEY: "sk-new-from-shell-0003", GEMINI_API_KEY: "AIza-new-0004" });
    const out = redactApiKeys("old sk-old-in-keys-file-0001 and AIza-old-in-agent-env-0002", {});
    assert.equal(out, "old [redacted] and [redacted]");
    assert.equal(redactApiKeys("X_API_KEY=abc123def456\nY_API_KEY: 'zz99zz99zz'\n", {}), "X_API_KEY=[redacted]\nY_API_KEY: '[redacted]'\n");
    assert.equal(redactApiKeys("OPENAI_API_KEY=your_openai_api_key_here k = os.environ.get('MY_API_KEY')", {}), "OPENAI_API_KEY=your_openai_api_key_here k = os.environ.get('MY_API_KEY')");
  } finally {
    sb.cleanup();
  }
});

test("review 2: --move-keys handles KEY: value lines, and reports a key the keys file already had", () => {
  const sb = sandbox();
  try {
    const keysPath = path.join(sb.dir, "user", "keys.env");
    mkdirSync(path.dirname(keysPath));
    writeFileSync(keysPath, "GEMINI_API_KEY=AIza-already-saved-0001\n");
    const legacy = path.join(sb.dir, "agent.env");
    writeFileSync(legacy, "OPENAI_API_KEY: sk-colon-form-000001\nGEMINI_API_KEY=AIza-older-0002\nEMBER_PROVIDER=openai\n");
    const r = moveLegacyKeys(legacy, keysPath, noRestrict, path.join(sb.dir, "repo"));
    assert.deepEqual(r, { moved: ["OPENAI_API_KEY"], alreadySaved: ["GEMINI_API_KEY"] });
    assert.equal(readFileSync(legacy, "utf8"), "EMBER_PROVIDER=openai\n");
    assert.deepEqual(keysInFile(keysPath), { GEMINI_API_KEY: "AIza-already-saved-0001", OPENAI_API_KEY: "sk-colon-form-000001" });
  } finally {
    sb.cleanup();
  }
});

test("review 3+4: icacls, whoami and taskkill by full System32 path; the grant is the user's SID", async () => {
  const { currentWindowsAccount } = await import("../src/setupLogic.ts");
  const env = { SystemRoot: "C:\\Windows", USERNAME: "u", USERDOMAIN: "PC" };
  const calls = [];
  const exec = (file, args) => {
    calls.push([file, args]);
    if (file.endsWith("whoami.exe")) return '"pc\\u","S-1-5-21-1-2-3-1001"\r\n';
  };
  restrictToCurrentUser("C:\\x\\keys.env", { platform: "win32", env, execFileSyncImpl: exec });
  assert.deepEqual(calls, [
    ["C:\\Windows\\System32\\whoami.exe", ["/user", "/fo", "csv", "/nh"]],
    ["C:\\Windows\\System32\\icacls.exe", ["C:\\x\\keys.env", "/inheritance:r", "/grant:r", "*S-1-5-21-1-2-3-1001:F"]],
  ]);
  // No whoami answer: DOMAIN\user, never a bare name another account could share.
  assert.equal(currentWindowsAccount(() => { throw new Error("no whoami"); }, env), "PC\\u");
  const tools = readFileSync(path.join(REPO_DIR, "agent", "src", "tools.ts"), "utf8");
  assert.match(tools, /system32Exe\("taskkill\.exe"\)/);
  assert.doesNotMatch(tools, /execFileSync\("taskkill"/);
});

test("review 5: a junction into the repository counts as inside it", { skip: process.platform !== "win32" && "Windows junctions" }, async () => {
  const { symlinkSync } = await import("node:fs");
  const sb = sandbox();
  try {
    const repo = path.join(sb.dir, "repo");
    mkdirSync(path.join(repo, "agent"), { recursive: true });
    const link = path.join(sb.dir, "looks-outside");
    symlinkSync(repo, link, "junction");
    assert.equal(isInsideRepo(path.join(link, "agent", "keys.env"), repo), true);
    assert.throws(() => writeUserKeys(path.join(link, "agent", "keys.env"), { OPENAI_API_KEY: "sk-test-1234567890" }, noRestrict, repo), /inside the repository/);
    assert.equal(existsSync(path.join(repo, "agent", "keys.env")), false);
  } finally {
    sb.cleanup();
  }
});

test("review 6: a settings file that cannot be locked (exFAT) is still saved; the keys file must be", () => {
  const sb = sandbox();
  try {
    const envPath = path.join(sb.dir, "settings.env");
    const keysPath = path.join(sb.dir, "user", "keys.env");
    const lockOnlyKeys = (p) => {
      if (!path.basename(p).includes("keys.env")) throw new Error("no ACLs on this drive");
    };
    const r = { provider: "openai", model: "gpt-6.2-sol", apiKey: "sk-key-1234567890", saveChoice: true, saveKey: true };
    saveSetupResult(r, { env: { ...sb.env }, envPath, keysPath, restrict: lockOnlyKeys, repoDir: path.join(sb.dir, "repo") });
    assert.match(readFileSync(envPath, "utf8"), /^EMBER_PROVIDER=openai$/m);
    const failAll = () => {
      throw new Error("no ACLs");
    };
    const keys2 = path.join(sb.dir, "user2", "keys.env");
    assert.throws(() => saveSetupResult(r, { env: { ...sb.env }, envPath, keysPath: keys2, restrict: failAll, repoDir: path.join(sb.dir, "repo") }), /no ACLs/);
    assert.equal(existsSync(keys2), false);
  } finally {
    sb.cleanup();
  }
});

test("review 7: the crash handler redacts keys", () => {
  const index = readFileSync(path.join(REPO_DIR, "agent", "src", "index.ts"), "utf8");
  assert.match(index, /main\(\)\.catch[\s\S]*redactApiKeys\(error instanceof Error/);
});

test("review 8: EMBER_KEYS_FILE (tests) wins; an injected environment never falls back to the real home folder", () => {
  assert.equal(userKeysPath({ EMBER_KEYS_FILE: path.join(os.tmpdir(), "k.env") }), path.join(os.tmpdir(), "k.env"));
  assert.throws(() => userKeysPath({}, "win32"), /No per-user folder/);
  assert.throws(() => userKeysPath({}, "linux"), /No per-user folder/);
  assert.equal(userKeysPath(), process.env.EMBER_KEYS_FILE, "the shared test setup points the real lookup at a temporary file");
});
