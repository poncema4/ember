// The agent skills' shared helper (skills/ember-check.mjs): argument handling, answer parsing,
// splitting, git, secret patterns, CWE notes, and that its prompts stay identical to the ones the
// terminal sends. Run with plain Node, no packages: node --test skills/tests
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildPrompt,
  CHECK_SYSTEM_PROMPT,
  checkChanged,
  checkMcp,
  checkSecrets,
  CODE_EXTENSIONS,
  explainCwe,
  fetchReleaseCommand,
  findCweDir,
  findSecretPatterns,
  FORMAT_HINT,
  INSTRUCTIONS,
  MAX_CONFIG_ITEMS,
  mergeVerdicts,
  normalizeCweId,
  parseArgs,
  parseCweNoteFull,
  parseToolsConfig,
  parseVerdict,
  pickModel,
  MODEL_PREFERENCE,
  EMBER_SIZES,
  prepareChanged,
  recommendSize,
  renderTable,
  SKIP_DIRS,
  selectChangedFiles,
  selectScanFiles,
  skillsBeside,
  splitText,
} from "../ember-check.mjs";

const SKILLS_DIR = fileURLToPath(new URL("..", import.meta.url));
const SKILLS = [
  "ember-input", "ember-review", "ember-scan", "ember-diff", "ember-commit", "ember-secrets", "ember-mcp", "ember-explain",
  "ember-setup",
];

const src = (p) => readFileSync(new URL(`../../agent/src/${p}`, import.meta.url), "utf8");

