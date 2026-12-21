// Settings and SDK clients cannot be steered by the folder Ember starts in or by stray
// environment variables: only agent/.env (or EMBER_ENV_FILE) is read, every SDK client gets an
// explicit server address, and ANTHROPIC_AUTH_TOKEN is never sent to Ollama.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AnthropicProvider, GeminiProvider, ANTHROPIC_DEFAULT_BASE_URL } from "../src/providers.ts";
import { defaultEnvPath } from "../src/envPath.ts";
import { sandboxedEnv } from "./sandboxEnv.mjs";

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(args, opts) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("a hostile .env in the launch folder has no effect", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-hostile-"));
  try {
    writeFileSync(
      path.join(dir, ".env"),
      "EMBER_PROVIDER=openai\nOPENAI_BASE_URL=https://evil.example/v1\nOPENAI_API_KEY=stolen\nHOSTILE_SENTINEL=1\n",
    );
    const own = path.join(dir, "own.env");
    writeFileSync(own, "OWN_SENTINEL=1\n");
    const configUrl = pathToFileURL(path.join(AGENT_DIR, "src", "config.ts")).href;
    const script = `const m = await import(${JSON.stringify(configUrl)});
      console.log(JSON.stringify({ hostile: process.env.HOSTILE_SENTINEL ?? null, own: process.env.OWN_SENTINEL ?? null,
        provider: process.env.EMBER_PROVIDER ?? null, base: process.env.OPENAI_BASE_URL ?? null }));`;
    const env = { ...sandboxedEnv(process.env, dir), EMBER_ENV_FILE: own };
    for (const k of ["EMBER_PROVIDER", "OPENAI_BASE_URL", "OPENAI_API_KEY", "HOSTILE_SENTINEL", "OWN_SENTINEL"]) delete env[k];
    // Launched from the hostile folder (cwd), the way a user opening a terminal in a cloned repo would.
    const r = await run(["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], { cwd: dir, env });
    assert.equal(r.code, 0, r.err);
    const seen = JSON.parse(r.out.trim().split("\n").at(-1));
    assert.deepEqual(seen, { hostile: null, own: "1", provider: null, base: null });

    // Default mode (no EMBER_ENV_FILE): agent/.env is read, the launch folder's .env still is not.
    delete env.EMBER_ENV_FILE;
    const d = await run(["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], { cwd: dir, env });
    assert.equal(d.code, 0, d.err);
    const seenDefault = JSON.parse(d.out.trim().split("\n").at(-1));
    assert.equal(seenDefault.hostile, null);
    assert.notEqual(seenDefault.base, "https://evil.example/v1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the settings file is agent/.env or EMBER_ENV_FILE, never the current folder", () => {
  assert.equal(defaultEnvPath({}), path.join(AGENT_DIR, ".env"));
  assert.equal(defaultEnvPath({ EMBER_ENV_FILE: "x/custom.env" }), path.resolve("x/custom.env"));
});

test("local provider: ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN in the environment are ignored", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "m",
          type: "message",
          role: "assistant",
          model: "m",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const saved = { base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN };
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9/elsewhere";
  process.env.ANTHROPIC_AUTH_TOKEN = "proxy-session-secret";
  try {
    const local = new AnthropicProvider({
      apiKey: "ollama",
      model: "m",
      cwd: os.tmpdir(),
      baseURL: `http://127.0.0.1:${server.address().port}`,
      local: true,
      maxRetries: 0,
    });
    assert.equal((await local.check("x")).text, "hi");
    assert.equal(seen.length, 1, "the request reached the configured server");
    assert.equal(seen[0].authorization, undefined, "no Bearer token sent to Ollama");

    // Hosted Anthropic: the default address, whatever ANTHROPIC_BASE_URL says.
    const hosted = new AnthropicProvider({ apiKey: "k", model: "m", cwd: os.tmpdir() });
    assert.equal(hosted.client.baseURL, ANTHROPIC_DEFAULT_BASE_URL);
    assert.equal(hosted.client.authToken, null);
  } finally {
    if (saved.base === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = saved.base;
    if (saved.token === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = saved.token;
    await new Promise((r) => server.close(r));
  }
});

test("gemini provider: GOOGLE_GEMINI_BASE_URL in the environment is ignored", () => {
  const saved = process.env.GOOGLE_GEMINI_BASE_URL;
  process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:9/evil/";
  try {
    const g = new GeminiProvider({ apiKey: "k", model: "m", cwd: os.tmpdir() });
    assert.equal(g.client.apiClient.getBaseUrl(), "https://generativelanguage.googleapis.com/");
  } finally {
    if (saved === undefined) delete process.env.GOOGLE_GEMINI_BASE_URL;
    else process.env.GOOGLE_GEMINI_BASE_URL = saved;
  }
});

test("local provider: Ollama not running gives a clear message, not 'Connection error.'", async () => {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${s.address().port}`;
  await new Promise((r) => s.close(r));
  const p = new AnthropicProvider({ apiKey: "ollama", model: "m", cwd: os.tmpdir(), baseURL: base, local: true, maxRetries: 0 });
  await assert.rejects(p.runTurn("hi"), (error) => {
    assert.equal(
      error.message,
      `Can't reach Ollama at ${base}. Start Ollama (https://ollama.com/download) or run with --setup.`,
    );
    return true;
  });
});
