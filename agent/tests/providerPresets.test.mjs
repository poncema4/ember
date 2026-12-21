// Provider presets on setup's first screen: the table, what setup saves for a preset, how the
// config reads it back, and the exact request each preset sends. Fetch is always a fake: no real
// network, no real keys.

import "./testEnv.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { PROVIDER_CHOICES, choiceById, presetForBaseURL } from "../src/presets.ts";
import { applySetupResult, envUpdatesToSave, keyCheckRequest, reusableSavedKey, sessionEnv, validateApiKey } from "../src/setupLogic.ts";
import { loadConfig } from "../src/config.ts";
import { OpenAIProvider } from "../src/providers.ts";

const PRESETS = ["deepseek", "groq", "kimi", "openai", "openrouter", "qwen"];

test("preset table: every OpenAI-compatible preset has an https base URL, a key variable, a default model and a source", () => {
  for (const id of PRESETS) {
    const c = choiceById(id);
    assert.equal(c.provider, "openai", id);
    assert.match(c.baseURL ?? "", /^https:\/\/[a-z0-9.-]+(\/|$)/, `${id} base URL`);
    assert.match(c.keyVar ?? "", /^[A-Z][A-Z0-9_]*_API_KEY$/, `${id} key variable`);
    assert.ok(c.defaultModel, `${id} default model`);
    assert.equal(c.models[0], c.defaultModel, `${id}: the default is offered first`);
    assert.equal(c.modelVar, "OPENAI_MODEL");
    assert.match(c.source ?? "", /^https:\/\//, `${id} source`);
    assert.equal(presetForBaseURL(c.baseURL)?.id, id, `${id} is found again from its address`);
  }
  assert.deepEqual(
    PRESETS.map((id) => [id, choiceById(id).baseURL, choiceById(id).keyVar, choiceById(id).defaultModel]),
    [
      ["deepseek", "https://api.deepseek.com", "DEEPSEEK_API_KEY", "deepseek-flash"],
      ["groq", "https://api.groq.com/openai/v1", "GROQ_API_KEY", "openai/gpt-oss-120b"],
      ["kimi", "https://api.moonshot.ai/v1", "MOONSHOT_API_KEY", "kimi-k3.1-pro"],
      ["openai", "https://api.openai.com/v1", "OPENAI_API_KEY", "gpt-6.2-sol"],
      ["openrouter", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", "moonshotai/kimi-k3.1-pro"],
      ["qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "DASHSCOPE_API_KEY", "qwen3.7-plus"],
    ],
  );
});

test("preset table: Local first, cloud entries alphabetical, Other last; key variables are distinct", () => {
  const ids = PROVIDER_CHOICES.map((c) => c.id);
  assert.equal(ids[0], "local");
  assert.equal(ids.at(-1), "custom");
  const cloud = PROVIDER_CHOICES.slice(1, -1).map((c) => c.label.toLowerCase());
  assert.deepEqual(cloud, [...cloud].sort());
  const keyVars = PROVIDER_CHOICES.filter((c) => c.id !== "custom" && c.keyVar).map((c) => c.keyVar);
  assert.equal(new Set(keyVars).size, keyVars.length);
});

test("presetForBaseURL: only an https address on the preset's host matches", () => {
  assert.equal(presetForBaseURL("https://api.moonshot.ai/v1/")?.id, "kimi");
  assert.equal(presetForBaseURL("https://API.DEEPSEEK.COM/v1")?.id, "deepseek");
  assert.equal(presetForBaseURL("http://api.moonshot.ai/v1"), undefined);
  assert.equal(presetForBaseURL("https://api.moonshot.ai.evil.example/v1"), undefined);
  assert.equal(presetForBaseURL("http://localhost:1234/v1"), undefined);
  assert.equal(presetForBaseURL(undefined), undefined);
});

test("a preset's key goes in its own variable and is saved only with a yes", () => {
  const r = {
    provider: "openai",
    preset: "kimi",
    model: "kimi-k3.1-pro",
    apiKey: "sk-moon-1234567890",
    baseURL: "https://api.moonshot.ai/v1",
    saveChoice: true,
    saveKey: false,
  };
  assert.deepEqual(sessionEnv(r), {
    EMBER_PROVIDER: "openai",
    OPENAI_MODEL: "kimi-k3.1-pro",
    MOONSHOT_API_KEY: "sk-moon-1234567890",
    OPENAI_BASE_URL: "https://api.moonshot.ai/v1",
  });
  assert.deepEqual(envUpdatesToSave(r), {
    EMBER_PROVIDER: "openai",
    OPENAI_MODEL: "kimi-k3.1-pro",
    OPENAI_BASE_URL: "https://api.moonshot.ai/v1",
  });
  assert.equal(envUpdatesToSave({ ...r, saveChoice: false, saveKey: true }).MOONSHOT_API_KEY, "sk-moon-1234567890");
  // An address typed under "Other" that belongs to a preset uses that preset's variable too.
  assert.ok("OPENROUTER_API_KEY" in sessionEnv({ ...r, preset: "custom", baseURL: "https://openrouter.ai/api/v1" }));
});

test("config written for a preset reads back: right server, right key, nothing local-only", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-preset-"));
  try {
    const envPath = path.join(dir, ".env");
    const env = {};
    const r = {
      provider: "openai",
      preset: "qwen",
      model: "qwen3.7-plus",
      apiKey: "sk-dash-1234567890",
      baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      saveChoice: true,
      saveKey: true,
    };
    // The key goes to the per-user keys file (here inside the temporary folder), never envPath.
    const keysPath = path.join(dir, "user", "ember", "keys.env");
    applySetupResult(r, { env, envPath, keysPath, restrict: () => {} });
    const saved = readFileSync(envPath, "utf8");
    assert.match(readFileSync(keysPath, "utf8"), /^DASHSCOPE_API_KEY=sk-dash-1234567890$/m);
    assert.doesNotMatch(saved, /API_KEY/);
    assert.match(saved, /^OPENAI_BASE_URL=https:\/\/dashscope-intl\.aliyuncs\.com\/compatible-mode\/v1$/m);
    assert.doesNotMatch(saved, /OPENAI_API_KEY/);
    const c = loadConfig(undefined, env);
    assert.deepEqual(c, {
      provider: "openai",
      apiKey: "sk-dash-1234567890",
      model: "qwen3.7-plus",
      baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    });
    assert.equal(c.reasoningEffort, undefined, 'no reasoning_effort "none" for a cloud server');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: a preset server never falls back to OPENAI_API_KEY", () => {
  const env = { EMBER_PROVIDER: "openai", OPENAI_BASE_URL: "https://api.moonshot.ai/v1", OPENAI_API_KEY: "sk-openai-real" };
  assert.throws(() => loadConfig(undefined, env), /MOONSHOT_API_KEY is required for Kimi/);
  assert.equal(loadConfig(undefined, { ...env, MOONSHOT_API_KEY: "sk-moon" }).apiKey, "sk-moon");
  // OpenAI itself and unknown servers keep using OPENAI_API_KEY.
  assert.equal(loadConfig(undefined, { ...env, OPENAI_BASE_URL: "https://api.openai.com/v1" }).apiKey, "sk-openai-real");
  assert.equal(loadConfig(undefined, { ...env, OPENAI_BASE_URL: "https://gateway.example/v1" }).apiKey, "sk-openai-real");
});

test("saved keys are offered only for their own preset server", () => {
  const env = { OPENAI_API_KEY: "sk-openai-1234567890", GROQ_API_KEY: "gsk-1234567890abcd" };
  assert.equal(reusableSavedKey(env, "openai", "https://api.groq.com/openai/v1"), "gsk-1234567890abcd");
  assert.equal(reusableSavedKey(env, "openai", "https://api.moonshot.ai/v1"), "");
  assert.equal(reusableSavedKey(env, "openai", "https://api.openai.com/v1"), "sk-openai-1234567890");
});

test("key check per preset: Bearer key; OpenRouter and Qwen ask their documented endpoint", async () => {
  const expected = {
    deepseek: "https://api.deepseek.com/models",
    groq: "https://api.groq.com/openai/v1/models",
    kimi: "https://api.moonshot.ai/v1/models",
    openai: "https://api.openai.com/v1/models",
    openrouter: "https://openrouter.ai/api/v1/key",
    qwen: "https://dashscope-intl.aliyuncs.com/api/v1/models?page_size=1",
  };
  for (const id of PRESETS) {
    const base = choiceById(id).baseURL;
    assert.deepEqual(keyCheckRequest("openai", "k-1", base), { url: expected[id], headers: { authorization: "Bearer k-1" } }, id);
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push([url, init.headers.authorization]);
      return new Response("{}", { status: 401 });
    };
    const r = await validateApiKey("openai", "k-bad", { baseURL: base, fetchImpl });
    assert.equal(r.ok, false);
    assert.match(r.message, /not accepted \(HTTP 401\)/);
    assert.deepEqual(seen, [[expected[id], "Bearer k-bad"]]);
  }
});

// --- the requests the chat client sends to each preset --------------------------------------

function fakeFetch(replies) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const reply = replies.shift() ?? { choices: [{ message: { role: "assistant", content: "ok" } }] };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { requests, fetchImpl };
}

function client(id, fetchImpl, mode = "quick") {
  const c = choiceById(id);
  return new OpenAIProvider({ apiKey: `key-${id}`, model: c.defaultModel, cwd: os.tmpdir(), baseURL: c.baseURL, fetchImpl, mode });
}

const LOCAL_ONLY = ["reasoning_effort"];

test("request shape per preset: URL, Bearer key, model, and only the documented extras", async () => {
  const quickExtras = {
    deepseek: { thinking: { type: "disabled" } },
    qwen: { enable_thinking: false },
  };
  for (const id of PRESETS) {
    const { requests, fetchImpl } = fakeFetch([]);
    const p = client(id, fetchImpl);
    await p.runTurn("hi");
    await p.check("is this safe?");
    assert.equal(requests.length, 2, id);
    for (const r of requests) {
      assert.equal(r.url, `${choiceById(id).baseURL}/chat/completions`, id);
      assert.equal(r.headers.authorization, `Bearer key-${id}`);
      assert.equal(r.body.model, choiceById(id).defaultModel);
      for (const k of LOCAL_ONLY) assert.ok(!(k in r.body), `${id} must not get ${k}`);
      for (const [k, v] of Object.entries(quickExtras[id] ?? {})) assert.deepEqual(r.body[k], v, `${id} quick ${k}`);
      if (!quickExtras[id]) assert.ok(!("thinking" in r.body) && !("enable_thinking" in r.body), `${id} gets no thinking switch`);
      // OpenRouter's optional ranking headers are not sent.
      assert.ok(!("HTTP-Referer" in r.headers) && !("X-OpenRouter-Title" in r.headers));
    }
    // Deep mode leaves thinking at the provider's default.
    const deep = fakeFetch([]);
    await client(id, deep.fetchImpl, "deep").runTurn("hi");
    assert.ok(!("thinking" in deep.requests[0].body) && !("enable_thinking" in deep.requests[0].body), `${id} deep`);
  }
});

test("reasoning_content and reasoning_details come back on the next request of a tool conversation", async () => {
  const toolTurn = {
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          reasoning_content: "I should list the files first.",
          reasoning_details: [{ type: "reasoning.text", text: "list first" }],
          tool_calls: [{ id: "c1", type: "function", function: { name: "list_files", arguments: "{}" } }],
        },
      },
    ],
  };
  const { requests, fetchImpl } = fakeFetch([toolTurn]);
  const p = client("kimi", fetchImpl);
  await p.runTurn("what is here?");
  assert.equal(requests.length, 2);
  const assistant = requests[1].body.messages.find((m) => m.role === "assistant");
  assert.equal(assistant.reasoning_content, "I should list the files first.");
  assert.deepEqual(assistant.reasoning_details, [{ type: "reasoning.text", text: "list first" }]);

  // A server that sends no reasoning (OpenAI) never gets those fields.
  const plain = fakeFetch([{ choices: [{ message: { role: "assistant", content: null, tool_calls: toolTurn.choices[0].message.tool_calls } }] }]);
  await client("openai", plain.fetchImpl).runTurn("what is here?");
  const a2 = plain.requests[1].body.messages.find((m) => m.role === "assistant");
  assert.ok(!("reasoning_content" in a2) && !("reasoning_details" in a2));
});

test("cloud presets: Anthropic, Gemini and OpenAI offer current models, the default first, with the page they were checked against", () => {
  const expected = {
    anthropic: ["claude-sonnet-5-5", "claude-fable-5-2", "claude-opus-5-5", "claude-haiku-5-5"],
    gemini: ["gemini-helium", "gemini-4-neon", "gemini-4-carbon", "gemini-3.8-flash"],
    openai: ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna"],
  };
  for (const [id, models] of Object.entries(expected)) {
    const c = choiceById(id);
    assert.deepEqual([...c.models], models, id);
    assert.equal(c.defaultModel, models[0], id);
    assert.match(c.source ?? "", /^https:\/\//, `${id} source`);
  }
});
