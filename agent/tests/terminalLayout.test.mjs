// Terminal layout at real widths (60, 80, 120 columns): nothing runs past a border, wrapped lines
// start under their text (no stray leading space, no return to the left edge), the flame stays
// straight, table columns line up, and every theme color reads on dark and light backgrounds.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink";
import { register } from "tsx/esm/api";

import { Repl, tableLines } from "../src/cli.tsx";
import { displayWidth, fitPathStart, joinFit, wrapText } from "../src/textLayout.ts";
import { flame, theme } from "../src/theme.ts";

register();
const { runSetupWizard } = await import("../src/setup.tsx");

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

const UNSAFE = JSON.stringify({
  verdict: "unsafe",
  findings: [
    {
      category: "CWE-89",
      severity: "high",
      evidence:
        "cursor.execute(\"SELECT * FROM users WHERE email = '\" + request.args.get('email') + \"' AND status = 'active'\") builds the query from the untrusted email query-string parameter",
      fix: "Use a parameterized query: cursor.execute(\"SELECT * FROM users WHERE email = %s\", (email,)) so the driver quotes the value",
    },
  ],
});

function fakeAgent(check) {
  return {
    mode: "quick",
    runs: 0,
    setMode() {},
    setConfirmTool() {},
    clear() {},
    async runTurn() {
      this.runs++;
      return { text: "ok" };
    },
    check,
  };
}

async function repl(columns, agent, cwd, lines) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout(columns);
  const app = render(React.createElement(Repl, { agent, options: { provider: "local", model: "ember-mini", cwd }, onExit: () => {}, interactive: true }), {
    stdin,
    stdout,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });
  try {
    await sleep(80);
    for (const line of lines) {
      stdin.write(line);
      // Enter once the text is in the input box: a busy machine can be slow to draw it.
      const start = Date.now();
      while (!lastScreen(stdout).some((l) => l.includes(`│ › ${line.slice(0, 12)}`)) && Date.now() - start < 3000) await sleep(20);
      await sleep(60);
      stdin.write("\r");
      await sleep(250);
    }
    return lastScreen(stdout);
  } finally {
    app.unmount();
  }
}

// Every line fits, and every bordered line has its right border in the last box column.
function assertBoxesClosed(screen, columns, label) {
  for (const line of screen) {
    assert.ok(displayWidth(line) <= columns, `${label}: line wider than ${columns}: ${JSON.stringify(line)}`);
    if (/[│╭╰]/.test(line)) {
      const right = Math.max(line.lastIndexOf("│"), line.lastIndexOf("╮"), line.lastIndexOf("╯"));
      assert.equal(right, columns - 2, `${label}: border not at the box edge: ${JSON.stringify(line)}`);
    }
  }
}

// The four flame rows sit in the same columns, one per line, right after the border.
function assertFlameStraight(screen, label) {
  const rows = flame.split("\n");
  const top = screen.findIndex((l) => l.includes("╭"));
  rows.forEach((row, i) => {
    assert.equal(screen[top + 1 + i]?.slice(3, 3 + row.length), row, `${label}: flame row ${i + 1} shifted: ${JSON.stringify(screen[top + 1 + i])}`);
  });
}

test("wrapText: no leading space on a wrapped line, indentation kept, paths break after a separator", () => {
  // "an SQL" ends exactly at the edge: Ink used to start the next line with the space.
  const lines = wrapText("MITRE CWE-89: Improper Neutralization of Special Elements used in an SQL Command (SQL Injection)", 72);
  assert.ok(lines.every((l) => !l.startsWith(" ") && displayWidth(l) <= 72), JSON.stringify(lines));
  assert.deepEqual(wrapText("    return html.escape(value, quote=True)", 24), ["    return", "    html.escape(value,", "    quote=True)"]);
  assert.deepEqual(wrapText("\tx", 10), ["    x"]);
  const p = wrapText("Saved the report to C:\\Users\\Owner\\AppData\\Local\\Temp\\ember-ws\\ember-report-20261221-1311.md.", 40);
  assert.ok(p.every((l) => displayWidth(l) <= 40), JSON.stringify(p));
  for (const l of p.slice(0, -1)) assert.match(l, /[\\ .\-_]$|to$/, `a path line ends at a separator: ${JSON.stringify(p)}`);
  assert.deepEqual(wrapText("a\n\nb", 10), ["a", "", "b"]);
});

