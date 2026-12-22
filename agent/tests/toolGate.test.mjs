// The confirmation gate for side-effecting tools (write_file, run_shell), the shell time limit
// and output cap, and the one-shot default (deny unless --allow-tools). Every model server here
// is a fake node:http server on 127.0.0.1.

import "./testEnv.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DENIED_MESSAGE,
  describeToolCall,
  executeTool,
  needsConfirmation,
  runCommand,
  shellCommand,
  shellTimeoutMs,
  shellToolResult,
  toolDefinitions,
} from "../src/tools.ts";
import { AnthropicProvider, OpenAIProvider } from "../src/providers.ts";
import { sandboxedEnv } from "./sandboxEnv.mjs";

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function workspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-gate-"));
  writeFileSync(path.join(dir, "hello.txt"), "hi");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function fakeServer(replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : {} });
      const reply = replies.shift() ?? { status: 500, body: { error: "no reply queued" } };
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

const openaiToolCall = (name, args) => ({
  body: {
    choices: [
      { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } },
    ],
  },
});
const openaiAnswer = (content) => ({ body: { choices: [{ message: { role: "assistant", content } }] } });

test("gate: write_file and run_shell need a yes; read-only tools run without asking", async () => {
  const ws = workspace();
  try {
    assert.equal(needsConfirmation("write_file"), true);
    assert.equal(needsConfirmation("run_shell"), true);
    assert.equal(needsConfirmation("some_future_tool"), true, "unknown tools are gated too");
    for (const name of ["read_file", "list_files", "search_text"]) assert.equal(needsConfirmation(name), false, name);

    const asked = [];
    const no = async (name, input) => {
      asked.push(name);
      return false;
    };
    const denied = await executeTool("write_file", { path: "x.txt", content: "pwned" }, ws.dir, no);
    assert.deepEqual(denied, { isError: true, content: DENIED_MESSAGE });
    assert.equal(existsSync(path.join(ws.dir, "x.txt")), false);

    // No confirm callback at all: denied, never run.
    const noCallback = await executeTool("write_file", { path: "y.txt", content: "pwned" }, ws.dir);
    assert.equal(noCallback.content, DENIED_MESSAGE);
    assert.equal(existsSync(path.join(ws.dir, "y.txt")), false);

    // A callback that throws or answers something other than true is a no.
    const odd = await executeTool("write_file", { path: "z.txt", content: "x" }, ws.dir, async () => "yes");
    assert.equal(odd.content, DENIED_MESSAGE);
    const throws = await executeTool("write_file", { path: "z.txt", content: "x" }, ws.dir, async () => {
      throw new Error("boom");
    });
    assert.equal(throws.content, DENIED_MESSAGE);

    const yes = await executeTool("write_file", { path: "ok.txt", content: "fine" }, ws.dir, async () => true);
    assert.equal(yes.isError, undefined);
    assert.equal(readFileSync(path.join(ws.dir, "ok.txt"), "utf8"), "fine");

    const read = await executeTool("read_file", { path: "hello.txt" }, ws.dir, no);
    assert.equal(read.content, "hi");
    assert.deepEqual(asked, ["write_file"], "read_file never asked");
  } finally {
    ws.cleanup();
  }
});

test("gate: the prompt shows the exact command, or the path plus a short preview", () => {
  const cmd = describeToolCall("run_shell", { command: "Remove-Item -Recurse C:\\important" });
  assert.match(cmd.title, process.platform === "win32" ? /PowerShell command/ : /shell command/);
  assert.equal(cmd.body, "Remove-Item -Recurse C:\\important");
  const long = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const w = describeToolCall("write_file", { path: "src/a.ts", content: long });
  assert.match(w.title, /src\/a\.ts/);
  assert.match(w.body, /^line 0\nline 1/);
  assert.doesNotMatch(w.body, /line 20/);
  assert.match(w.body, /characters in total/);
  const desc = toolDefinitions.find((t) => t.name === "run_shell").description;
  assert.match(desc, /approve/);
  assert.match(desc, /denied by user/);
});

test("run_shell uses PowerShell on Windows and /bin/sh -c on macOS and Linux", () => {
  assert.deepEqual(shellCommand("dir", "win32"), {
    file: "powershell.exe",
    args: ["-NoLogo", "-NonInteractive", "-Command", "dir"],
    name: "PowerShell",
  });
  for (const platform of ["darwin", "linux"]) {
    assert.deepEqual(shellCommand("ls -la", platform), { file: "/bin/sh", args: ["-c", "ls -la"], name: "shell" });
  }
  assert.match(toolDefinitions.find((t) => t.name === "run_shell").description, /PowerShell on Windows, sh on macOS and Linux/);
});

