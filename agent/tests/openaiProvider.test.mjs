import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

// providers.ts imports "./tools.js" (the NodeNext convention for the compiled build). Node's
// built-in TypeScript support does not map that to tools.ts, so map it here for this test only.
register(
  "data:text/javascript," +
    encodeURIComponent(`
      export async function resolve(specifier, context, next) {
        if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
          try {
            return await next(specifier.slice(0, -3) + ".ts", context);
          } catch {}
        }
        return next(specifier, context);
      }
    `),
);
const { OpenAIProvider } = await import("../src/providers.ts");

// A fake OpenAI-compatible server on 127.0.0.1. Each request is recorded and answered by the
// next queued reply. No real network calls, no API keys.
async function startFakeServer(replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw || "{}") });
      const reply = replies.shift() ?? { status: 500, body: { error: "no reply queued" } };
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseURL: `http://127.0.0.1:${port}/v1/`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const answer = (content) => ({ body: { choices: [{ message: { role: "assistant", content } }] } });
const toolCall = (id, name, args) => ({
  body: {
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
        },
      },
    ],
  },
});

function makeWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-openai-"));
  writeFileSync(path.join(dir, "hello.txt"), "hi");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("openai provider: plain answer, with tools offered in function format", async () => {
  const fake = await startFakeServer([answer("Hello from the fake model")]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "sk-fake", model: "fake-model", cwd: ws.dir, baseURL: fake.baseURL });
    const result = await p.runTurn("hi");
    assert.equal(result.text, "Hello from the fake model");

    assert.equal(fake.requests.length, 1);
    const req = fake.requests[0];
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer sk-fake");
    assert.equal(req.body.model, "fake-model");
    assert.equal(req.body.messages[0].role, "system");
    assert.deepEqual(req.body.messages.at(-1), { role: "user", content: "hi" });
    const listFiles = req.body.tools.find((t) => t.function.name === "list_files");
    assert.equal(listFiles.type, "function");
    assert.equal(listFiles.function.parameters.type, "object");
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: one tool call round trip runs list_files and sends a tool message back", async () => {
  const fake = await startFakeServer([toolCall("call_1", "list_files", '{"path":"."}'), answer("There is hello.txt")]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "k", model: "m", cwd: ws.dir, baseURL: fake.baseURL });
    const result = await p.runTurn("what files are here?");
    assert.equal(result.text, "There is hello.txt");

    assert.equal(fake.requests.length, 2);
    const msgs = fake.requests[1].body.messages;
    const assistant = msgs.at(-2);
    assert.equal(assistant.role, "assistant");
    assert.equal(assistant.tool_calls[0].id, "call_1");
    const tool = msgs.at(-1);
    assert.equal(tool.role, "tool");
    assert.equal(tool.tool_call_id, "call_1");
    assert.match(tool.content, /file hello\.txt/);

    // History is kept across turns until clear().
    fake.requests.length = 0;
    await assert.rejects(p.runTurn("again"), /HTTP 500/); // no reply queued
    assert.ok(fake.requests[0].body.messages.some((m) => m.role === "tool"));
    p.clear();
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: malformed tool arguments become a tool error, not a crash", async () => {
  const fake = await startFakeServer([toolCall("call_bad", "list_files", "{not json"), answer("Sorry, retrying")]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "k", model: "m", cwd: ws.dir, baseURL: fake.baseURL });
    const result = await p.runTurn("list");
    assert.equal(result.text, "Sorry, retrying");
    const tool = fake.requests[1].body.messages.at(-1);
    assert.equal(tool.role, "tool");
    assert.equal(tool.tool_call_id, "call_bad");
    assert.match(tool.content, /^Error: tool arguments for list_files are not valid JSON/);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: HTTP 401 surfaces status and body, and never the key", async () => {
  const fake = await startFakeServer([
    { status: 401, body: { error: { message: "Incorrect API key provided: sk-secret-123", code: "invalid_api_key" } } },
  ]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "sk-secret-123", model: "m", cwd: ws.dir, baseURL: fake.baseURL });
    await assert.rejects(p.runTurn("hi"), (error) => {
      assert.match(error.message, /HTTP 401/);
      assert.match(error.message, /invalid_api_key/);
      assert.doesNotMatch(error.message, /sk-secret-123/);
      return true;
    });
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: check() is one stateless request, no tools, temperature 0", async () => {
  const fake = await startFakeServer([answer('{"verdict":"SAFE"}'), answer('{"verdict":"UNSAFE"}')]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "k", model: "m", cwd: ws.dir, baseURL: fake.baseURL, reasoningEffort: "none" });
    assert.equal((await p.check("is this safe?")).text, '{"verdict":"SAFE"}');
    assert.equal((await p.check("and this?")).text, '{"verdict":"UNSAFE"}');

    for (const req of fake.requests) {
      assert.equal("tools" in req.body, false);
      assert.equal(req.body.temperature, 0);
      assert.equal(req.body.reasoning_effort, "none");
      assert.equal(req.body.messages.length, 2);
      assert.equal(req.body.messages[0].role, "system");
      assert.match(req.body.messages[0].content, /security checker/);
    }
    assert.equal(fake.requests[1].body.messages[1].content, "and this?");
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: check() retries without temperature when the model rejects it", async () => {
  const fake = await startFakeServer([
    { status: 400, body: { error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } } },
    answer('{"verdict":"SAFE"}'),
  ]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "k", model: "gpt-5-mini", cwd: ws.dir, baseURL: fake.baseURL });
    assert.equal((await p.check("x")).text, '{"verdict":"SAFE"}');
    assert.equal(fake.requests[0].body.temperature, 0);
    assert.equal("temperature" in fake.requests[1].body, false);
    assert.equal("tools" in fake.requests[1].body, false);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: check() caps the answer length, and switches to max_completion_tokens when asked", async () => {
  const fake = await startFakeServer([
    answer('{"verdict":"SAFE"}'),
    { status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } } },
    answer('{"verdict":"SAFE"}'),
  ]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "k", model: "m", cwd: ws.dir, baseURL: fake.baseURL });
    await p.check("x");
    assert.equal(fake.requests[0].body.max_tokens, 2048);
    await p.check("y");
    assert.equal("max_tokens" in fake.requests[2].body, false);
    assert.ok(fake.requests[2].body.max_completion_tokens > 0);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: a response bigger than the cap is refused, not read into memory", async () => {
  const fake = await startFakeServer([answer("x".repeat(50_000)), answer("small")]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "k", model: "m", cwd: ws.dir, baseURL: fake.baseURL, maxResponseBytes: 10_000 });
    await assert.rejects(p.check("x"), /more than 10000 bytes/);
    assert.equal((await p.check("y")).text, "small");
    const { OPENAI_MAX_RESPONSE_BYTES } = await import("../src/providers.ts");
    assert.equal(OPENAI_MAX_RESPONSE_BYTES, 10 * 1024 * 1024);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: <think> text is never returned or kept in the chat; local chat gets repeat limits, checks do not", async () => {
  const fake = await startFakeServer([
    answer("<think>\n</think>\n<think></think>\n<think>\n\n</think>"),
    answer("<think>the user asks 6*100</think>600"),
    answer('{"verdict":"safe","findings":[]}'),
  ]);
  const ws = makeWorkspace();
  try {
    const p = new OpenAIProvider({ apiKey: "k", model: "ember-mini", cwd: ws.dir, baseURL: fake.baseURL });
    assert.equal((await p.runTurn("what is 6 times 100")).text, "", "only empty think tags: nothing to show");
    assert.equal((await p.runTurn("and again?")).text, "600");
    const second = fake.requests[1].body;
    assert.ok(!JSON.stringify(second.messages).includes("think>"), "no think tags in the history sent back");
    assert.deepEqual(second.messages.at(-2), { role: "assistant", content: "(no answer)" });
    // 127.0.0.1 is a server on this computer: chat turns carry the repeat guard and the mode's cap.
    assert.equal(second.frequency_penalty, 0.3);
    assert.equal(second.max_tokens, 2048);
    await p.check("is this safe?");
    assert.equal(fake.requests[2].body.frequency_penalty, undefined, "/check requests are unchanged");
    assert.equal(fake.requests[2].body.max_tokens, 2048);
  } finally {
    await fake.close();
    ws.cleanup();
  }
});

test("openai provider: a hosted server gets no local repeat limits", () => {
  const p = new OpenAIProvider({ apiKey: "k", model: "m", cwd: ".", baseURL: "https://api.openai.com/v1" });
  assert.deepEqual(p.localChatLimits(), {});
});

test("local (Messages API) replies: <think> text blocks are cleaned before they are stored; nothing left keeps a placeholder", async () => {
  const { cleanAnthropicContent, NO_ANSWER } = await import("../src/providers.ts");
  const tool = { type: "tool_use", id: "t1", name: "list_files", input: {} };
  assert.deepEqual(cleanAnthropicContent([{ type: "text", text: "<think></think>\n<think>\n</think>", citations: null }, tool]), [tool]);
  assert.deepEqual(cleanAnthropicContent([{ type: "text", text: "<think>\n</think>", citations: null }]), [
    { type: "text", text: NO_ANSWER, citations: null },
  ]);
  assert.equal(cleanAnthropicContent([{ type: "text", text: "<think>x</think>21", citations: null }])[0].text, "21");
});