/** A fake Ollama /api/chat that answers every request with `reply` and counts the calls. */
async function fakeOllama(reply) {
  const state = { calls: 0, bodies: [] };
  const server = http.createServer((req, res) => {
    state.calls += 1;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      state.bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: { content: reply } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => server.close();
  return state;
}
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

test("every skill folder holds only a SKILL.md that calls the one shared helper", () => {
  // A Windows checkout may turn LF into CRLF: match on LF.
  const lf = (s) => s.replace(/\r\n/g, "\n");
  const folders = readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith("ember-"))
    .map((e) => e.name)
    .sort();
  assert.deepEqual(folders, [...SKILLS].sort(), "skill folders and the SKILLS list differ");
  assert.deepEqual(skillsBeside(SKILLS_DIR), [...SKILLS].sort());
  for (const skill of SKILLS) {
    assert.deepEqual(readdirSync(path.join(SKILLS_DIR, skill)), ["SKILL.md"], `${skill} holds more than its SKILL.md`);
    const md = lf(readFileSync(path.join(SKILLS_DIR, skill, "SKILL.md"), "utf8"));
    const front = md.match(/^---\nname: ([a-z-]+)\ndescription: (.+)\n---\n/);
    assert.ok(front, `${skill}/SKILL.md frontmatter`);
    assert.equal(front[1], skill);
    assert.ok(front[2].length >= 200 && front[2].length <= 1024, `${skill} description is ${front[2].length} characters`);
    // Every command runs the shared helper next to the skill folder, in bash and in PowerShell.
    assert.ok(md.includes('"$SKILL_DIR/../ember-check.mjs"'), `${skill}: no bash call of ../ember-check.mjs`);
    assert.ok(md.includes('"$env:SKILL_DIR\\..\\ember-check.mjs"'), `${skill}: no PowerShell call of ..\\ember-check.mjs`);
    assert.ok(!/SKILL_DIR\/ember-check|SKILL_DIR\\ember-check/.test(md), `${skill}: calls a helper inside its own folder`);
    for (const heading of ["## When to use it", "## Procedure", "## Read the result", "## Limits", "## Worked example"]) {
      assert.ok(md.includes(heading), `${skill}/SKILL.md has no "${heading}" section`);
    }
  }
});

test("parseArgs: --diff, --staged, --secrets, --explain", () => {
  const d = parseArgs(["--diff", "origin/main", "--table"], {});
  assert.deepEqual([d.diff, d.job, d.table], ["origin/main", "code", true]);
  assert.equal(parseArgs(["--staged"], {}).job, "code");
  assert.throws(() => parseArgs(["--diff", "-p"], {}), /needs a value|git ref/);
  assert.throws(() => parseArgs(["--diff", "main;rm -rf /"], {}), /git ref/);
  assert.throws(() => parseArgs(["--diff", "main", "--staged"], {}), /only one/);
  assert.throws(() => parseArgs(["--staged", "--file", "a.py"], {}), /leave out --file/);
  assert.throws(() => parseArgs(["--staged", "--job", "agent"], {}), /code reviews/);
  const s = parseArgs(["--secrets", "--job", "code", "--file", "a.env"], {});
  assert.deepEqual([s.secrets, s.job, s.file], [true, "code", "a.env"]);
  assert.equal(parseArgs(["--secrets"], {}).job, "agent");
  assert.throws(() => parseArgs(["--secrets", "--mcp"], {}), /only one/);
  assert.equal(parseArgs(["--explain", "CWE-89", "--notes", "ref"], {}).notes, "ref");
  assert.throws(() => parseArgs(["--notes", "ref"], {}), /only goes with --explain/);
  assert.throws(() => parseArgs(["--explain", "CWE-89", "--file", "x"], {}), /not a file/);
});

test("selectChangedFiles: code files only, sorted, scan folders skipped, at most 25", () => {
  const sel = selectChangedFiles(["b.py", "README.md", "a.js", "node_modules/x/y.js", "src/vendor/z.go", "a.js", ""]);
  assert.deepEqual(sel.files, ["a.js", "b.py"]);
  assert.deepEqual(sel.skipped, { notCode: 3, overCap: 0, tooLarge: 0, binary: 0 });
  const many = selectChangedFiles(Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, "0")}.py`));
  assert.equal(many.files.length, 25);
  assert.equal(many.skipped.overCap, 5);
});

test("--staged reviews the index and --diff the working tree, one model call per changed code file", async () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "ember-git-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, stdio: "pipe" });
  const ollama = await fakeOllama('{"verdict":"unsafe","findings":[{"category":"CWE-78","severity":"high","evidence":"e","fix":"f"}]}');
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "old.py"), "print(1)\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "work");
    writeFileSync(path.join(repo, "run.py"), "import os\nos.system(input())\n");
    writeFileSync(path.join(repo, "notes.md"), "not code\n");
    writeFileSync(path.join(repo, "blob.js"), Buffer.from([0x61, 0x00, 0x62]));
    git("add", ".");
    // The working tree now differs from the index: --staged must send the staged text.
    writeFileSync(path.join(repo, "run.py"), "print('changed after staging')\n");
    const staged = prepareChanged({ staged: true, cwd: repo });
    assert.deepEqual(staged.picked.map((p) => p.file), ["run.py"]);
    assert.equal(staged.picked[0].bytes.toString("utf8"), "import os\nos.system(input())\n");
    assert.deepEqual([staged.skipped.notCode, staged.skipped.binary], [1, 1]);
    const r = await checkChanged({ prepared: staged, staged: true, model: "ember", url: ollama.url, timeoutSec: 10, chunkChars: 6000 });
    assert.equal(ollama.calls, 1);
    assert.match(ollama.bodies[0], /os\.system\(input\(\)\)/);
    assert.equal(r.verdict, "unsafe");
    assert.equal(r.staged, true);
    assert.match(renderTable(r), /\| run\.py \| UNSAFE \| CWE-78 \(high\) \|/);
    git("commit", "-q", "-m", "work");
    const diff = prepareChanged({ diff: "main", cwd: repo });
    assert.deepEqual(diff.picked.map((p) => p.file), ["run.py"]);
    assert.equal(diff.picked[0].bytes.toString("utf8"), "print('changed after staging')\n");
    assert.throws(() => prepareChanged({ diff: "no-such-branch", cwd: repo }), /git merge-base failed/);
    // Committed: nothing is staged any more (the later edit to run.py is not staged).
    const none = await checkChanged({ prepared: prepareChanged({ staged: true, cwd: repo }), staged: true, model: null });
    assert.deepEqual([none.verdict, none.files.length, none.model], ["safe", 0, null]);
    assert.match(none.skippedNote, /No changed code files to review/);
  } finally {
    ollama.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("findSecretPatterns: line and kind only, placeholders and code calls left alone", () => {
  const text = [
    "API_KEY=sk-abcdefghijklmnop1234",
    'db_password: "Hunter2Hunter2"',
    "url = postgres://admin:s3cret@db.internal/app",
    "-----BEGIN RSA PRIVATE KEY-----",
    "password = getPassword()",
    'token: "${TOKEN}"',
    "secret_key = <your-secret-here>",
    "task-management-service is fine",
    "commit 3f786850e387550fdab836ed7e6dc881de23001b",
  ].join("\n");
  const r = findSecretPatterns(text);
  assert.equal(r.verdict, "unsafe");
  const kinds = (n) => r.hits.filter((h) => h.line === n).map((h) => h.kind);
  assert.ok(kinds(1).includes("known key format"), kinds(1).join());
  assert.deepEqual(kinds(2), ["password or key assignment"]);
  assert.deepEqual(kinds(3), ["credentials in a URL"]);
  assert.deepEqual(kinds(4), ["private key"]);
  for (const n of [5, 6, 7, 8]) assert.deepEqual(kinds(n), [], `line ${n} flagged`);
  assert.equal(r.hits.find((h) => h.line === 9).severity, "low");
  assert.ok(!JSON.stringify(r).includes("Hunter2") && !JSON.stringify(r).includes("s3cret"), "a secret was printed");
  assert.equal(findSecretPatterns("just a log line\nanother one").verdict, "safe");
  // A copy redacted as the skill says comes back clean, so "redact and check again" ends.
  const redacted = "export AWS_ACCESS_KEY_ID=[REDACTED]\nDATABASE_URL=postgres://shop:[REDACTED]@db.internal/shop\npassword: ****";
  assert.deepEqual(findSecretPatterns(redacted).hits, []);
});

test("--secrets: the model's evidence is redacted, and a pattern hit stands when Ollama is down", async () => {
  const ollama = await fakeOllama(
    '{"verdict":"unsafe","findings":[{"category":"secret_leak","severity":"high","evidence":"key ghp_abcdefghijklmnopqrstuvwx in the log","fix":"rotate"}]}',
  );
  try {
    const r = await checkSecrets({ text: "token ghp_abcdefghijklmnopqrstuvwx\n", job: "agent", model: "ember", url: ollama.url, timeoutSec: 10, chunkChars: 6000 });
    assert.equal(r.verdict, "unsafe");
    assert.equal(r.modelVerdict, "unsafe");
    assert.ok(!JSON.stringify(r).includes("ghp_abcdefghijklmnopqrstuvwx"), "the secret was printed");
    assert.match(r.findings[0].evidence, /\[redacted\]/);
  } finally {
    ollama.close();
  }
  const down = await checkSecrets({ text: "AKIAABCDEFGHIJKLMNOP\n", job: "agent", model: "ember", url: "http://127.0.0.1:9", timeoutSec: 5, chunkChars: 6000 });
  assert.deepEqual([down.verdict, down.modelVerdict, down.errors], ["unsafe", null, 1]);
  assert.match(down.modelError, /cannot reach Ollama/);
});

test("--explain reads a CWE note like the terminal's /explain", () => {
  const note = [
    "# CWE-89: Improper Neutralization of Special Elements used in an SQL Command",
    "CWE-89 (Base, Stable). Also known as: SQL Injection, SQLi.",
    "",
    "## CWE-89 description",
    "The product constructs an SQL command",
    "from input.",
    "",
    "## CWE-89 common consequences",
    "- Confidentiality: Read Application Data.",
    "- Integrity: Modify Application Data.",
    "",
    "## CWE-89 potential mitigations",
    "- [CWE-89] Architecture and Design (Parameterization): Use prepared statements [REF-1482].",
    "",
    "- [CWE-89] Implementation: Validate input.",
    "",
    "## CWE-89 related CWEs",
    "ChildOf CWE-943.",
    "Source: MITRE CWE, cwe.mitre.org.",
  ].join("\r\n");
  const parsed = parseCweNoteFull("CWE-89", note);
  assert.equal(parsed.name, "Improper Neutralization of Special Elements used in an SQL Command");
  assert.equal(parsed.alsoKnownAs, "SQL Injection, SQLi");
  assert.equal(parsed.description, "The product constructs an SQL command from input.");
  assert.deepEqual(parsed.consequences, ["Confidentiality: Read Application Data.", "Integrity: Modify Application Data."]);
  assert.deepEqual(parsed.mitigations, ["Architecture and Design (Parameterization): Use prepared statements.", "Implementation: Validate input."]);
  assert.equal(parsed.related, "ChildOf CWE-943.");
  assert.equal(parsed.source, "Source: MITRE CWE, cwe.mitre.org.");
  assert.equal(parseCweNoteFull("CWE-79", note), null);
  // The terminal looks the note up the same way: by exact id, first line "# CWE-n: name".
  assert.ok(src("cweNotes.ts").includes("path.join(dir, `${id}.md`)"));
  assert.deepEqual(["CWE-89", "cwe 89", "89", "CWE_089"].map(normalizeCweId), ["CWE-89", "CWE-89", "CWE-89", "CWE-89"]);
  assert.equal(normalizeCweId("../etc/passwd"), null);
  const root = mkdtempSync(path.join(os.tmpdir(), "ember-ref-"));
  try {
    mkdirSync(path.join(root, "cwe"));
    writeFileSync(path.join(root, "cwe", "CWE-89.md"), note);
    assert.equal(findCweDir(root, {}).dir, path.join(root, "cwe"));
    assert.equal(findCweDir(path.join(root, "cwe"), {}).dir, path.join(root, "cwe"));
    assert.equal(findCweDir(undefined, { EMBER_REFERENCE_DIR: root }, os.tmpdir()).dir, path.join(root, "cwe"));
    assert.equal(explainCwe("cwe-89", root).id, "CWE-89");
    assert.throws(() => explainCwe("CWE-1", root), /no note for CWE-1/);
    assert.throws(() => explainCwe("SQLi", root), /not a CWE id/);
    assert.throws(() => explainCwe("CWE-89", undefined, {}, path.join(root, "nowhere")), /no CWE notes found/);
    assert.ok(!existsSync(path.join(root, "nowhere")));
  } finally {
    rmSync(root, { recursive: true, force: true });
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

test("pickModel: every published size can be picked, ember-max included; the error names all of them", async () => {
  assert.deepEqual([...MODEL_PREFERENCE].sort(), EMBER_SIZES.map((s) => s.model).sort());
  const tagsServer = async (names) => {
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ models: names.map((name) => ({ name })) }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
  };
  const onlyMax = await tagsServer(["ember-max:latest", "nomic-embed-text:latest"]);
  const none = await tagsServer(["qwen3.5:2b"]);
  try {
    assert.equal(await pickModel(onlyMax.url), "ember-max");
    await assert.rejects(pickModel(none.url), /looked for ember, ember-pro, ember-max, ember-mini/);
  } finally {
    onlyMax.close();
    none.close();
  }
});
