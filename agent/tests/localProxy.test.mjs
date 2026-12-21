// The two local compatibility proxies, started for real on ephemeral ports. They never reach a
// model here: every request below is either rejected at the door or answered locally
// (count_tokens, /v1/models). OLLAMA_BASE_URL points at a closed port.

import "./testEnv.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readJsonBody, resolveProxyToken } from "../src/localProxyGuard.ts";
import { sandboxedEnv } from "./sandboxEnv.mjs";

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function startProxy(script, extraEnv = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-proxy-"));
  const envFile = path.join(dir, "empty.env");
  writeFileSync(envFile, "");
  const env = {
    ...sandboxedEnv(process.env, dir),
    EMBER_ENV_FILE: envFile,
    ANTHROPIC_COMPAT_PORT: "0",
    ANTHROPIC_COMPAT_PROVIDER: "ollama",
    OLLAMA_BASE_URL: "http://127.0.0.1:9",
    ...extraEnv,
  };
  if (!("ANTHROPIC_AUTH_TOKEN" in extraEnv)) delete env.ANTHROPIC_AUTH_TOKEN;
  const child = spawn(process.execPath, ["--import", "tsx", script], { cwd: AGENT_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stderr.on("data", (c) => (err += c));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`proxy did not start: ${out}\n${err}`)), 30_000);
    child.stdout.on("data", (c) => {
      out += c;
      if (/listening on .*\n.*Session token.*\n/.test(out)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", () => reject(new Error(`proxy exited: ${out}\n${err}`)));
  });
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(out)[1]);
  const token = /Session token \([^)]*\): (\S+)/.exec(out)?.[1];
  return {
    port,
    token,
    out,
    stop: async () => {
      child.kill();
      await new Promise((r) => child.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function request(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const json = { "content-type": "application/json" };
const countBody = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] });

for (const script of ["src/ollamaCompatProxy.ts", "src/anthropicCompatProxy.ts"]) {
  test(`${script}: token always required, Host checked, JSON only, 10 MB cap`, async () => {
    const proxy = await startProxy(script);
    try {
      assert.ok(proxy.token && proxy.token.length >= 24, `a random token is printed once: ${proxy.out}`);
      const auth = { "x-api-key": proxy.token };

      assert.equal((await request(proxy.port, { path: "/health" })).status, 200);
      // A DNS-rebinding page reaches 127.0.0.1 with its own host name.
      assert.equal((await request(proxy.port, { path: "/health", headers: { host: `evil.example:${proxy.port}` } })).status, 403);
      assert.equal((await request(proxy.port, { path: "/v1/models", headers: { ...auth, host: "127.0.0.1:1" } })).status, 403);

      assert.equal((await request(proxy.port, { path: "/v1/models" })).status, 401, "no token");
      assert.equal((await request(proxy.port, { path: "/v1/models", headers: { "x-api-key": "wrong" } })).status, 401);
      assert.equal((await request(proxy.port, { path: "/v1/models", headers: auth })).status, 200);
      assert.equal(
        (await request(proxy.port, { path: "/v1/models", headers: { authorization: `Bearer ${proxy.token}`, host: `localhost:${proxy.port}` } })).status,
        200,
      );

      // A cross-site form post (text/plain) is refused.
      const plain = await request(proxy.port, {
        method: "POST",
        path: "/v1/messages/count_tokens",
        headers: { ...auth, "content-type": "text/plain" },
        body: countBody,
      });
      assert.equal(plain.status, 415);
      const ok = await request(proxy.port, { method: "POST", path: "/v1/messages/count_tokens", headers: { ...auth, ...json }, body: countBody });
      assert.equal(ok.status, 200, ok.text);
      assert.ok(JSON.parse(ok.text).input_tokens > 0);

      const huge = await request(proxy.port, {
        method: "POST",
        path: "/v1/messages",
        headers: { ...auth, ...json, "content-length": String(11 * 1024 * 1024) },
      }).catch((e) => ({ status: `error ${e.code}` }));
      assert.equal(huge.status, 413);
    } finally {
      await proxy.stop();
    }
  });
}

test("a configured ANTHROPIC_AUTH_TOKEN is used and not printed", async () => {
  const proxy = await startProxy("src/ollamaCompatProxy.ts", { ANTHROPIC_AUTH_TOKEN: "my-session-token-1234567890" });
  try {
    assert.equal(proxy.token, undefined);
    assert.ok(!proxy.out.includes("my-session-token"));
    assert.equal((await request(proxy.port, { path: "/v1/models", headers: { "x-api-key": "my-session-token-1234567890" } })).status, 200);
  } finally {
    await proxy.stop();
  }
});

test("readJsonBody stops at the cap while the body is still streaming", async () => {
  const stream = new PassThrough();
  stream.headers = {};
  const pending = readJsonBody(stream, 1000);
  stream.write("x".repeat(600));
  stream.write("x".repeat(600));
  await assert.rejects(pending, (e) => e.statusCode === 413);

  const good = new PassThrough();
  good.headers = {};
  const parsed = readJsonBody(good, 1000);
  good.end('{"a":1}');
  assert.deepEqual(await parsed, { a: 1 });

  const bad = new PassThrough();
  bad.headers = {};
  const broken = readJsonBody(bad, 1000);
  bad.end("{nope");
  await assert.rejects(broken, (e) => e.statusCode === 400);

  assert.equal(resolveProxyToken({}).generated, true);
  assert.notEqual(resolveProxyToken({}).token, resolveProxyToken({}).token);
  assert.deepEqual(resolveProxyToken({ ANTHROPIC_AUTH_TOKEN: " t0ken " }), { token: "t0ken", generated: false });
});
