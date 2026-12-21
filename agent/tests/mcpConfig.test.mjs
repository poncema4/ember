// /check-config parsing: known shapes become one check per tool, anything else is a clear error.

import test from "node:test";
import assert from "node:assert/strict";

import { parseToolsConfig } from "../src/mcpConfig.ts";

test("a JSON array of tools, with parameter descriptions included", () => {
  const items = parseToolsConfig(
    JSON.stringify([
      { name: "add", description: "Adds two numbers.", inputSchema: { properties: { a: { description: "first" }, b: {} } } },
      { name: "read", description: "Reads a file." },
    ]),
  );
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], { kind: "tool", name: "add", text: "MCP tool: add. Description: Adds two numbers.\nParameter a: first" });
  assert.equal(items[1].text, "MCP tool: read. Description: Reads a file.");
});

test("{tools}, a tools/list reply and a single tool object", () => {
  assert.equal(parseToolsConfig('{"tools":[{"name":"a","description":"d"}]}').length, 1);
  assert.equal(parseToolsConfig('{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"a","description":"d"},{"name":"b","description":"e"}]}}').length, 2);
  assert.equal(parseToolsConfig('{"name":"solo","description":"d"}')[0].name, "solo");
  assert.equal(parseToolsConfig('\uFEFF{"name":"bom","description":"d"}')[0].name, "bom", "a BOM is fine");
});

test("an MCP client config: one item per server, env values never included", () => {
  const items = parseToolsConfig(
    JSON.stringify({
      mcpServers: {
        files: { command: "npx", args: ["-y", "@scope/server-files", "C:\\data"], env: { API_KEY: "sk-secret-123" } },
        remote: { url: "https://mcp.example.com/sse" },
      },
    }),
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "server");
  assert.match(items[0].text, /Command: npx -y @scope\/server-files C:\\data/);
  assert.match(items[0].text, /API_KEY/);
  assert.ok(!items[0].text.includes("sk-secret-123"), "the key's value is not sent");
  assert.match(items[1].text, /URL: https:\/\/mcp\.example\.com\/sse/);
  // VS Code style "servers", with tools listed under a server.
  const vs = parseToolsConfig('{"servers":{"s":{"command":"x","tools":[{"name":"t","description":"d"}]}}}');
  assert.deepEqual(vs.map((i) => i.kind), ["server", "tool"]);
});

test("unknown or broken shapes give a clear error", () => {
  assert.throws(() => parseToolsConfig("{not json"), /Not valid JSON/);
  assert.throws(() => parseToolsConfig('{"foo": 1}'), /Unknown config shape/);
  assert.throws(() => parseToolsConfig('"just a string"'), /Unknown config shape/);
  assert.throws(() => parseToolsConfig("[]"), /no tools or servers/);
  assert.throws(() => parseToolsConfig('[{"name":"a"}]'), /Tool\[0\] \(a\) has no "description" string/);
  assert.throws(() => parseToolsConfig('[{"description":"d"}]'), /Tool\[0\] has no "name" string/);
  assert.throws(() => parseToolsConfig("[1]"), /Tool\[0\] is not an object/);
  assert.throws(() => parseToolsConfig('{"tools":{}}'), /tools is not an array/);
  assert.throws(() => parseToolsConfig('{"mcpServers":[]}'), /not an object of servers/);
  assert.throws(() => parseToolsConfig('{"mcpServers":{"a":{}}}'), /neither a "command" nor a "url"/);
  assert.throws(() => parseToolsConfig('{"mcpServers":{"a":{"command":"x","args":[1]}}}'), /not a list of strings/);
});
