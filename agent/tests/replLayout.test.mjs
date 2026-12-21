// REPL layout: multi-line messages (/help, /tools) line up under their first line.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import React from "react";
import { render } from "ink";

import { Entry } from "../src/cli.tsx";

class FakeStdout extends EventEmitter {
  columns = 120;
  rows = 40;
  isTTY = false;
  frames = [];
  write(frame) {
    this.frames.push(frame);
    return true;
  }
}

const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*m/g, "");

test("every line of a multi-line system message starts in the same column", async () => {
  const stdout = new FakeStdout();
  const inst = render(React.createElement(Entry, { entry: { role: "system", text: "/check <text>  one\n/review <file>  two" } }), {
    stdout,
    debug: true,
    patchConsole: false,
  });
  await new Promise((r) => setTimeout(r, 20));
  inst.unmount();
  const lines = stripAnsi(stdout.frames.at(-1) ?? "").split("\n").filter((l) => l.trim());
  const first = lines.find((l) => l.includes("/check"));
  const second = lines.find((l) => l.includes("/review"));
  assert.ok(first && second, `both lines rendered: ${JSON.stringify(lines)}`);
  assert.equal(second.indexOf("/review"), first.indexOf("/check"));
  assert.ok(first.indexOf("/check") > 0, "text sits after the glyph, not at the left edge");
});
