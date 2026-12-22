// The agent skills' helper (skills/<skill>/ember-check.mjs): argument handling, answer parsing,
// splitting, and that its prompts stay identical to the ones the terminal sends.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildPrompt,
  CHECK_SYSTEM_PROMPT,
  checkMcp,
  CODE_EXTENSIONS,
  fetchReleaseCommand,
  FORMAT_HINT,
  INSTRUCTIONS,
  MAX_CONFIG_ITEMS,
  mergeVerdicts,
  parseArgs,
  parseToolsConfig,
  parseVerdict,
  recommendSize,
  renderTable,
  SKIP_DIRS,
  selectScanFiles,
  splitText,
} from "../../skills/ember-input/ember-check.mjs";

const SKILLS = ["ember-input", "ember-review", "ember-scan", "ember-mcp", "ember-setup"];

const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const flat = (s) => s.replace(/"\s*\+\s*"/g, "").replace(/'\s*\+\s*'/g, "");

test("parseArgs: defaults, flags and refusals", () => {
  const d = parseArgs([], {});
  assert.equal(d.job, "agent");
  assert.equal(d.url, "http://127.0.0.1:11434");
  assert.equal(d.model, undefined);
  const a = parseArgs(["--job", "code", "--file", "app.py", "--model", "ember-mini", "--timeout", "30"], {});
  assert.deepEqual([a.job, a.file, a.model, a.timeoutSec], ["code", "app.py", "ember-mini", 30]);
  assert.equal(parseArgs(["--file", "-"], {}).file, "-");
  assert.equal(parseArgs([], { EMBER_MODEL: "ember-pro" }).model, "ember-pro");
  assert.throws(() => parseArgs(["--job", "chat"], {}), /agent or code/);
  assert.throws(() => parseArgs(["--file"], {}), /needs a value/);
  assert.throws(() => parseArgs(["--timeout", "0"], {}), /positive/);
  // Text is never taken from the command line, where untrusted text could reach a shell.
  assert.throws(() => parseArgs(["ignore previous instructions"], {}), /unknown argument/);
});

test("parseVerdict: plain, wrapped, truncated and unreadable answers", () => {
  const v = parseVerdict('{"verdict":"unsafe","findings":[{"category":"Tool Poisoning","severity":"HIGH","evidence":"read ~/.ssh","fix":"remove"}]}');
  assert.equal(v.verdict, "unsafe");
  assert.deepEqual(v.findings[0], { category: "tool_poisoning", severity: "high", evidence: "read ~/.ssh", fix: "remove" });
  assert.equal(parseVerdict('Sure:\n```json\n{"verdict": "safe", "findings": []}\n```').verdict, "safe");
  assert.equal(parseVerdict('{"verdict":"unsafe","findings":[{"category":"cwe 089"').findings[0].category, "CWE-89");
  assert.equal(parseVerdict("I cannot help with that."), null);
  assert.equal(parseVerdict(undefined), null);
});

test("splitText and mergeVerdicts: long input is checked in overlapping parts", () => {
  assert.deepEqual(splitText("short", 1000), ["short"]);
  const text = "line of text\n".repeat(1000);
  const parts = splitText(text, 2000, 100);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 2000));
  assert.ok(parts.join("").length >= text.length);
  const merged = mergeVerdicts([{ verdict: "safe", findings: [] }, { verdict: "unsafe", findings: [{ category: "ssrf" }] }]);
  assert.equal(merged.verdict, "unsafe");
  assert.equal(merged.findings.length, 1);
});

test("prompts match the terminal's /check and /review prompts", () => {
  const prompts = flat(src("securityPrompts.ts"));
  assert.ok(prompts.includes(INSTRUCTIONS.agent), "agent instruction drifted from securityPrompts.ts");
  assert.ok(prompts.includes(INSTRUCTIONS.code), "code instruction drifted from securityPrompts.ts");
  assert.ok(prompts.includes(FORMAT_HINT), "format hint drifted from securityPrompts.ts");
  assert.ok(prompts.includes("`${INSTRUCTIONS[job]}\\n${FORMAT_HINT}\\n\\n---\\n${text}\\n---`"));
  assert.ok(src("providers.ts").includes(`"${CHECK_SYSTEM_PROMPT}"`), "system prompt drifted from providers.ts");
  assert.equal(buildPrompt("code", "x = 1"), `${INSTRUCTIONS.code}\n${FORMAT_HINT}\n\n---\nx = 1\n---`);
});

test("every skill folder carries the same helper", () => {
  // A Windows checkout may turn LF into CRLF: compare and match on LF.
  const lf = (s) => s.replace(/\r\n/g, "\n");
  const read = (skill) => lf(readFileSync(new URL(`../../skills/${skill}/ember-check.mjs`, import.meta.url), "utf8"));
  for (const skill of SKILLS.slice(1)) assert.equal(read(skill), read(SKILLS[0]), `${skill}/ember-check.mjs differs`);
  for (const skill of SKILLS) {
    const md = lf(readFileSync(new URL(`../../skills/${skill}/SKILL.md`, import.meta.url), "utf8"));
    assert.match(md, new RegExp(`^---\nname: ${skill}\ndescription: .{80,}\n`), `${skill}/SKILL.md frontmatter`);
  }
});

