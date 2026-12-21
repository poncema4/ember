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
  assert.equal(loadConfig({ provider: "gemini" }, { GEMINI_API_KEY: "k" }).model, "gemini-2.5-flash");
  assert.throws(() => loadConfig(undefined, { EMBER_PROVIDER: "openai" }), /EMBER_PROVIDER/);
});
