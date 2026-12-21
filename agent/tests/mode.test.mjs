// Quick / Deep mode: what each mode sends to the model, and how the mode is chosen.
// Every model server here is a fake node:http server on 127.0.0.1; nothing reaches the real
// Ollama on 11434 or a hosted API.

import "./testEnv.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";

import { CodingAgent } from "../src/agent.ts";
import { parseArgs } from "../src/args.ts";
import { modeCommand } from "../src/cli.tsx";
import { DEEP_MAX_TOKENS, QUICK_MAX_TOKENS, parseMode, resolveMode } from "../src/mode.ts";
import { AnthropicProvider, OpenAIProvider } from "../src/providers.ts";

// Answers every request with a fixed reply and records the JSON bodies it got.
async function fakeServer(kind) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw || "{}"));
      res.writeHead(200, { "content-type": "application/json" });
      if (kind === "anthropic") {
        res.end(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "m",
            stop_reason: "end_turn",
            content: [
              { type: "thinking", thinking: "hmm", signature: "" },
              { type: "text", text: '{"verdict":"safe","findings":[]}' },
            ],
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      } else {
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"verdict":"safe","findings":[]}' } }] }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    bodies,
    close: () => new Promise((r) => server.close(r)),
  };
}

test("local model (Messages API): quick turns thinking off, deep lets it think with more room", async () => {
  const fake = await fakeServer("anthropic");
  try {
    const agent = new CodingAgent({ provider: "local", apiKey: "ollama", model: "qwen3.5:2b", cwd: os.tmpdir(), baseURL: fake.base });
    assert.equal(agent.mode, "quick", "quick is the default");
    await agent.check("x");
    await agent.runTurn("hi");
    agent.setMode("deep");
    assert.equal(agent.mode, "deep");
    const deepCheck = await agent.check("x");
    await agent.runTurn("hi again");
    agent.setMode("quick");
    await agent.check("x");

    const [quickCheck, quickTurn, deepC, deepTurn, backToQuick] = fake.bodies;
    assert.deepEqual(quickCheck.thinking, { type: "disabled" });
    assert.equal(quickCheck.max_tokens, QUICK_MAX_TOKENS);
    assert.deepEqual(quickTurn.thinking, { type: "disabled" });
    assert.equal(quickTurn.max_tokens, QUICK_MAX_TOKENS);
    assert.equal("thinking" in deepC, false, "deep sends no disabled-thinking field");
    assert.equal(deepC.max_tokens, DEEP_MAX_TOKENS);
    assert.equal("thinking" in deepTurn, false);
    assert.equal(deepTurn.max_tokens, DEEP_MAX_TOKENS);
    assert.deepEqual(backToQuick.thinking, { type: "disabled" });
    assert.equal(backToQuick.max_tokens, QUICK_MAX_TOKENS);
    // The thinking block is not shown as the answer.
    assert.equal(deepCheck.text, '{"verdict":"safe","findings":[]}');
  } finally {
    await fake.close();
  }
});

test("mode can be set when the agent is created (--deep / EMBER_MODE=deep)", async () => {
  const fake = await fakeServer("anthropic");
  try {
    const agent = new CodingAgent({ provider: "local", apiKey: "ollama", model: "m", cwd: os.tmpdir(), baseURL: fake.base, mode: "deep" });
    assert.equal(agent.mode, "deep");
    await agent.check("x");
    assert.equal("thinking" in fake.bodies[0], false);
    assert.equal(fake.bodies[0].max_tokens, DEEP_MAX_TOKENS);
  } finally {
    await fake.close();
  }
});

test("hosted Anthropic never gets a thinking field; deep only gives more room", async () => {
  const fake = await fakeServer("anthropic");
  try {
    const p = new AnthropicProvider({ apiKey: "k", model: "m", cwd: os.tmpdir(), baseURL: fake.base, maxRetries: 0 });
    await p.check("x");
    p.mode = "deep";
    await p.check("x");
    assert.equal("thinking" in fake.bodies[0], false);
    assert.equal(fake.bodies[0].max_tokens, QUICK_MAX_TOKENS);
    assert.equal("thinking" in fake.bodies[1], false);
    assert.equal(fake.bodies[1].max_tokens, DEEP_MAX_TOKENS);
  } finally {
    await fake.close();
  }
});