test("joinFit never leaves a separator at the end of a line; fitPathStart keeps the name", () => {
  const lines = joinFit(["/check", "/review", "/scan", "/check-config", "/explain"], " · ", 30);
  assert.deepEqual(lines, ["/check · /review · /scan", "/check-config · /explain"]);
  assert.equal(fitPathStart("C:\\Users\\Owner\\AppData\\Local\\Temp\\ember-ws", 24), "…\\Local\\Temp\\ember-ws");
  assert.equal(fitPathStart("short", 24), "short");
});

test("tableLines: columns line up, cells wrap inside their column, narrow tables stack per row", () => {
  const cells = [
    ["file", "verdict", "top finding"],
    ["src/app.py", "SAFE", "-"],
    ["src/utils/strings.py", "error", "Ollama answered HTTP 500: model runner has unexpectedly stopped"],
  ];
  const colors = cells.map(() => [undefined, undefined, undefined]);
  const wide = tableLines(cells, colors, 74).map((l) => l.map((s) => s.text).join(""));
  const col = wide[0].indexOf("verdict");
  for (const l of wide) {
    assert.ok(displayWidth(l) <= 74, l);
    if (/SAFE|error/.test(l)) assert.equal(l.search(/SAFE|error/), col, `verdict column aligned: ${l}`);
    else if (!l.startsWith("file")) assert.equal(l.slice(0, col).trim(), "", `continuation stays in the last column: ${l}`);
  }
  const long = [cells[0], ["src/services/payments/handlers/refund_request_validator_with_long_name.py", "UNSAFE", "CWE-22 · medium"]];
  const narrow = tableLines(long, long.map(() => []), 54).map((l) => l.map((s) => s.text).join(""));
  assert.ok(narrow.some((l) => l.includes("refund_request_validator_with_long_name.py")), `the file name stays whole: ${narrow.join("\n")}`);
  assert.ok(narrow.some((l) => /^ {2}UNSAFE {2,}CWE-22/.test(l)), narrow.join("\n"));
});

