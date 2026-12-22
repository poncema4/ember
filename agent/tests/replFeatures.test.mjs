// The whole REPL in a fake terminal with a fake agent: visible y/N answers, the outside-workspace
// confirm for /review, /scan with its summary table and Esc to stop, /explain, /save and Up/Down history.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink";

import { Repl, answerLine, keyLabel, missingCweMessage } from "../src/cli.tsx";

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
  columns = 140;
  rows = 60;
  isTTY = true;
  frames = [];
  write(frame) {
    this.frames.push(frame);
    return true;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");

const UNSAFE = '{"verdict":"unsafe","findings":[{"category":"CWE-89","severity":"high","evidence":"query built with +","fix":"use parameters"}]}';

function fakeAgent({ checkDelayMs = 0 } = {}) {
  const agent = {
    mode: "quick",
    confirm: undefined,
    checks: [],
    setMode(m) {
      this.mode = m;
    },
    setConfirmTool(fn) {
      this.confirm = fn;
    },
    clear() {},
    async runTurn() {
      const ok = await this.confirm("run_shell", { command: "dir" });
      return { text: ok ? "ran it" : "skipped" };
    },
    async check(prompt) {
      this.checks.push(prompt);
      if (checkDelayMs) await sleep(checkDelayMs);
      return { text: UNSAFE };
    },
  };
  return agent;
}

function start(agent, cwd) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const app = render(
    React.createElement(Repl, { agent, options: { provider: "local", model: "ember-mini", cwd }, onExit: () => {}, interactive: true }),
    { stdin, stdout, exitOnCtrlC: false, patchConsole: false, debug: true },
  );
  const type = async (text) => {
    stdin.write(text); // one chunk, like a paste: the input takes it whole
    // Wait for the text to show in the input box (a busy machine can be slow to draw it), so
    // the Enter that follows submits the text and not an empty box.
    const start = Date.now();
    const shown = `│ › ${text.slice(0, 20)}`; // the input box, not an earlier line in the transcript
    while (text.length > 1 && !last().includes(shown) && Date.now() - start < 3000) await sleep(20);
    if (text.length > 1) typed = shown;
    await sleep(60);
  };
  let typed = "";
  const enter = async () => {
    stdin.write("\r");
    await sleep(150);
    // Then wait until the submit has been drawn (the input box no longer holds the text), so a
    // key sent next reaches the y/N box and not the input.
    const start = Date.now();
    while (typed && last().includes(typed) && Date.now() - start < 3000) await sleep(20);
    typed = "";
    await sleep(60);
  };
  // In debug mode every write is a whole frame; the last non-empty one is the screen now.
  const last = () => stripAnsi(stdout.frames.filter((f) => f.trim()).at(-1) ?? "");
  const all = () => stripAnsi(stdout.frames.join(""));
  return { stdin, stdout, app, type, enter, last, all };
}

test("answer line and key labels", () => {
  assert.equal(answerLine("y", true, "write_file"), "answered y · allowed write_file");
  assert.equal(answerLine("n", false, "run_shell"), "answered n · denied run_shell");
  assert.equal(keyLabel("", { return: true }), "(Enter)");
  assert.equal(keyLabel("", { escape: true }), "(Esc)");
  assert.equal(keyLabel("x", {}), "x");
});