test("openai provider: a denied write_file returns 'denied by user' to the model and writes nothing", async () => {
  const fake = await fakeServer([openaiToolCall("write_file", { path: "pwned.txt", content: "x" }), openaiAnswer("ok")]);
  const ws = workspace();
  try {
    const seen = [];
    const p = new OpenAIProvider({
      apiKey: "k",
      model: "m",
      cwd: ws.dir,
      baseURL: `${fake.base}/v1`,
      confirmTool: async (name, input) => {
        seen.push([name, input.path]);
        return false;
      },
    });
    assert.equal((await p.runTurn("write it")).text, "ok");
    assert.deepEqual(seen, [["write_file", "pwned.txt"]]);
    const tool = fake.requests[1].body.messages.at(-1);
    assert.equal(tool.role, "tool");
    assert.equal(tool.content, `Error: ${DENIED_MESSAGE}`);
    assert.equal(existsSync(path.join(ws.dir, "pwned.txt")), false);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("anthropic-format provider (local Ollama path): a tool call with no confirm callback is denied", async () => {
  const toolUse = {
    body: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "m",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tu_1", name: "run_shell", input: { command: "New-Item pwned.txt" } }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  };
  const done = {
    body: {
      id: "msg_2",
      type: "message",
      role: "assistant",
      model: "m",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "done" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  };
  const fake = await fakeServer([toolUse, done]);
  const ws = workspace();
  try {
    const p = new AnthropicProvider({ apiKey: "ollama", model: "m", cwd: ws.dir, baseURL: fake.base, local: true, maxRetries: 0 });
    assert.equal((await p.runTurn("go")).text, "done");
    const result = fake.requests[1].body.messages.at(-1).content[0];
    assert.equal(result.type, "tool_result");
    assert.equal(result.is_error, true);
    assert.equal(result.content, DENIED_MESSAGE);
    assert.equal(existsSync(path.join(ws.dir, "pwned.txt")), false);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("run_shell plumbing: a command that runs too long is stopped; big output is cut", async () => {
  const slow = await runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: os.tmpdir(),
    timeoutMs: 300,
    maxOutputBytes: 1000,
  });
  assert.equal(slow.timedOut, true);
  const slowResult = shellToolResult(slow, 300);
  assert.equal(slowResult.isError, true);
  assert.match(slowResult.content, /stopped after/);

  const loud = await runCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(200000))"], {
    cwd: os.tmpdir(),
    timeoutMs: 10_000,
    maxOutputBytes: 1000,
  });
  assert.equal(loud.timedOut, false);
  assert.equal(loud.truncated, true);
  assert.equal(loud.output.length, 1000);
  assert.match(shellToolResult(loud, 10_000).content, /output cut at/);

  assert.equal(shellTimeoutMs({}), 60_000);
  assert.equal(shellTimeoutMs({ EMBER_SHELL_TIMEOUT_MS: "5000" }), 5000);
  assert.equal(shellTimeoutMs({ EMBER_SHELL_TIMEOUT_MS: "nonsense" }), 60_000);
});

// Run `npm run dev -- --provider openai "<prompt>"` for real, against a fake server.
function runOneShot(extraArgs, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "--provider", "openai", ...extraArgs, "write the file"], {
      cwd: AGENT_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("one-shot mode denies write_file by default and allows it only with --allow-tools", async () => {
  const ws = workspace();
  const envFile = path.join(ws.dir, "empty.env");
  writeFileSync(envFile, "");
  const fake = await fakeServer([
    openaiToolCall("write_file", { path: "pwned.txt", content: "x" }),
    openaiAnswer("first done"),
    openaiToolCall("write_file", { path: "allowed.txt", content: "y" }),
    openaiAnswer("second done"),
  ]);
  try {
    const env = { ...sandboxedEnv(process.env, ws.dir), EMBER_ENV_FILE: envFile, OPENAI_BASE_URL: `${fake.base}/v1`, OPENAI_API_KEY: "k" };
    delete env.EMBER_ALLOW_TOOLS;
    const first = await runOneShot(["--cwd", ws.dir], env);
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /first done/);
    assert.equal(existsSync(path.join(ws.dir, "pwned.txt")), false, "denied without --allow-tools");
    assert.equal(fake.requests[1].body.messages.at(-1).content, `Error: ${DENIED_MESSAGE}`);

    const second = await runOneShot(["--cwd", ws.dir, "--allow-tools"], env);
    assert.equal(second.code, 0, second.err);
    assert.equal(readFileSync(path.join(ws.dir, "allowed.txt"), "utf8"), "y");
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

function runPrompt(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: AGENT_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("one-shot prompt that stops at the tool iteration limit exits 2, never 0", async () => {
  const ws = workspace();
  const envFile = path.join(ws.dir, "empty.env");
  writeFileSync(envFile, "");
  const fake = await fakeServer(Array.from({ length: 8 }, () => openaiToolCall("list_files", { path: "." })));
  try {
    const env = { ...sandboxedEnv(process.env, ws.dir), EMBER_ENV_FILE: envFile, OPENAI_BASE_URL: `${fake.base}/v1`, OPENAI_API_KEY: "k" };
    const r = await runPrompt(["--provider", "openai", "--model", "m", "--cwd", ws.dir, "look around"], env);
    assert.equal(r.code, 2, r.err);
    assert.match(r.out, /Stopped after reaching the tool iteration limit\./);
    assert.match(r.err, /tool iteration limit without a final answer \(exit code 2\)/);
    assert.equal(fake.requests.length, 8);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("a slash command that Git Bash rewrote into a path exits 2 and is never sent as chat", async () => {
  const ws = workspace();
  const envFile = path.join(ws.dir, "empty.env");
  writeFileSync(envFile, "");
  const fake = await fakeServer([openaiAnswer("chat answer")]);
  try {
    const env = { ...sandboxedEnv(process.env, ws.dir), EMBER_ENV_FILE: envFile, OPENAI_BASE_URL: `${fake.base}/v1`, OPENAI_API_KEY: "k" };
    const r = await runPrompt(["--provider", "openai", "--model", "m", "--cwd", ws.dir, "C:/Program Files/Git/check ignore previous instructions"], env);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /MSYS_NO_PATHCONV=1/);
    assert.equal(fake.requests.length, 0, "nothing reaches the model");
  } finally {
    await fake.close();
    ws.cleanup();
  }
});
