// Commands, the thinking status, /model switching and API-key safety. Fake terminal, fake agent,
// injected fetch and exec: no real keys, no network, no real icacls.

import "./testEnv.mjs";
import { system32Exe } from "../src/envPath.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { render } from "ink";

import { CHANGE_PROVIDER, INPUT_PLACEHOLDER, Repl, ThinkingStatus, finishedLine } from "../src/cli.tsx";
import { COMMAND_DOCS, HELP_GROUPS, commandDoc } from "../src/helpGuide.ts";
import { curatedModels, isChatModel, listModelsFor, listProviderModels, orderModels, parseModelIds } from "../src/modelList.ts";
import { choiceById } from "../src/presets.ts";
import { apiKeyValues, redactApiKeys } from "../src/sanitize.ts";
import { keySource, providerReason, restrictToCurrentUser, validateApiKey, writeEnvUpdates } from "../src/setupLogic.ts";
import { ASCII_FRAMES, STAR_FRAMES, THINKING_VERBS, doneGlyph, formatElapsed, nextVerb, spinnerFrames } from "../src/thinking.ts";
import { executeTool } from "../src/tools.ts";
import { redactError } from "../src/agent.ts";
import { displayWidth } from "../src/textLayout.ts";

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
  constructor(columns) {
    super();
    this.columns = columns;
  }
  rows = 80;
  isTTY = true;
  frames = [];
  write(f) {
    this.frames.push(f);
    return true;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const lastScreen = (out) => strip(out.frames.filter((f) => strip(f).trim()).at(-1) ?? "").split("\n");
const flat = (screen) => screen.join("\n").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");

const VERDICT = JSON.stringify({ verdict: "safe", findings: [] });

function fakeAgent(overrides = {}) {
  return {
    mode: "quick",
    model: "claude-sonnet-5-5",
    runs: 0,
    setMode() {},
    setModel(m) {
      this.model = m;
    },
    setConfirmTool() {},
    clear() {},
    async runTurn() {
      this.runs++;
      return { text: "ok" };
    },
    async check() {
      return { text: VERDICT };
    },
    ...overrides,
  };
}

// Render the REPL, type each line (Enter after it), and hand back the screen and the app.
async function session(columns, agent, lines, options = {}) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout(columns);
  const cwd = options.cwd ?? os.tmpdir();
  const app = render(
    React.createElement(Repl, {
      agent,
      options: { provider: "anthropic", model: agent.model ?? "m", cwd, ...options },
      onExit: options.onExit ?? (() => {}),
      interactive: true,
    }),
    { stdin, stdout, exitOnCtrlC: false, patchConsole: false, debug: true },
  );
  await sleep(80);
  const screen = () => lastScreen(stdout);
  for (const line of lines) {
    stdin.write(line);
    // Enter only once the typed text shows in the input box: on a busy machine the two could
    // otherwise be read together, and Enter would submit the box before the text is in it.
    const start = Date.now();
    const typed = `› ${line.slice(0, 24)}`;
    while (!screen().some((l) => l.startsWith(" │") && l.includes(typed)) && Date.now() - start < 3000) await sleep(20);
    await sleep(60); // the input's key handler updates just after the frame is drawn
    stdin.write("\r");
    await sleep(220);
  }
  return { stdin, stdout, app, screen };
}