test("REPL at 60, 80 and 120 columns: cards close, flame straight, wrapped text under its text, errors marked", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-layout-"));
  mkdirSync(path.join(ws, "src", "services", "payments", "handlers"), { recursive: true });
  writeFileSync(path.join(ws, "login.py"), "import db\n");
  writeFileSync(path.join(ws, "src", "services", "payments", "handlers", "refund_request_validator_with_long_name.py"), "x = 1\n");
  try {
    for (const columns of [60, 80, 120]) {
      const agent = fakeAgent(async () => ({ text: UNSAFE }));
      const label = `${columns} columns`;
      const screen = await repl(columns, agent, ws, ["/review login.py", "/frobnicate"]);
      assertBoxesClosed(screen, columns, label);
      assertFlameStraight(screen, label);
      const card = screen.slice(screen.findIndex((l) => l.includes("UNSAFE")));
      // Inside the card: headings at "│ x", finding lines (and their wraps) at "│   x", nothing between.
      for (const line of card.slice(0, card.findIndex((l) => l.includes("╰")))) {
        assert.doesNotMatch(line, /^ │ {2}[^\s│]|^ │ {4,}[^\s│]/,`${label}: wrapped line out of line: ${JSON.stringify(line)}`);
      }
      assert.ok(screen.some((l) => /^ ! Unknown command \/frobnicate\. \/help lists commands\./.test(l)), `${label}: ${screen.join("\n")}`);
      assert.equal(agent.runs, 0, "a mistyped command is not sent to the model");

      const scan = await repl(columns, fakeAgent(async () => ({ text: UNSAFE })), ws, ["/scan src"]);
      assertBoxesClosed(scan, columns, `${label} /scan`);
      assert.ok(scan.some((l) => l.includes("refund_request_validator_with_long_name.py")), `${label}: file name kept whole`);

      const help = await repl(columns, fakeAgent(async () => ({ text: UNSAFE })), ws, ["/help"]);
      const first = help.find((l) => l.includes("/check <text>"));
      const descCol = first.indexOf("check a prompt");
      const wrapped = help[help.indexOf(first) + 1];
      if (!wrapped.includes("/review")) assert.equal(wrapped.replace("│", " ").search(/\S/), descCol, `${label}: /help description wraps in its column`);
      for (const l of help) assert.ok(displayWidth(l) <= columns, l);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("/help is the grouped list; /help <command> (alias of /guide) is a detail card; an unknown name lists the commands", async () => {
  const { COMMAND_DOCS, HELP_GROUPS, commandDoc } = await import("../src/helpGuide.ts");
  // Every command is in exactly one group, and every group entry has a doc.
  const grouped = HELP_GROUPS.flatMap((g) => g.commands).sort();
  assert.deepEqual(grouped, COMMAND_DOCS.map((d) => d.name).sort());
  assert.equal(commandDoc("review")?.name, "/review");
  assert.equal(commandDoc("/REVIEW")?.name, "/review");
  assert.equal(commandDoc("nope"), null);
  for (const d of COMMAND_DOCS) for (const k of ["what", "when", "args", "example", "answer"]) assert.ok(d[k], `${d.name} has ${k}`);

  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-help-"));
  try {
    for (const columns of [60, 80, 120]) {
      const label = `${columns} columns`;
      const agent = fakeAgent(async () => ({ text: UNSAFE }));
      const overview = await repl(columns, agent, ws, ["/help"]);
      assertBoxesClosed(overview, columns, `${label} /help`);
      const text = overview.join("\n");
      for (const g of HELP_GROUPS) assert.match(text, new RegExp(`│ ${g.title} `), `${label}: group ${g.title}`);
      assert.match(text, /Type \/guide <command> for the in-depth guide/);
      assert.match(text.replace(/[│\s]+/g, " "), /Anything that does not start with \/ is a question/);
      // The purpose column starts in the same column for every command in every group.
      const starts = overview.filter((l) => /│ {3}\/[a-z-]+/.test(l)).map((l) => l.search(/ {2}[a-z]/));
      if (columns >= 80) assert.equal(new Set(starts).size, 1, `${label}: purposes aligned: ${starts}`);

      const detail = await repl(columns, agent, ws, ["/help review"]);
      assertBoxesClosed(detail, columns, `${label} /help review`);
      const d = detail.map((l) => l.replace(/[│╭╮╰╯─]/g, " ")).join(" ").replace(/\s+/g, " ");
      for (const part of ["In plain words", "What it does", "When to use", "Syntax", "Example", "Answer", "Notes", "How it works", "/review src/login.py", "answer y"]) {
        assert.ok(d.includes(part), `${label}: /help review shows ${part}`);
      }
      const unknown = await repl(columns, agent, ws, ["/help frob"]);
      assert.match(unknown.join(" ").replace(/\s+/g, " "), /! No command called frob\. Commands: \/check, \/review/);
      assert.equal(agent.runs, 0);
    }
    const scan = await repl(80, fakeAgent(async () => ({ text: UNSAFE })), ws, ["/help /scan"]);
    assert.match(scan.join(" ").replace(/\s+/g, " "), /At most 25 files per scan/);
    const cfg = await repl(80, fakeAgent(async () => ({ text: UNSAFE })), ws, ["/help check-config"]);
    assert.match(cfg.join(" ").replace(/[│\s]+/g, " "), /\[redacted\]/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("setup at 60 columns: banner flame straight, wrapped list notes line up under the label", async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout(60);
  const done = runSetupWizard({ env: {}, envPath: path.join(os.tmpdir(), "not-written", ".env"), stdin, stdout });
  await sleep(200);
  const screen = lastScreen(stdout);
  stdin.write("\u0003");
  assert.equal(await done, null);
  assertBoxesClosed(screen, 60, "setup");
  assertFlameStraight(screen, "setup");
  const first = screen.findIndex((l) => l.includes("1. Local model with Ollama"));
  const labelCol = screen[first].indexOf("Local model");
  assert.equal(screen[first + 1].search(/\S/), labelCol, `continuation under the label: ${screen.slice(first, first + 2).join("\n")}`);
  for (const l of screen) assert.ok(displayWidth(l) <= 60, l);
});

const lin = (c) => {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const lum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
};
const contrast = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

test("theme colors read on a dark and a light terminal background", () => {
  for (const [name, color] of Object.entries(theme)) {
    const min = name === "smoke" ? 3 : 3.8; // smoke is for borders only
    for (const bg of ["#0c0c0c", "#ffffff"]) {
      assert.ok(contrast(color, bg) >= min, `${name} ${color} on ${bg}: ${contrast(color, bg).toFixed(2)} < ${min}`);
    }
  }
});
