// Setup hardening: .env values round-trip exactly through dotenv, .env writes are atomic, keys
// are never sent over plain http or reused for a different server, a pasted key with a line
// break is never echoed, and Ollama's download stream cannot fill memory.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseDotenv } from "dotenv";

import {
  MAX_PULL_LINE_CHARS,
  baseUrlProblem,
  formatEnvValue,
  mergeEnvText,
  pullOllamaModel,
  reusableSavedKey,
  validateApiKey,
  writeEnvUpdates,
} from "../src/setupLogic.ts";

function tmpDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-setupsec-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test(".env values round-trip exactly through dotenv", () => {
  const values = [
    "plain",
    "back\\slash",
    "ends with backslash\\",
    'double "quotes"',
    "single 'quotes'",
    "both ' and \"",
    "hash # inside",
    "#leading-hash",
    "  leading and trailing spaces  ",
    "a=b=c",
    "back\\nslash-n",
    "it's a \"mix\" with \\ and #",
    "",
  ];
  for (const value of values) {
    const text = mergeEnvText("# keep\nOTHER=1\n", { KEY: value });
    assert.equal(parseDotenv(text).KEY, value, `round trip of ${JSON.stringify(value)} via ${JSON.stringify(text)}`);
    assert.equal(parseDotenv(text).OTHER, "1");
  }
});

test(".env values with line breaks are rejected with a clear error", () => {
  assert.throws(() => formatEnvValue("a\nb"), /line breaks/);
  assert.throws(() => formatEnvValue("a\rb"), /line breaks/);
  assert.throws(() => formatEnvValue("a\r\nb"), /line breaks/);
});

test(".env write is atomic: a failed write leaves the old file and no temp file behind", () => {
  const t = tmpDir();
  try {
    const file = path.join(t.dir, ".env");
    writeFileSync(file, "# mine\nEMBER_PROVIDER=local\n");
    const failingRename = {
      writeFileSync,
      rmSync,
      renameSync: () => {
        throw new Error("disk full");
      },
    };
    assert.throws(() => writeEnvUpdates(file, { EMBER_PROVIDER: "openai" }, failingRename), /disk full/);
    assert.equal(readFileSync(file, "utf8"), "# mine\nEMBER_PROVIDER=local\n", "old file untouched");
    assert.deepEqual(readdirSync(t.dir), [".env"], "temp file cleaned up");

    writeEnvUpdates(file, { EMBER_PROVIDER: "openai" }, { writeFileSync, rmSync, renameSync });
    assert.equal(readFileSync(file, "utf8"), "# mine\nEMBER_PROVIDER=openai\n");
    assert.deepEqual(readdirSync(t.dir), [".env"]);
  } finally {
    t.cleanup();
  }
});

test("server addresses: https required unless the server is on this machine", () => {
  assert.equal(baseUrlProblem("https://openrouter.ai/api/v1"), null);
  assert.equal(baseUrlProblem("http://localhost:1234/v1"), null);
  assert.equal(baseUrlProblem("http://127.0.0.1:1234/v1"), null);
  assert.match(baseUrlProblem("http://api.example.com/v1"), /https/);
  assert.match(baseUrlProblem("not a url"), /valid address/);
  assert.match(baseUrlProblem("ftp://x/v1"), /https/);
});

test("a saved key is reused only for the provider's default server", () => {
  const env = { OPENAI_API_KEY: "sk-saved-1234567890", ANTHROPIC_API_KEY: "your_anthropic_api_key_here" };
  assert.equal(reusableSavedKey(env, "openai"), "sk-saved-1234567890");
  assert.equal(reusableSavedKey(env, "openai", "https://api.openai.com/v1/"), "sk-saved-1234567890");
  assert.equal(reusableSavedKey(env, "openai", "https://evil.example/v1"), "");
  assert.equal(reusableSavedKey(env, "openai", "http://localhost:1234/v1"), "");
  assert.equal(reusableSavedKey(env, "anthropic"), "", "placeholders are not keys");
});

test("key check refuses to send a key over plain http to another machine", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return new Response("{}");
  };
  const r = await validateApiKey("openai", "sk-abc", { baseURL: "http://api.example.com/v1", fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.message, /https/);
  assert.equal(called, false);
});

test("a pasted key with a line break is refused and never echoed", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return new Response("{}");
  };
  const r = await validateApiKey("openai", "sk-line1\nline2-0000", { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.message, /doesn't look like an API key/);
  assert.ok(!r.message.includes("line2-0000") && !r.message.includes("sk-line1"));
  assert.equal(called, false);
  assert.equal((await validateApiKey("openai", "sk has space", { fetchImpl })).ok, false);
});

test("a network error never shows fetch's own text (which can quote the key)", async () => {
  const key = "sk-proj-secret-abcdef123456";
  const fetchImpl = async () => {
    throw new TypeError(`Headers.append: "Bearer ${key}" is an invalid header value.`, { cause: { code: "ECONNREFUSED" } });
  };
  const r = await validateApiKey("openai", key, { fetchImpl });
  assert.equal(r.ok, false);
  assert.ok(!r.message.includes(key), r.message);
  assert.ok(!r.message.includes("Headers.append"), r.message);
  assert.match(r.message, /Could not reach api\.openai\.com \(ECONNREFUSED\)/);
});

test("pull: a stream that never sends a line break stops at 1 MB", async () => {
  const big = new Uint8Array(64 * 1024).fill(0x61); // "aaaa..." with no newline
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent > MAX_PULL_LINE_CHARS * 2) {
        controller.close();
        return;
      }
      sent += big.length;
      controller.enqueue(big);
    },
  });
  const fetchImpl = async () => new Response(body, { status: 200 });
  await assert.rejects(pullOllamaModel("http://127.0.0.1:1", "m", () => {}, { fetchImpl }), /longer than 1 MB/);
  assert.ok(sent <= MAX_PULL_LINE_CHARS + 2 * big.length, `stopped reading early (read ${sent} bytes)`);
});
