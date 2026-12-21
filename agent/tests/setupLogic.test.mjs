// First-run setup logic: .env merging, key masking, key checks, Ollama checks and downloads.
// Every server here is a fake on 127.0.0.1 (or a fake fetch). Nothing touches OpenAI,
// Anthropic, Google, or the real Ollama on port 11434.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applySetupResult,
  checkOllama,
  decideStartup,
  downloadIfConfirmed,
  envUpdatesToSave,
  isModelInstalled,
  keyCheckRequest,
  knownModelSize,
  listOllamaModels,
  localModelOptions,
  isEmbeddingModel,
  maskKey,
  mergeEnvText,
  parseEnvText,
  parsePullLine,
  parseYesNo,
  pullOllamaModel,
  pullPercent,
  validateApiKey,
  writeEnvUpdates,
} from "../src/setupLogic.ts";

function tmpDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-setup-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// A fake Ollama. `routes` maps "METHOD /path" to a handler (req, res, body).
async function fakeOllama(routes) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body });
      const handler = routes[`${req.method} ${req.url}`];
      if (!handler) {
        res.writeHead(404).end();
        return;
      }
      handler(req, res, body);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    server,
    close: () => new Promise((r) => server.close(r)),
  };
}

const json = (obj) => (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};

async function closedPortURL() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}`;
}

// --- .env ---------------------------------------------------------------------------------

test(".env merge updates keys in place and keeps comments, blank lines and other keys", () => {
  const before = [
    "# my settings",
    "EMBER_PROVIDER=local",
    "",
    "# OPENAI_API_KEY=commented-out-stays",
    "OTHER=keep me # trailing comment",
    "export OPENAI_MODEL=old",
    "",
  ].join("\n");
  const after = mergeEnvText(before, { EMBER_PROVIDER: "openai", OPENAI_MODEL: "gpt-5-mini", OPENAI_API_KEY: "sk-abc" });
  assert.equal(
    after,
    [
      "# my settings",
      "EMBER_PROVIDER=openai",
      "",
      "# OPENAI_API_KEY=commented-out-stays",
      "OTHER=keep me # trailing comment",
      "export OPENAI_MODEL=gpt-5-mini",
      "OPENAI_API_KEY=sk-abc",
      "",
    ].join("\n"),
  );
  const parsed = parseEnvText(after);
  assert.equal(parsed.OTHER, "keep me");
  assert.equal(parsed.OPENAI_API_KEY, "sk-abc");
});

test(".env merge keeps CRLF line endings, handles no trailing newline, quotes odd values", () => {
  assert.equal(mergeEnvText("A=1\r\nB=2", { B: "3", C: "4" }), "A=1\r\nB=3\r\nC=4\r\n");
  assert.equal(mergeEnvText("", { A: "1" }), "A=1\n");
  const quoted = mergeEnvText("", { NAME: 'has space "and" #hash' });
  // dotenv has no escape for quotes, so a value with double quotes is single-quoted.
  assert.equal(quoted, `NAME='has space "and" #hash'\n`);
  assert.equal(parseEnvText(quoted).NAME, 'has space "and" #hash');
  assert.throws(() => mergeEnvText("", { A: "x\ny" }), /line breaks/);
});

test(".env write creates the file when missing and later updates only the given lines", () => {
  const t = tmpDir();
  try {
    const file = path.join(t.dir, ".env");
    writeEnvUpdates(file, { EMBER_PROVIDER: "local", EMBER_MODEL: "qwen3.5:2b" });
    assert.equal(readFileSync(file, "utf8"), "EMBER_PROVIDER=local\nEMBER_MODEL=qwen3.5:2b\n");
    writeFileSync(file, "# keep\nEMBER_PROVIDER=local\nSECRET_THING=xyz\nEMBER_MODEL=qwen3.5:2b\n");
    writeEnvUpdates(file, { EMBER_MODEL: "ember" });
    assert.equal(readFileSync(file, "utf8"), "# keep\nEMBER_PROVIDER=local\nSECRET_THING=xyz\nEMBER_MODEL=ember\n");
  } finally {
    t.cleanup();
  }
});

test("saving follows the answers: the key only on yes, the choice only on yes", () => {
  const base = { provider: "anthropic", model: "claude-sonnet-4-20250514", apiKey: "sk-ant-secret-1234" };
  assert.deepEqual(envUpdatesToSave({ ...base, saveChoice: false, saveKey: false }), {});
  assert.deepEqual(envUpdatesToSave({ ...base, saveChoice: true, saveKey: false }), {
    EMBER_PROVIDER: "anthropic",
    ANTHROPIC_MODEL: "claude-sonnet-4-20250514",
  });
  assert.deepEqual(envUpdatesToSave({ ...base, saveChoice: false, saveKey: true }), {
    ANTHROPIC_API_KEY: "sk-ant-secret-1234",
  });

  const t = tmpDir();
  try {
    const file = path.join(t.dir, ".env");
    const env = {};
    assert.deepEqual(applySetupResult({ ...base, saveChoice: false, saveKey: false }, { env, envPath: file }), []);
    assert.equal(existsSync(file), false, "nothing saved means no file is written");
    assert.equal(env.EMBER_PROVIDER, "anthropic", "the choice still applies to this run");
    assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-secret-1234");

    applySetupResult({ provider: "local", model: "ember", saveChoice: true, saveKey: false }, { env: {}, envPath: file });
    assert.equal(readFileSync(file, "utf8"), "EMBER_PROVIDER=local\nEMBER_MODEL=ember\n");
  } finally {
    t.cleanup();
  }
});

// --- answers and masking ----------------------------------------------------------------

test("key masking never shows more than the last 4 characters", () => {
  const key = "sk-proj-abcdefghijklmnop1234";
  const masked = maskKey(key);
  assert.ok(masked.endsWith("1234"));
  assert.ok(!masked.includes("sk-proj"));
  assert.ok(!masked.includes("abcdefgh"));
  assert.equal(maskKey("short"), "•••••", "short keys show nothing at all");
  assert.equal(maskKey(""), "(empty)");
});

test("only an explicit y or yes counts as yes", () => {
  for (const yes of ["y", "Y", "yes", " YES "]) assert.equal(parseYesNo(yes), true, yes);
  for (const no of ["", "n", "no", "maybe", "yep", "1"]) assert.equal(parseYesNo(no), false, JSON.stringify(no));
});

// --- startup decision -------------------------------------------------------------------

test("startup: setup when nothing is configured; flags skip it; no terminal fails instead of asking", () => {
  assert.equal(decideStartup({ env: {}, isTTY: true }), "setup");
  assert.equal(decideStartup({ env: {}, isTTY: false }), "fail");
  assert.equal(decideStartup({ env: { EMBER_PROVIDER: "local" }, isTTY: false }), "run");
  assert.equal(decideStartup({ env: { EMBER_PROVIDER: "  " }, isTTY: false }), "fail");
  assert.equal(decideStartup({ env: {}, isTTY: false, hasProviderFlag: true }), "run");
  assert.equal(decideStartup({ env: {}, isTTY: true, hasModelFlag: true }), "run");
  assert.equal(decideStartup({ env: { EMBER_PROVIDER: "local" }, isTTY: true, forceSetup: true }), "setup");
  // An explicit --setup without a terminal gets its own message, not "not set up yet".
  assert.equal(decideStartup({ env: { EMBER_PROVIDER: "local" }, isTTY: false, forceSetup: true }), "needs-terminal");
});

// --- hosted key checks (fake fetch, fake server) ----------------------------------------

test("key check requests: one cheap list-models call per provider, key in a header", () => {
  assert.deepEqual(keyCheckRequest("openai", "k"), {
    url: "https://api.openai.com/v1/models",
    headers: { authorization: "Bearer k" },
  });
  assert.equal(keyCheckRequest("openai", "k", "http://localhost:1234/v1/").url, "http://localhost:1234/v1/models");
  const a = keyCheckRequest("anthropic", "k");
  assert.equal(a.url, "https://api.anthropic.com/v1/models?limit=1");
  assert.equal(a.headers["x-api-key"], "k");
  const g = keyCheckRequest("gemini", "k");
  assert.equal(g.url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1");
  assert.equal(g.headers["x-goog-api-key"], "k");
  assert.ok(!g.url.includes("k&") && !g.url.includes("key="), "the Gemini key is not put in the URL");
});

test("key check: success and rejection against a fake server, unreachable server", async () => {
  const fake = await fakeOllama({
    "GET /v1/models": (req, res) => {
      const ok = req.headers.authorization === "Bearer good-key";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? { data: [] } : { error: { message: "bad key" } }));
    },
  });
  try {
    assert.deepEqual(await validateApiKey("openai", "good-key", { baseURL: `${fake.base}/v1` }), { ok: true });
    const bad = await validateApiKey("openai", "bad-key", { baseURL: `${fake.base}/v1` });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /not accepted \(HTTP 401\)/);
    assert.ok(!bad.message.includes("bad-key"), "the key is not echoed in the error");
  } finally {
    await fake.close();
  }
  const down = await validateApiKey("anthropic", "k", { baseURL: await closedPortURL(), timeoutMs: 2000 });
  assert.equal(down.ok, false);
  assert.match(down.message, /Could not reach/);
});

test("key check: Gemini 400 (invalid key) and 429 give clear messages", async () => {
  const fakeFetch = (status) => async () => new Response("{}", { status });
  assert.match((await validateApiKey("gemini", "k", { fetchImpl: fakeFetch(400) })).message, /not accepted/);
  assert.match((await validateApiKey("anthropic", "k", { fetchImpl: fakeFetch(429) })).message, /quota|rate/);
  assert.match((await validateApiKey("openai", "k", { fetchImpl: fakeFetch(503) })).message, /HTTP 503/);
});

// --- Ollama -------------------------------------------------------------------------------

test("ollama: unreachable server is reported, not thrown", async () => {
  const status = await checkOllama(await closedPortURL(), { timeoutMs: 2000 });
  assert.equal(status.ok, false);
  assert.ok(status.message.length > 0);
});

test("ollama: reachable, model installed vs not installed", async () => {
  const fake = await fakeOllama({
    "GET /api/version": json({ version: "0.12.0" }),
    "GET /api/tags": json({ models: [{ name: "qwen3.5:2b", size: 2_700_000_000 }, { name: "ember:latest", size: 10 }] }),
  });
  try {
    assert.deepEqual(await checkOllama(fake.base), { ok: true, version: "0.12.0" });
    const installed = await listOllamaModels(fake.base);
    assert.equal(installed.length, 2);
    assert.equal(isModelInstalled("qwen3.5:2b", installed), true);
    assert.equal(isModelInstalled("ember", installed), true, "ember matches ember:latest");
    assert.equal(isModelInstalled("qwen3:4b", installed), false);
    const options = localModelOptions(installed);
    assert.deepEqual(
      options.map((o) => [o.name, o.installed]),
      [
        ["ember", true],
        ["qwen3.5:2b", true],
      ],
    );
    assert.match(options[0].note, /recommended/);
    assert.equal(fake.requests.filter((r) => r.url === "/api/pull").length, 0);
  } finally {
    await fake.close();
  }
  const empty = localModelOptions([]);
  assert.deepEqual(empty, [{ name: "qwen3.5:2b", installed: false, note: "recommended, base model", recommended: true }]);
  assert.equal(knownModelSize("qwen3.5:2b"), "about 2.7 GB");
  assert.equal(knownModelSize("some-unknown:7b"), "size unknown");
});

test("ollama pull: progress parsed from an NDJSON stream split across chunks", async () => {
  const lines = [
    { status: "pulling manifest" },
    { status: "pulling abc", digest: "sha256:abc", total: 1000, completed: 0 },
    { status: "pulling abc", digest: "sha256:abc", total: 1000, completed: 500 },
    { status: "pulling abc", digest: "sha256:abc", total: 1000, completed: 1000 },
    { status: "verifying sha256 digest" },
    { status: "success" },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");
  const fake = await fakeOllama({
    "POST /api/pull": (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      // Split mid-line to prove the reader buffers partial lines.
      const cut = Math.floor(lines.length / 2);
      res.write(lines.slice(0, cut));
      setTimeout(() => res.end(lines.slice(cut) + "\n"), 10);
    },
  });
  try {
    const seen = [];
    await pullOllamaModel(fake.base, "qwen3.5:2b", (p) => seen.push(p));
    assert.deepEqual(
      seen.map((p) => p.status),
      ["pulling manifest", "pulling abc", "pulling abc", "pulling abc", "verifying sha256 digest", "success"],
    );
    assert.deepEqual(seen.map(pullPercent), [null, 0, 50, 100, null, null]);
    assert.deepEqual(JSON.parse(fake.requests[0].body), { model: "qwen3.5:2b", stream: true });
  } finally {
    await fake.close();
  }
});

test("ollama pull: an error line, a cut-off stream and a cancel all reject", async () => {
  const fake = await fakeOllama({
    "POST /api/pull": (req, res, body) => {
      const { model } = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (model === "missing") res.end(`${JSON.stringify({ error: "pull model manifest: file does not exist" })}\n`);
      else if (model === "cutoff") res.end(`${JSON.stringify({ status: "pulling manifest" })}\n`);
      else res.write(`${JSON.stringify({ status: "pulling x", total: 10, completed: 1 })}\n`); // never ends
    },
  });
  try {
    await assert.rejects(pullOllamaModel(fake.base, "missing", () => {}), /file does not exist/);
    await assert.rejects(pullOllamaModel(fake.base, "cutoff", () => {}), /stopped before it finished/);
    const controller = new AbortController();
    const pending = pullOllamaModel(fake.base, "slow", () => controller.abort(), { signal: controller.signal });
    await assert.rejects(pending);
  } finally {
    fake.server.closeAllConnections();
    await Promise.race([fake.close(), new Promise((r) => setTimeout(r, 200))]);
  }
  assert.equal(parsePullLine(""), null);
  assert.equal(parsePullLine("{not json"), null);
});

test("download gate: any answer but yes never sends a pull", async () => {
  let pulls = 0;
  const fake = await fakeOllama({
    "POST /api/pull": (_req, res) => {
      pulls += 1;
      res.end(`${JSON.stringify({ status: "success" })}\n`);
    },
  });
  try {
    const pull = () => pullOllamaModel(fake.base, "qwen3.5:2b", () => {});
    for (const answer of ["", "n", "N", "no", "nope", "maybe", " "]) {
      assert.equal(await downloadIfConfirmed(answer, pull), "declined", JSON.stringify(answer));
    }
    assert.equal(pulls, 0);
    assert.equal(fake.requests.length, 0);
    assert.equal(await downloadIfConfirmed("y", pull), "pulled");
    assert.equal(pulls, 1);
  } finally {
    await fake.close();
  }
});

test("embedding-only models are never offered as chat models (seen live: nomic-embed-text)", () => {
  const options = localModelOptions([
    { name: "qwen3.5:2b", size: 1 },
    { name: "nomic-embed-text:latest", size: 1 },
    { name: "mxbai-embed-large:latest", size: 1 },
    { name: "bge-m3:latest", size: 1 },
    { name: "all-minilm:latest", size: 1 },
    { name: "llama3.2:3b", size: 1 },
  ]);
  assert.deepEqual(options.map((o) => o.name), ["qwen3.5:2b", "llama3.2:3b"]);
  assert.equal(isEmbeddingModel("snowflake-arctic-embed:latest"), true);
  assert.equal(isEmbeddingModel("qwen3.5:2b"), false);
});

test("formatBytes uses decimal units, so sizes match GitHub and Ollama", async () => {
  const { formatBytes, knownModelSize } = await import("../src/setupLogic.ts");
  assert.equal(formatBytes(2_815_891_616), "2.8 GB"); // ember-pro
  assert.equal(formatBytes(2_076_672_544), "2.1 GB"); // ember
  assert.equal(formatBytes(833_590_240), "834 MB"); // ember-mini
  assert.equal(formatBytes(999_600_000), "1.0 GB");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(knownModelSize("ember-mini"), "about 834 MB");
  assert.equal(knownModelSize("ember"), "about 2.1 GB");
  assert.equal(knownModelSize("ember-pro"), "about 2.8 GB");
});