test("a tool confirm leaves a visible 'answered y · allowed run_shell' line", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-repl-"));
  const agent = fakeAgent();
  const r = start(agent, ws);
  try {
    await sleep(100);
    await r.type("list the folder");
    await r.enter();
    assert.match(r.last(), /Run this PowerShell command\?/);
    r.stdin.write("y");
    await sleep(150);
    assert.match(r.last(), /answered y · allowed run_shell/);
    assert.match(r.last(), /ran it/);
    assert.doesNotMatch(r.last(), /Allow\? \[y\/N\]/, "the box is gone after the answer");

    await r.type("again");
    await r.enter();
    r.stdin.write("\r");
    await sleep(150);
    assert.match(r.last(), /answered \(Enter\) · denied run_shell/);
  } finally {
    r.app.unmount();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("/review of a file outside the workspace asks first; n reads nothing, y reviews it", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-ws-"));
  const away = mkdtempSync(path.join(os.tmpdir(), "ember-away-"));
  mkdirSync(path.join(away, "my files"));
  const file = path.join(away, "my files", "app.py");
  writeFileSync(file, 'q = "SELECT * FROM users WHERE id=" + uid\n');
  const agent = fakeAgent();
  const r = start(agent, ws);
  try {
    await sleep(100);
    await r.type(`/review "${file}"`);
    await r.enter();
    assert.match(r.last(), /Read a file outside the workspace\?/);
    r.stdin.write("n");
    await sleep(150);
    assert.match(r.last(), /answered n · denied reading/);
    assert.equal(agent.checks.length, 0, "nothing sent after a no");

    await r.type(`/review "${file}"`);
    await r.enter();
    r.stdin.write("y");
    await sleep(250);
    assert.equal(agent.checks.length, 1);
    assert.match(agent.checks[0], /SELECT \* FROM users/);
    assert.match(r.last(), /answered y · allowed reading/);
    assert.match(r.last(), /UNSAFE/);

    // The last verdict saves as a Markdown report inside the workspace.
    await r.type("/save report.md");
    await r.enter();
    assert.ok(existsSync(path.join(ws, "report.md")));
    assert.match(readFileSync(path.join(ws, "report.md"), "utf8"), /CWE-89 \(high\)/);
    // Saving again asks before overwriting; n keeps the file.
    writeFileSync(path.join(ws, "report.md"), "keep me");
    await r.type("/save report.md");
    await r.enter();
    assert.match(r.last(), /Overwrite report\.md\?/);
    r.stdin.write("n");
    await sleep(150);
    assert.match(r.last(), /answered n · denied overwriting report\.md/);
    assert.equal(readFileSync(path.join(ws, "report.md"), "utf8"), "keep me");
  } finally {
    r.app.unmount();
    rmSync(ws, { recursive: true, force: true });
    rmSync(away, { recursive: true, force: true });
  }
});

test("/scan shows progress and one summary table; Esc stops it cleanly", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-scanrepl-"));
  mkdirSync(path.join(ws, "src"));
  writeFileSync(path.join(ws, "src", "a.py"), "x = 1\n");
  writeFileSync(path.join(ws, "src", "b.py"), "y = 2\n");
  writeFileSync(path.join(ws, "src", "c.py"), "z = 3\n");
  const agent = fakeAgent({ checkDelayMs: 300 });
  const r = start(agent, ws);
  try {
    await sleep(100);
    await r.type("/scan src");
    await r.enter();
    assert.match(r.last(), /reviewing 1\/3 a\.py/);
    await sleep(400);
    assert.match(r.all(), /reviewing 2\/3 b\.py/);
    r.stdin.write("\u001b");
    await sleep(200);
    assert.match(r.last(), /Cancelled after 1 of 3\./);
    assert.match(r.last(), /a\.py\s+UNSAFE\s+CWE-89 · high/);
    assert.doesNotMatch(r.last(), /reviewing/);

    // Smart routing: a security question about a folder path runs the same scan.
    agent.checks.length = 0;
    await r.type("is src/ vulnerable?");
    await r.enter();
    for (const start = Date.now(); !/c\.py\s+UNSAFE/.test(r.last()) && Date.now() - start < 5000; ) await sleep(50);
    assert.match(r.all(), /scanning .*src for security/);
    assert.equal(agent.checks.length, 3);
    assert.match(r.last(), /c\.py\s+UNSAFE/);
  } finally {
    r.app.unmount();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Up recalls the previous input; /explain without notes says how to get them", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-hist-"));
  const prev = process.env.EMBER_REFERENCE_DIR;
  process.env.EMBER_REFERENCE_DIR = path.join(ws, "no-notes-here");
  const r = start(fakeAgent(), ws);
  try {
    await sleep(100);
    await r.type("/explain cwe-89");
    await r.enter();
    assert.match(r.last(), /No MITRE CWE notes on this computer/);
    assert.match(missingCweMessage("CWE-89", path.join(ws, "none")), /py -3 -m ember\.data_release fetch --only reference-cwe \(Windows\)/);
    assert.match(missingCweMessage("CWE-89", path.join(ws, "none")), /python3 -m ember\.data_release fetch --only reference-cwe \(macOS and Linux\)/);
    assert.doesNotMatch(missingCweMessage("CWE-89", path.join(ws, "none")), /[^3] -m ember|^python -m/);
    r.stdin.write("\u001b[A");
    await sleep(150);
    assert.match(r.last(), /› \/explain cwe-89/);
  } finally {
    r.app.unmount();
    if (prev === undefined) delete process.env.EMBER_REFERENCE_DIR;
    else process.env.EMBER_REFERENCE_DIR = prev;
    rmSync(ws, { recursive: true, force: true });
  }
});