test("OpenAI-compatible: deep drops reasoning_effort none and raises max_tokens for checks", async () => {
  const fake = await fakeServer("openai");
  try {
    const agent = new CodingAgent({
      provider: "openai",
      apiKey: "local",
      model: "qwen3.5:2b",
      cwd: os.tmpdir(),
      baseURL: `${fake.base}/v1`,
      reasoningEffort: "none",
    });
    await agent.check("x");
    await agent.runTurn("hi");
    agent.setMode("deep");
    await agent.check("x");
    await agent.runTurn("hi");
    const [qc, qt, dc, dt] = fake.bodies;
    assert.equal(qc.reasoning_effort, "none");
    assert.equal(qc.max_tokens, 2048);
    assert.equal(qt.reasoning_effort, "none");
    assert.equal("reasoning_effort" in dc, false);
    assert.equal(dc.max_tokens, 8192);
    assert.equal("reasoning_effort" in dt, false);
  } finally {
    await fake.close();
  }
});

test("OpenAI-compatible: an effort the user chose (not none) is kept in deep mode", async () => {
  const fake = await fakeServer("openai");
  try {
    const p = new OpenAIProvider({ apiKey: "local", model: "m", cwd: os.tmpdir(), baseURL: fake.base, reasoningEffort: "minimal", mode: "deep" });
    await p.check("x");
    assert.equal(fake.bodies[0].reasoning_effort, "minimal");
  } finally {
    await fake.close();
  }
});

test("choosing the mode: --deep, then EMBER_MODE, then quick", () => {
  assert.equal(resolveMode({}, {}), "quick");
  assert.equal(resolveMode({}, { EMBER_MODE: "" }), "quick");
  assert.equal(resolveMode({}, { EMBER_MODE: "deep" }), "deep");
  assert.equal(resolveMode({}, { EMBER_MODE: " Deep " }), "deep");
  assert.equal(resolveMode({}, { EMBER_MODE: "quick" }), "quick");
  assert.equal(resolveMode({ deepFlag: true }, { EMBER_MODE: "quick" }), "deep");
  assert.throws(() => resolveMode({}, { EMBER_MODE: "turbo" }), /EMBER_MODE must be quick or deep/);
  assert.equal(parseArgs(["--deep", "hi"]).deep, true);
  assert.equal(parseArgs(["--deep", "hi"]).prompt, "hi");
  assert.equal(parseArgs(["hi"]).deep, false);
  assert.equal(parseMode("QUICK"), "quick");
  assert.equal(parseMode("x"), null);
});

test("/mode command: reports, switches, and rejects unknown modes", () => {
  assert.deepEqual(modeCommand("", "quick"), { mode: "quick", message: "Mode: quick. Use /mode quick or /mode deep." });
  assert.equal(modeCommand("deep", "quick").mode, "deep");
  assert.match(modeCommand("deep", "quick").message, /thinks before it answers/);
  assert.equal(modeCommand(" quick ", "deep").mode, "quick");
  const bad = modeCommand("fast", "deep");
  assert.equal(bad.mode, "deep");
  assert.match(bad.message, /Unknown mode "fast"/);
});

test("hosted Claude: quick sends each model's documented thinking-off value, never temperature on 4.6 and later", async () => {
  const fake = await fakeServer("anthropic");
  try {
    const cases = [
      // [model, quick thinking type (undefined = no field), temperature 0 sent on a check]
      ["claude-sonnet-5-5", "between_tools", false],
      ["claude-haiku-5-5", "disabled", false],
      ["claude-opus-5-5", undefined, false],
      ["claude-fable-5-2", undefined, false],
      ["claude-opus-4-7", "disabled", false],
      ["claude-sonnet-4-20250514", undefined, true],
      ["claude-3-5-haiku-20241022", undefined, true],
    ];
    for (const [model, quickThinking, temperatureZero] of cases) {
      fake.bodies.length = 0;
      const p = new AnthropicProvider({ apiKey: "k", model, cwd: os.tmpdir(), baseURL: fake.base, maxRetries: 0 });
      await p.check("x");
      p.mode = "deep";
      await p.check("x");
      const [quick, deep] = fake.bodies;
      if (quickThinking) assert.deepEqual(quick.thinking, { type: quickThinking }, model);
      else assert.equal("thinking" in quick, false, model);
      assert.equal("thinking" in deep, false, `${model}: deep keeps the model's default thinking`);
      assert.equal("temperature" in quick, temperatureZero, `${model} temperature`);
      if (temperatureZero) assert.equal(quick.temperature, 0);
    }
  } finally {
    await fake.close();
  }
});