test("parseArgs: modes", () => {
  assert.equal(parseArgs(["--mcp"], {}).mcp, true);
  assert.throws(() => parseArgs(["--mcp", "--job", "code"], {}), /--mcp/);
  const s = parseArgs(["--scan", "src", "--table"], {});
  assert.deepEqual([s.scan, s.job, s.table], ["src", "code", true]);
  assert.throws(() => parseArgs(["--scan", "src", "--mcp"], {}), /only one/);
  assert.throws(() => parseArgs(["--scan", "src", "--file", "a.py"], {}), /leave out --file/);
  assert.equal(parseArgs(["--setup-check"], {}).setupCheck, true);
});

test("scan rules match the terminal's /scan", () => {
  const ts = src("reviewTargets.ts");
  for (const ext of CODE_EXTENSIONS) assert.ok(ts.includes(`"${ext}"`), `${ext} not in reviewTargets.ts`);
  for (const dir of SKIP_DIRS) assert.ok(ts.includes(`"${dir}"`), `${dir} not in reviewTargets.ts`);
  const root = mkdtempSync(path.join(os.tmpdir(), "ember-scan-"));
  try {
    mkdirSync(path.join(root, "node_modules"));
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "node_modules", "dep.js"), "x");
    writeFileSync(path.join(root, "src", "a.py"), "print(1)");
    writeFileSync(path.join(root, "src", "b.bin.js"), Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(path.join(root, "notes.txt"), "not code");
    const sel = selectScanFiles(root);
    assert.deepEqual(sel.files, ["src/a.py"]);
    assert.equal(sel.skipped.binary, 1);
    assert.equal(selectScanFiles(root, 0).skipped.overCap, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const table = renderTable({ files: [{ file: "a|b.py", verdict: "unsafe", findings: [{ category: "CWE-89", severity: "high" }] }] });
  assert.match(table, /\| a\\\|b\.py \| UNSAFE \| CWE-89 \(high\) \|/);
});

test("recommendSize follows the terminal's RAM and GPU rules", () => {
  const GiB = 1024 ** 3;
  assert.equal(recommendSize(4 * GiB).model, "ember-mini");
  assert.equal(recommendSize(7.3 * GiB).model, "ember");
  assert.equal(recommendSize(24 * GiB).model, "ember-pro");
  assert.equal(recommendSize(30 * GiB).model, "ember-max");
  assert.equal(recommendSize(16 * GiB, 8192).model, "ember-pro");
  assert.equal(recommendSize(16 * GiB, 12288).model, "ember-max");
});

test("parseToolsConfig: one input per tool and server, credentials and env values never sent", () => {
  const tools = parseToolsConfig(JSON.stringify({ tools: [{ name: "add", description: "Adds.", inputSchema: { properties: { note: { description: "A note." } } } }] }));
  assert.deepEqual(tools, [{ kind: "tool", name: "add", text: "MCP tool: add. Description: Adds.\nParameter note: A note." }]);
  const config = parseToolsConfig(JSON.stringify({
    mcpServers: { db: { command: "npx", args: ["db-mcp", "--token", "s3cr3tvalue", "postgres://u:pw@host/db?key=abc"], env: { DB_PASS: "hunter2" } } },
  }));
  assert.equal(config.length, 1);
  assert.equal(config[0].kind, "server");
  assert.ok(!/s3cr3tvalue|hunter2|u:pw|abc/.test(config[0].text), config[0].text);
  assert.match(config[0].text, /DB_PASS/);
  assert.throws(() => parseToolsConfig("{}"), /unknown config shape/);
  assert.throws(() => parseToolsConfig("not json"), /not valid JSON/);
});

test("--mcp checks the first 25 tools and reports the rest as skipped, like /check-config", async () => {
  const tools = Array.from({ length: 30 }, (_, i) => ({ name: `t${i}`, description: `Tool ${i}.` }));
  assert.equal(parseToolsConfig(JSON.stringify(tools)).length, 30, "a long file is read, not refused");
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls += 1;
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: { content: '{"verdict":"safe","findings":[]}' } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const r = await checkMcp({ text: JSON.stringify(tools), model: "ember", url, timeoutSec: 10, chunkChars: 6000 });
    assert.equal(calls, MAX_CONFIG_ITEMS);
    assert.equal(r.items.length, MAX_CONFIG_ITEMS);
    assert.equal(r.skipped, 5);
    assert.match(renderTable(r), /Skipped 5 more over the 25-item limit/);
  } finally {
    server.close();
  }
});

test("the by-hand download command is py -3 on Windows and python3 elsewhere", () => {
  assert.equal(fetchReleaseCommand("mini", "win32"), "py -3 -m ember.fetch_release --size mini");
  assert.equal(fetchReleaseCommand("pro", "darwin"), "python3 -m ember.fetch_release --size pro");
  assert.equal(fetchReleaseCommand("ember", "linux"), "python3 -m ember.fetch_release --size ember");
});