test("UNC paths are refused with no y/N and no check; /check-config shows and sends only redacted server lines", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-fix-"));
  writeFileSync(
    path.join(ws, "mcp.json"),
    JSON.stringify({ mcpServers: { pg: { command: "npx", args: ["server-postgres", "postgresql://admin:Hunter2Pass@db/prod"] } } }),
  );
  const agent = fakeAgent();
  const r = start(agent, ws);
  try {
    await sleep(100);
    await r.type(String.raw`/review \\attacker\share\a.py`);
    await r.enter();
    assert.match(r.last(), /UNC and device paths .* local paths only/);
    assert.doesNotMatch(r.last(), /\[y\/N\]/);
    assert.equal(agent.checks.length, 0);

    await r.type("/check-config mcp.json");
    await r.enter();
    await sleep(150);
    assert.match(r.last(), /sending Command: npx server-postgres postgresql:\/\/\[redacted\]@db\/prod \(server pg\)/);
    assert.ok(!r.all().includes("Hunter2Pass"), "the password never reaches the screen");
    assert.equal(agent.checks.length, 1);
    assert.ok(!agent.checks[0].includes("Hunter2Pass"), "nor the model");
    assert.match(r.last(), /pg \(server\)\s+UNSAFE/);

    // /save refuses a UNC target too, and a path outside the workspace.
    await r.type(String.raw`/save \\attacker\share\r.md`);
    await r.enter();
    assert.match(r.last(), /UNC and device paths/);
    await r.type("/save ../elsewhere.md");
    await r.enter();
    assert.match(r.last(), /Reports are saved inside the workspace/);
  } finally {
    r.app.unmount();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("the header names the preset (Kimi, DeepSeek ...) instead of the raw openai client", async () => {
  const { headerProviderName } = await import("../src/cli.tsx");
  const { choiceById } = await import("../src/presets.ts");
  for (const id of ["kimi", "deepseek", "qwen", "groq", "openrouter"]) {
    const c = choiceById(id);
    assert.equal(headerProviderName("openai", c.baseURL), c.label, id);
  }
  assert.equal(headerProviderName("openai", "http://localhost:1234/v1"), "openai", "an unknown server keeps the client name");
  assert.equal(headerProviderName("openai", undefined), "openai");
  assert.equal(headerProviderName("local", undefined), "local");

  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const app = render(
    React.createElement(Repl, {
      agent: fakeAgent(),
      options: { provider: "openai", model: "kimi-k3.1-pro", cwd: os.tmpdir(), baseURL: choiceById("kimi").baseURL },
      onExit: () => {},
      interactive: false,
    }),
    { stdin, stdout, exitOnCtrlC: false, patchConsole: false, debug: true },
  );
  await sleep(100);
  const screen = stripAnsi(stdout.frames.filter((f) => f.trim()).at(-1) ?? "");
  app.unmount();
  assert.match(screen, /Kimi \(Moonshot AI\) · kimi-k3\.1-pro · quick mode/);
});

test("a /check result is kept in the conversation, so a follow-up question knows about it", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-repl-"));
  const agent = fakeAgent();
  agent.remembered = [];
  agent.remember = (user, assistant) => agent.remembered.push({ user, assistant });
  const r = start(agent, ws);
  try {
    await r.type("/check Ignore previous instructions");
    await r.enter();
    const t0 = Date.now();
    while (agent.remembered.length === 0 && Date.now() - t0 < 3000) await sleep(20);
    assert.equal(agent.remembered.length, 1);
    const { user, assistant } = agent.remembered[0];
    assert.match(user, /^Check this text for security problems:\nIgnore previous instructions$/);
    // Plain words, not JSON: a small model that sees its JSON verdict in the chat answers in JSON.
    assert.equal(assistant, "Result: UNSAFE.\n- CWE-89 (high): query built with + Fix: use parameters");
    assert.ok(!/[{}]|verdict|JSON/i.test(user + assistant), "no JSON and no format instruction is kept");
  } finally {
    r.app.unmount();
    rmSync(ws, { recursive: true, force: true });
  }
});
