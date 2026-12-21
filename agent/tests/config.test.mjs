import "./testEnv.mjs";
import test from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.ts";

test("local Ollama is the default and needs no API key", () => {
  const c = loadConfig(undefined, {});
  assert.equal(c.provider, "local");
  assert.equal(c.model, "qwen3.5:2b");
  assert.equal(c.baseURL, "http://127.0.0.1:11434");
  assert.equal(loadConfig(undefined, { EMBER_MODEL: "ember", OLLAMA_BASE_URL: "http://h:1/" }).baseURL, "http://h:1");
  assert.equal(loadConfig({ model: "x" }, { EMBER_MODEL: "ember" }).model, "x");
});

test("EMBER_PROVIDER picks the provider; hosted providers need keys; .env.example values load", () => {
  assert.equal(loadConfig(undefined, { EMBER_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k" }).provider, "anthropic");
  assert.equal(loadConfig(undefined, { EMBER_PROVIDER: "local", ANTHROPIC_COMPAT_PROVIDER: "openai" }).provider, "local");
  assert.throws(() => loadConfig({ provider: "anthropic" }, {}), /ANTHROPIC_API_KEY/);
  assert.equal(loadConfig({ provider: "gemini" }, { GEMINI_API_KEY: "k" }).model, "gemini-helium");
  assert.throws(() => loadConfig(undefined, { EMBER_PROVIDER: "bogus" }), /EMBER_PROVIDER/);
});

test("openai provider: defaults, missing key, localhost placeholder key, bad URL", () => {
  const c = loadConfig({ provider: "openai" }, { OPENAI_API_KEY: "sk-test" });
  assert.equal(c.provider, "openai");
  assert.equal(c.model, "gpt-6.2-sol");
  assert.equal(c.baseURL, "https://api.openai.com/v1");
  assert.equal(c.apiKey, "sk-test");
  assert.equal(loadConfig(undefined, { EMBER_PROVIDER: "openai", OPENAI_API_KEY: "k", OPENAI_MODEL: "m" }).model, "m");
  assert.equal(
    loadConfig({ provider: "openai" }, { OPENROUTER_API_KEY: "k", OPENAI_BASE_URL: "https://openrouter.ai/api/v1//" }).baseURL,
    "https://openrouter.ai/api/v1",
  );

  assert.throws(() => loadConfig({ provider: "openai" }, {}), /OPENAI_API_KEY is required/);
  assert.throws(
    () => loadConfig({ provider: "openai" }, { OPENAI_BASE_URL: "https://api.groq.com/openai/v1" }),
    /GROQ_API_KEY is required for Groq/,
  );

  for (const base of ["http://localhost:1234/v1", "http://127.0.0.1:11434/v1/"]) {
    const local = loadConfig({ provider: "openai" }, { OPENAI_BASE_URL: base });
    assert.ok(local.apiKey.length > 0, base);
    assert.equal(local.baseURL, base.replace(/\/+$/, ""));
  }

  assert.throws(() => loadConfig({ provider: "openai" }, { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "not a url" }), /OPENAI_BASE_URL/);
  assert.throws(() => loadConfig({ provider: "openai" }, { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "ftp://x/v1" }), /OPENAI_BASE_URL/);
  // A bad OPENAI_BASE_URL does not break the local default.
  assert.equal(loadConfig(undefined, { OPENAI_BASE_URL: "not a url" }).provider, "local");
});

test("openai provider: plain http is refused unless the server is on this machine", () => {
  for (const base of ["http://api.example.com/v1", "http://192.168.1.5:1234/v1", "http://localhost.evil.com/v1"]) {
    assert.throws(() => loadConfig({ provider: "openai" }, { OPENAI_API_KEY: "k", OPENAI_BASE_URL: base }), /https/, base);
  }
  for (const base of ["http://localhost:1234/v1", "http://127.0.0.1:11434/v1", "http://[::1]:8080/v1", "https://api.example.com/v1"]) {
    assert.equal(loadConfig({ provider: "openai" }, { OPENAI_API_KEY: "k", OPENAI_BASE_URL: base }).baseURL, base, base);
  }
});

test("openai provider: local servers default to reasoning_effort none; hosted stays unset unless configured", () => {
  const local = loadConfig({ provider: "openai" }, { OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" });
  assert.equal(local.reasoningEffort, "none");
  const hosted = loadConfig({ provider: "openai" }, { OPENAI_API_KEY: "k" });
  assert.equal(hosted.reasoningEffort, undefined);
  const set = loadConfig({ provider: "openai" }, { OPENAI_API_KEY: "k", OPENAI_REASONING_EFFORT: "minimal" });
  assert.equal(set.reasoningEffort, "minimal");
  const off = loadConfig({ provider: "openai" }, { OPENAI_BASE_URL: "http://localhost:1234/v1", OPENAI_REASONING_EFFORT: "" });
  assert.equal(off.reasoningEffort, undefined);
});