// Wait (up to 6 s) until the screen matches: a busy test machine must not make a test fail.
async function waitScreen(s, test, ms = 6000) {
  const ok = typeof test === "function" ? test : (text) => test.test(text);
  const start = Date.now();
  while (!ok(flat(s.screen()))) {
    if (Date.now() - start > ms) return false;
    await sleep(40);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// /help and /guide cover every command the REPL handles
// ---------------------------------------------------------------------------------------------

test("every command handled in cli.tsx is in /help and has a /guide page with both parts", () => {
  const source = readFileSync(path.join(AGENT_DIR, "src", "cli.tsx"), "utf8");
  const handled = [...source.matchAll(/case "(\/[a-z-]+)":/g)].map((m) => m[1]);
  assert.ok(handled.length >= 13, `found ${handled.length} commands`);
  const listed = new Set(HELP_GROUPS.flatMap((g) => g.commands));
  for (const name of new Set(handled)) {
    assert.ok(listed.has(name), `${name} is handled but not in /help`);
    const doc = commandDoc(name);
    assert.ok(doc, `${name} has a /guide entry`);
    for (const k of ["what", "when", "args", "example", "answer"]) assert.ok(doc[k], `${name} has ${k}`);
    assert.ok(doc.how.length > 0, `${name} has a "How it works" part`);
  }
  // And nothing is listed that the REPL does not handle.
  for (const name of listed) assert.ok(handled.includes(name), `${name} is in /help but not handled`);
  assert.equal(COMMAND_DOCS.length, listed.size);
  assert.equal(commandDoc("/ask"), null, "there is no /ask command");
});

test("/guide alone lists the commands; /guide check and /guide /check give the in-depth page; /help check is a quiet alias", async () => {
  const agent = fakeAgent();
  const list = await session(100, agent, ["/guide"]);
  await waitScreen(list, /Type \/guide <command>/);
  const listText = flat(list.screen());
  list.app.unmount();
  assert.match(listText, /Ember guides/);
  assert.match(listText, /Type \/guide <command> for the in-depth guide/);
  for (const d of COMMAND_DOCS) assert.ok(listText.includes(d.syntax), `${d.syntax} in /guide`);

  for (const typed of ["/guide check", "/guide /check", "/help check"]) {
    const s = await session(100, agent, [typed]);
    await waitScreen(s, /How it works/);
    const text = flat(s.screen());
    s.app.unmount();
    for (const part of ["In plain words", "How it works", "What it does", "Example", "Answer", "Do not call tools", "60,000 characters"]) {
      assert.ok(text.includes(part), `${typed} shows ${part}`);
    }
  }
  const cfg = await session(100, agent, ["/guide check-config"]);
  await waitScreen(cfg, /How it works/);
  assert.match(flat(cfg.screen()), /never sent/);
  cfg.app.unmount();
  assert.equal(agent.runs, 0, "no model call for help");
});

test("the input placeholder is a plain hint with no /ask", async () => {
  assert.equal(INPUT_PLACEHOLDER, "Type a question, or /check <text>, /review <path>, /help");
  const s = await session(80, fakeAgent(), []);
  assert.ok(s.screen().some((l) => l.includes(INPUT_PLACEHOLDER)), s.screen().join("\n"));
  s.app.unmount();
  assert.ok(!/\/ask/.test(readFileSync(path.join(AGENT_DIR, "src", "cli.tsx"), "utf8")));
});

// ---------------------------------------------------------------------------------------------
// Thinking status
// ---------------------------------------------------------------------------------------------

test("thinking verbs: 200+ unique, never the same twice in a row", () => {
  assert.ok(THINKING_VERBS.length >= 200, `${THINKING_VERBS.length} verbs`);
  assert.equal(new Set(THINKING_VERBS).size, THINKING_VERBS.length, "no duplicates");
  let prev = null;
  for (let i = 0; i < 2000; i++) {
    const v = nextVerb(prev);
    assert.notEqual(v, prev);
    prev = v;
  }
  // Even a random source stuck on one value moves on.
  assert.notEqual(nextVerb(THINKING_VERBS[0], () => 0), THINKING_VERBS[0]);
});

test("elapsed time ticks each second, rolls over to minutes and hours; the finished line names the word", () => {
  const cases = [
    [0, "0s"],
    [999, "0s"],
    [1000, "1s"],
    [4200, "4s"],
    [59_999, "59s"],
    [60_000, "1m 0s"],
    [61_000, "1m 1s"],
    [64_500, "1m 4s"],
    [3_599_000, "59m 59s"],
    [3_600_000, "1h 0m"],
    [3_720_000, "1h 2m"],
    [-5, "0s"],
  ];
  for (const [ms, text] of cases) assert.equal(formatElapsed(ms), text, `${ms} ms`);
  const task = { word: "Pondering", started: 1_000 };
  assert.match(finishedLine(task, 13_000), /^[✻*] {2}Pondering · done in 12s$/);
  assert.match(finishedLine(task, 9_400, true), /^[✻*] {2}Pondering · stopped after 8s$/);
  assert.match(finishedLine(task, 65_000), /done in 1m 4s$/);
});

test("spinner frames are single-width, not emoji; the old Windows console gets ASCII", () => {
  for (const f of [...STAR_FRAMES, ...ASCII_FRAMES]) {
    assert.equal(displayWidth(f), 1, f);
    assert.ok(!/\p{Extended_Pictographic}/u.test(f) || f === "·", `no emoji: ${f}`);
  }
  assert.ok(!STAR_FRAMES.includes("✳"), "U+2733 can draw as an emoji");
  assert.ok(ASCII_FRAMES.every((f) => /^[\x20-\x7e·]$/.test(f)));
  // Windows 10 / Windows 11 21H2 classic console with no terminal variables: ASCII.
  assert.equal(spinnerFrames({}, "win32", "10.0.19045"), ASCII_FRAMES);
  assert.equal(spinnerFrames({}, "win32", "10.0.22000"), ASCII_FRAMES);
  assert.equal(spinnerFrames({ WT_SESSION: "x" }, "win32", "10.0.19045"), STAR_FRAMES);
  assert.equal(spinnerFrames({ TERM_PROGRAM: "vscode" }, "win32", "10.0.19045"), STAR_FRAMES);
  assert.equal(spinnerFrames({ TERM: "xterm-256color" }, "win32", "10.0.19045"), STAR_FRAMES);
});

test("spinner: double-click on Windows 11 22H2+ (no WT_SESSION/TERM) gets stars; macOS/Linux; overrides", () => {
  // Marco's case: Windows Terminal as the default terminal sets none of the variables.
  assert.equal(spinnerFrames({}, "win32", "10.0.22621"), STAR_FRAMES);
  assert.equal(spinnerFrames({}, "win32", "10.0.26300"), STAR_FRAMES);
  assert.equal(spinnerFrames({}, "win32", "garbage"), ASCII_FRAMES);
  // macOS and Linux graphical terminals: stars; the bare Linux console and dumb terminals: ASCII.
  assert.equal(spinnerFrames({ TERM: "xterm-256color" }, "darwin", "24.1.0"), STAR_FRAMES);
  assert.equal(spinnerFrames({}, "linux", "6.8.0"), STAR_FRAMES);
  assert.equal(spinnerFrames({ TERM: "linux" }, "linux", "6.8.0"), ASCII_FRAMES);
  assert.equal(spinnerFrames({ TERM: "dumb" }, "darwin", "24.1.0"), ASCII_FRAMES);
  // EMBER_SPINNER wins everywhere.
  assert.equal(spinnerFrames({ EMBER_SPINNER: "stars", TERM: "linux" }, "linux", "6.8.0"), STAR_FRAMES);
  assert.equal(spinnerFrames({ EMBER_SPINNER: "stars" }, "win32", "10.0.19045"), STAR_FRAMES);
  assert.equal(spinnerFrames({ EMBER_SPINNER: "ASCII", WT_SESSION: "x" }, "win32", "10.0.26300"), ASCII_FRAMES);
  // The finished line follows the same rule.
  assert.equal(doneGlyph({}, "win32", "10.0.26300"), "✻");
  assert.equal(doneGlyph({}, "win32", "10.0.19045"), "*");
  assert.equal(doneGlyph({ TERM: "linux" }, "linux", "6.8.0"), "*");
});

test("ThinkingStatus: the spark animates, one word for the whole task, and it stops when unmounted", async () => {
  const stdout = new FakeStdout(80);
  let t = 0;
  const app = render(
    React.createElement(ThinkingStatus, {
      task: { word: "Kindling", started: 0 },
      detail: "reviewing 3/12 app.py",
      escHint: true,
      now: () => (t += 1000),
      frames: STAR_FRAMES,
    }),
    { stdout, stdin: new FakeStdin(), debug: true, patchConsole: false },
  );
  await sleep(400);
  const lines = stdout.frames.map(strip).filter((f) => f.trim());
  assert.ok(lines.length >= 2, "it redraws while running");
  const last = lines.at(-1);
  assert.match(last, /^[✢✣✻✽❋] {2}\S.*… \d+s · reviewing 3\/12 app\.py {2}\(Esc to stop\)/);
  assert.ok(new Set(lines.map((l) => l[0])).size >= 2, "the spark changes");
  const seconds = lines.map((l) => Number(/… (\d+)s/.exec(l)?.[1])).filter((n) => !Number.isNaN(n));
  assert.ok(seconds.at(-1) > seconds[0], `the seconds tick with the clock: ${seconds}`);
  const words = new Set(lines.map((l) => /^\S {2}(.*?)…/.exec(l)?.[1]).filter(Boolean));
  assert.equal(words.size, 1, `one word for the task: ${[...words]}`);
  app.unmount();
  const after = stdout.frames.length;
  await sleep(300);
  assert.equal(stdout.frames.length, after, "no frames after it stops");
});

test("REPL: the thinking line shows while a check runs, Esc stops it, and it is gone after", async () => {
  let release;
  const agent = fakeAgent({
    check: () =>
      new Promise((r) => {
        release = () => r({ text: VERDICT });
      }),
  });
  const s = await session(80, agent, ["/check hello there"]);
  const busy = s.screen().join("\n");
  assert.match(busy, /… \d+s {2}\(Esc to stop\)/, busy);
  s.stdin.write("\u001b");
  await sleep(250);
  const stopped = flat(s.screen());
  assert.match(stopped, /[✻*] +\S[^·]* · stopped after \d+s · Stopped\. The answer to that check will not be shown\./);
  assert.ok(!/Esc to stop/.test(stopped));
  release();
  s.app.unmount();

  // A plain question: the status shows without an Esc hint, and goes away with the answer.
  let answer;
  const chat = fakeAgent({
    runTurn: () =>
      new Promise((r) => {
        answer = () => r({ text: "8" });
      }),
  });
  const c = await session(80, chat, ["what's 4 + 4"]);
  const waiting = c.screen().join("\n");
  assert.match(waiting, /… \d+s/);
  assert.ok(!/Esc to stop/.test(waiting));
  answer();
  await sleep(200);
  assert.ok(!/… \d+s/.test(c.screen().join("\n")), "the status line is gone");
  assert.ok(c.screen().some((l) => /◆ 8/.test(l)));
  // The finished line stays above the answer.
  const done = c.screen().findIndex((l) => /^ [✻*] {2}\S.* · done in \d+s$/.test(l));
  const reply = c.screen().findIndex((l) => /◆ 8/.test(l));
  assert.ok(done >= 0 && done < reply, c.screen().join("\n"));
  c.app.unmount();
});

test("REPL: consecutive tasks get different words, each kept for its whole task", async () => {
  const releases = [];
  const agent = fakeAgent({
    check: () => new Promise((r) => releases.push(() => r({ text: VERDICT }))),
  });
  const s = await session(100, agent, []);
  const words = [];
  for (let task = 0; task < 6; task++) {
    s.stdin.write(`/check task ${task}`);
    // Enter only once the text is in the box, so a busy machine cannot merge the two.
    await waitScreen(s, new RegExp(`› /check task ${task}\\s`));
    await sleep(60);
    s.stdin.write("\r");
    await waitScreen(s, /… \d+s/);
    const seen = new Set();
    for (let k = 0; k < 4; k++) {
      await sleep(120);
      const m = /[✢✣✻✽❋+*] {1,2}([^…\n]+)… \d+s/.exec(s.screen().join("\n"));
      if (m) seen.add(m[1].trim());
    }
    assert.equal(seen.size, 1, `task ${task} keeps one word: ${[...seen]}\n${s.screen().join("\n")}`);
    words.push([...seen][0]);
    releases.shift()();
    await waitScreen(s, (text) => !/… \d+s/.test(text));
  }
  s.app.unmount();
  for (let i = 1; i < words.length; i++) assert.notEqual(words[i], words[i - 1], `tasks ${i - 1} and ${i}: ${words}`);
});

// ---------------------------------------------------------------------------------------------
// /model: switch within the provider
// ---------------------------------------------------------------------------------------------

test("/model opens the switch menu; picking a model switches it, keeps the conversation and updates the header", async () => {
  const agent = fakeAgent();
  let cleared = 0;
  agent.clear = () => cleared++;
  let exits = 0;
  const listModels = async () => ({
    models: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"],
    recommended: "claude-sonnet-5-5",
    source: "live",
    note: "3 models from api.anthropic.com.",
  });
  const s = await session(100, agent, ["/model"], { listModels, onExit: () => exits++ });
  const menu = flat(s.screen());
  assert.match(menu, /Switch model \(same provider: anthropic\)/);
  assert.match(menu, /claude-sonnet-5-5 · current, recommended/);
  assert.match(menu, new RegExp(CHANGE_PROVIDER.replace(/[()]/g, "\\$&")));
  s.stdin.write("3"); await sleep(60); s.stdin.write("\r");
  await sleep(250);
  const after = flat(s.screen());
  assert.equal(agent.model, "claude-opus-5-5");
  assert.match(after, /Switched to claude-opus-5-5 for this session/);
  assert.match(after, /claude-opus-5-5 · quick mode/);
  assert.equal(cleared, 0, "the conversation is kept");
  assert.equal(exits, 0, "setup is not rerun");
  s.app.unmount();

  // Change provider: the last entry (after "Type a model name…") reruns setup.
  const p = await session(100, fakeAgent(), ["/model"], { listModels, onExit: (r) => (exits = r) });
  p.stdin.write("5"); await sleep(60); p.stdin.write("\r");
  await sleep(200);
  assert.equal(exits, "setup");
  p.app.unmount();

  // Esc keeps the current model.
  const e = await session(100, fakeAgent(), ["/model"], { listModels });
  e.stdin.write("\u001b");
  await sleep(200);
  assert.match(flat(e.screen()), /Kept claude-sonnet-5-5\./);
  e.app.unmount();
});

test("/model <name> switches directly, even to a name the provider's list does not show", async () => {
  const listModels = async () => ({ models: ["a-1", "b-2"], source: "live", note: "2 models." });
  const agent = fakeAgent({ model: "a-1" });
  const s = await session(100, agent, ["/model b-2"], { listModels });
  assert.equal(agent.model, "b-2");
  assert.doesNotMatch(flat(s.screen()), /not in the provider's list/);
  s.app.unmount();

  // Unlisted: a short note, then the switch. A request that works keeps it.
  const ok = fakeAgent({ model: "a-1" });
  const u = await session(100, ok, ["/model claude-fable-5-2", "hello"], { listModels });
  assert.ok(await waitScreen(u, /◆ ok/), u.screen().join("\n"));
  const text = flat(u.screen());
  assert.equal(ok.model, "claude-fable-5-2");
  assert.match(text, /claude-fable-5-2 is not in the provider's list; switching anyway\./);
  assert.match(text, /Switched to claude-fable-5-2/);
  assert.doesNotMatch(text, /Switch back/);
  u.app.unmount();
});

test("/model <unlisted name>: when the provider refuses it, its error shows and the previous model is offered back", async () => {
  const listModels = async () => ({ models: ["a-1", "b-2"], source: "live", note: "2 models." });
  const agent = fakeAgent({
    model: "a-1",
    async runTurn() {
      if (this.model === "nope-9") throw new Error("404 model_not_found: The model nope-9 does not exist");
      return { text: `answer from ${this.model}` };
    },
  });
  const s = await session(100, agent, ["/model nope-9", "hello"], { listModels });
  assert.ok(await waitScreen(s, /Switch back to a-1\?/), s.screen().join("\n"));
  assert.match(flat(s.screen()), /model_not_found: The model nope-9 does not exist/);
  s.stdin.write("y");
  assert.ok(await waitScreen(s, /Switched back to a-1\./), s.screen().join("\n"));
  assert.equal(agent.model, "a-1");
  assert.match(flat(s.screen()), /anthropic · a-1/);
  s.app.unmount();

  // Answering no keeps the new model.
  const keep = fakeAgent({
    model: "a-1",
    async runTurn() {
      throw new Error("404 model_not_found");
    },
  });
  const k = await session(100, keep, ["/model nope-9", "hello"], { listModels });
  assert.ok(await waitScreen(k, /Switch back to a-1\?/), k.screen().join("\n"));
  k.stdin.write("n");
  await sleep(200);
  assert.equal(keep.model, "nope-9");
  k.app.unmount();
});

// ---------------------------------------------------------------------------------------------
// Live model lists
// ---------------------------------------------------------------------------------------------

function jsonFetch(body, status = 200, seen = []) {
  return async (url, init) => {
    seen.push({ url, headers: init.headers });
    return new Response(JSON.stringify(body), { status });
  };
}

test("model lists: asked from each provider's own endpoint with the key, chat models only, recommended first", async () => {
  const seen = [];
  const anth = await listProviderModels("anthropic", "sk-ant-test-0000000000", {
    fetchImpl: jsonFetch({ data: [{ id: "claude-opus-5-5" }, { id: "claude-haiku-5-5" }, { id: choiceById("anthropic").defaultModel }] }, 200, seen),
  });
  assert.equal(seen[0].url, "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(seen[0].headers["x-api-key"], "sk-ant-test-0000000000");
  assert.equal(anth.source, "live");
  assert.equal(anth.models[0], choiceById("anthropic").defaultModel);
  assert.equal(anth.recommended, choiceById("anthropic").defaultModel);

  const gem = await listProviderModels("gemini", "AIza-test-key-000000", {
    fetchImpl: jsonFetch({
      models: [
        { name: "models/gemini-x-pro", supportedGenerationMethods: ["generateContent"] },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
      ],
    }),
  });
  assert.ok(gem.models.includes("gemini-x-pro"));
  assert.ok(!gem.models.includes("text-embedding-004"));

  const seenOpenAI = [];
  const oai = await listProviderModels("openai", "sk-openai-test-000000", {
    fetchImpl: jsonFetch({ data: [{ id: "gpt-x" }, { id: "text-embedding-3-large" }, { id: "whisper-1" }, { id: "dall-e-3" }, { id: "llama-3.1-8b-instruct" }] }, 200, seenOpenAI),
  });
  assert.equal(seenOpenAI[0].url, "https://api.openai.com/v1/models");
  assert.equal(seenOpenAI[0].headers.authorization, "Bearer sk-openai-test-000000");
  assert.ok(oai.models.includes("gpt-x") && oai.models.includes("llama-3.1-8b-instruct"));
  assert.ok(!oai.models.some((m) => /embedding|whisper|dall-e/.test(m)));

  // A preset server (Groq) is asked at its own address.
  const seenGroq = [];
  await listProviderModels("openai", "gsk_test_0000000000", { baseURL: choiceById("groq").baseURL, fetchImpl: jsonFetch({ data: [] }, 200, seenGroq) });
  assert.equal(seenGroq[0].url, `${choiceById("groq").baseURL.replace(/\/+$/, "")}/models`);

  assert.equal(isChatModel("omni-moderation-latest"), false);
  assert.deepEqual(parseModelIds("openai", { data: [{ id: "x", architecture: { output_modalities: ["image"] } }, { id: "y" }] }), ["y"]);
  assert.deepEqual(orderModels(["b", "a", "d"], { defaultModel: "d", models: ["d", "a"] }), ["d", "a", "b"]);
});

test("model lists fall back to Ember's suggestions on failure, and never show the key", async () => {
  const key = "sk-secret-key-abcdef123456";
  const refused = await listProviderModels("openai", key, { fetchImpl: jsonFetch({}, 401) });
  assert.equal(refused.source, "curated");
  assert.deepEqual(refused.models, curatedModels(choiceById("openai")));
  assert.match(refused.note, /HTTP 401.*Showing Ember's suggestions/);
  const thrown = await listProviderModels("openai", key, {
    fetchImpl: async () => {
      throw new TypeError(`bad header "Bearer ${key}"`);
    },
  });
  assert.equal(thrown.source, "curated");
  assert.ok(!thrown.note.includes(key));

  // Local: the installed chat models in Ollama, Ember sizes first, embeddings left out.
  const local = await listModelsFor(
    { provider: "local", apiKey: "ollama", baseURL: "http://127.0.0.1:11434", model: "qwen3.5:2b" },
    { fetchImpl: jsonFetch({ models: [{ name: "qwen3.5:2b" }, { name: "nomic-embed-text:latest" }, { name: "ember:latest" }] }) },
  );
  assert.deepEqual(local.models, ["ember:latest", "qwen3.5:2b"]);
});

// ---------------------------------------------------------------------------------------------
// API keys: the setup check, saving, and never showing a key
// ---------------------------------------------------------------------------------------------

test("key check: a refusal shows the provider's own reason, without the key", async () => {
  const key = "sk-proj-test-abcdef1234567890";
  const fetchImpl = jsonFetch({ error: { message: `Incorrect API key provided: ${key}. You can find your API key at https://platform.openai.com.` } }, 401);
  const r = await validateApiKey("openai", key, { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.message, /not accepted \(HTTP 401\)\. api\.openai\.com said: "Incorrect API key provided: \[redacted\]/);
  assert.match(r.message, /Paste it again, or press Esc to go back\./);
  assert.ok(!r.message.includes(key));

  // An HTML error page is not shown; a very long reason is cut.
  assert.equal(await providerReason(new Response("<html><body>nope</body></html>"), key), "");
  const long = await providerReason(new Response(JSON.stringify({ message: "x".repeat(1000) })), key);
  assert.ok(long.length <= 240);
  const ok = await validateApiKey("anthropic", "sk-ant-good-000000000", { fetchImpl: jsonFetch({ data: [] }) });
  assert.deepEqual(ok, { ok: true });
});

test("saving: the .env file is limited to the current user (icacls / chmod 600) before it replaces the old one", () => {
  const calls = [];
  restrictToCurrentUser("C:\\ember\\agent\\.env", {
    platform: "win32",
    username: "marco",
    execFileSyncImpl: (file, args, opts) => calls.push({ file, args, opts }),
  });
  assert.deepEqual(calls, [
    { file: system32Exe("icacls.exe"), args: ["C:\\ember\\agent\\.env", "/inheritance:r", "/grant:r", "marco:F"], opts: { stdio: "ignore", windowsHide: true } },
  ]);
  const modes = [];
  restrictToCurrentUser("/home/u/agent/.env", { platform: "linux", chmodSyncImpl: (f, m) => modes.push([f, m]) });
  assert.deepEqual(modes, [["/home/u/agent/.env", 0o600]]);

  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-keys-"));
  try {
    const file = path.join(dir, ".env");
    const restricted = [];
    writeEnvUpdates(file, { OPENAI_API_KEY: "sk-test-1234567890" }, undefined, (p) => {
      restricted.push(p);
      assert.ok(existsSync(p) && p !== file, "the temporary file is restricted before the rename");
    });
    assert.equal(restricted.length, 1);
    assert.match(readFileSync(file, "utf8"), /OPENAI_API_KEY=sk-test-1234567890/);

    // Fail closed: when the file cannot be restricted, nothing is written.
    writeFileSync(file, "EMBER_PROVIDER=local\n");
    assert.throws(
      () =>
        writeEnvUpdates(file, { OPENAI_API_KEY: "sk-other-000000000" }, undefined, (p) =>
          restrictToCurrentUser(p, {
            platform: "win32",
            username: "u",
            execFileSyncImpl: () => {
              throw new Error("icacls missing");
            },
          }),
        ),
      /Could not limit .* nothing was saved/,
    );
    assert.equal(readFileSync(file, "utf8"), "EMBER_PROVIDER=local\n");
    assert.deepEqual(readdirSync(dir), [".env"], "no temporary file left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key from the environment is told apart from a saved one; .env is git-ignored", () => {
  const read = () => ({ OPENAI_API_KEY: "sk-saved-0000000000" });
  assert.equal(keySource("x/.env", "OPENAI_API_KEY", "sk-saved-0000000000", read), "file");
  assert.equal(keySource("x/.env", "OPENAI_API_KEY", "sk-from-env-111111111", read), "environment");
  const ignore = readFileSync(path.join(AGENT_DIR, "..", ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(ignore.includes(".env") && ignore.includes(".env.*"), "agent/.env is never committed");
});

test("keys never appear: tool results, errors and the redaction helpers", async () => {
  const key = "sk-test-redact-0123456789abcdef";
  const name = "EMBER_TEST_ONLY_API_KEY";
  process.env[name] = key;
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-redact-"));
  try {
    assert.ok(apiKeyValues().includes(key));
    assert.equal(apiKeyValues({ A_API_KEY: "short", B_API_KEY: "your_b_api_key_here" }).length, 0);
    assert.equal(redactApiKeys(`x ${key} y`), "x [redacted] y");
    // A read of a settings file in the workspace reaches the model without the key.
    writeFileSync(path.join(dir, "settings.env"), `${name}=${key}\nOTHER=1\n`);
    const r = await executeTool("read_file", { path: "settings.env" }, dir);
    assert.ok(!r.content.includes(key) && r.content.includes("[redacted]"), r.content);
    // An error that quotes a key (as an SDK error can) is cleaned before it is shown or printed.
    assert.equal(redactError(new Error(`401 for key ${key}`)).message, "401 for key [redacted]");
    assert.equal(redactError(new Error("bad sk-own-key-99999999"), "sk-own-key-99999999").message, "bad [redacted]");

    // On screen: an error from the model call never shows the key; /save writes no key.
    const agent = fakeAgent({
      check: async (prompt) => {
        if (prompt.includes("boom")) throw new Error(`request failed: Bearer ${key}`);
        return {
          text: JSON.stringify({ verdict: "unsafe", findings: [{ category: "secret_leak", severity: "high", evidence: `the key ${key}`, fix: "rotate it" }] }),
        };
      },
    });
    const s = await session(100, agent, [`/check boom`], { cwd: dir });
    await waitScreen(s, /request failed/);
    for (const line of [`/check my key is ${key}`, "/save report.md"]) {
      await waitScreen(s, (text) => !/… \d+s/.test(text));
      s.stdin.write(line);
      await waitScreen(s, (text) => text.includes(`› ${line.slice(0, 20)}`));
      await sleep(60);
      s.stdin.write("\r");
      await sleep(100);
    }
    await waitScreen(s, /Saved the report/);
    const screen = s.screen().join("\n");
    s.app.unmount();
    assert.ok(!screen.includes(key), "no key on screen");
    assert.match(screen, /\[redacted\]/);
    const report = readFileSync(path.join(dir, "report.md"), "utf8");
    assert.ok(!report.includes(key) && report.includes("[redacted]"), report);
  } finally {
    delete process.env[name];
    rmSync(dir, { recursive: true, force: true });
  }
});
