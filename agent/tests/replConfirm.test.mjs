// The REPL's "Allow? [y/N]" prompt, drawn by Ink in a fake terminal.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import React from "react";
import { render } from "ink";

import { ToolConfirm } from "../src/cli.tsx";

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
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ask(name, input, key) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const answers = [];
  const pending = { name, input, answer: (yes) => answers.push(yes) };
  const app = render(React.createElement(ToolConfirm, { pending }), { stdin, stdout, exitOnCtrlC: false, patchConsole: false });
  await sleep(150);
  stdin.write(key);
  await sleep(100);
  app.unmount();
  return { answers, screen: stdout.frames.join("") };
}

test("REPL confirm: shows the exact command and defaults to No", async () => {
  const shown = await ask("run_shell", { command: "Remove-Item -Recurse .\build" }, "\r");
  assert.match(shown.screen, /Run this PowerShell command\?/);
  assert.match(shown.screen, /Remove-Item -Recurse \.\build/);
  assert.match(shown.screen, /Allow\? \[y\/N\]/);
  assert.deepEqual(shown.answers, [false], "Enter is no");
  assert.deepEqual((await ask("run_shell", { command: "dir" }, "x")).answers, [false], "any other key is no");
  assert.deepEqual((await ask("run_shell", { command: "dir" }, "y")).answers, [true]);
});

test("REPL confirm: a write shows the path and strips control sequences from the preview", async () => {
  const shown = await ask("write_file", { path: "notes.txt", content: "hello\x1b]52;c;ZXZpbA==\x07 world" }, "n");
  assert.match(shown.screen, /Write the file notes\.txt\?/);
  assert.match(shown.screen, /hello world/);
  assert.ok(!shown.screen.includes("\x1b]52"), "no clipboard escape reaches the terminal");
  assert.deepEqual(shown.answers, [false]);
});
