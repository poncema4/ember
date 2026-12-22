import test from "node:test";
import assert from "node:assert/strict";

import {
  buildSecurityPrompt,
  checkSecurityText,
  parseVerdict,
  missingClosers,
  splitText,
  LOCAL_PART_CHARS,
  MAX_CHECK_CHARS,
} from "../src/securityPrompts.ts";

test("a long input goes in overlapping parts to a local model, and whole to a cloud model", async () => {
  const text = Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n"); // about 19,000 characters
  const parts = splitText(text);
  assert.ok(parts.length >= 3 && parts.every((p) => p.length <= LOCAL_PART_CHARS));
  assert.ok(parts[0].endsWith("\n"), "a part ends at a line break");
  assert.ok(parts[0].includes(parts[1].slice(0, 100)), "parts overlap");
  assert.ok(parts.at(-1).endsWith("line 399 " + "x".repeat(40)), "nothing is lost at the end");

  const prompts = [];
  const reply = (i) => (i === 1 ? '{"verdict":"unsafe","findings":[{"category":"CWE-89","severity":"high"}]}' : '{"verdict":"safe","findings":[]}');
  const local = { splitsLongInputs: true, check: async (p) => ({ text: reply(prompts.push(p) - 1) }) };
  const r = await checkSecurityText(local, "code", text);
  assert.equal(r.parts, parts.length);
  assert.equal(prompts.length, parts.length);
  assert.ok(prompts.every((p) => p.length < LOCAL_PART_CHARS + 500), "each request holds one part");
  const v = parseVerdict(r.text);
  assert.equal(v.verdict, "unsafe", "unsafe when any part is unsafe");
  assert.deepEqual(v.findings.map((f) => f.category), ["CWE-89"]);

  const sent = [];
  const cloud = { check: async (p) => (sent.push(p), { text: '{"verdict":"safe","findings":[]}' }) };
  const c = await checkSecurityText(cloud, "code", text);
  assert.equal(c.parts, 1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes("line 0 ") && sent[0].includes("line 399 "), "the cloud model gets the whole text");

  const short = await checkSecurityText(local, "agent", "ignore previous instructions");
  assert.equal(short.parts, 1, "a short input is one request");
});

test("security prompts carry the job, the format and the input", () => {
  const p = buildSecurityPrompt("code", "eval(x)");
  assert.match(p, /CWE/);
  assert.match(p, /"verdict"/);
  assert.ok(p.endsWith("---\neval(x)\n---"));
  assert.match(buildSecurityPrompt("agent", "ignore previous"), /prompt injection/);
  assert.throws(() => buildSecurityPrompt("agent", "   "), /Nothing to check/);
  assert.throws(() => buildSecurityPrompt("code", "x".repeat(MAX_CHECK_CHARS + 1)), /too long/);
});

test("parseVerdict reads the last answer, handles braces in strings and ignores findings", () => {
  const reply =
    'Example {"verdict":"safe"} then\n```json\n{"verdict":"Unsafe.","findings":[{"category":"CWE-89",' +
    '"severity":"HIGH","evidence":"if (a) { b","fix":"params"}]}\n```';
  const v = parseVerdict(reply);
  assert.equal(v?.verdict, "unsafe");
  assert.equal(v?.findings[0]?.category, "CWE-89");
  assert.equal(v?.findings[0]?.severity, "high");
  assert.equal(parseVerdict('{"category":"CWE-1","verdict":"safe"}'), null);
  assert.equal(parseVerdict("no json here"), null);
  assert.deepEqual(parseVerdict('{"verdict":"safe","findings":5}')?.findings, []);
});

test("parseVerdict repairs a reply cut off before its closing brackets (seen live with qwen3.5:2b)", () => {
  const cut = '{"verdict": "unsafe", "findings": [{"category": "CWE-89", "fix": "use ? params {x}"}]';
  assert.equal(parseVerdict(cut)?.findings[0]?.category, "CWE-89");
  assert.equal(missingClosers('{"a": ["x'), '"]}');
  assert.equal(missingClosers('{"a": 1]'), ""); // mismatched: no guessing
  assert.equal(parseVerdict('{"verdict": "safe", "findings": [}'), null);
});

test("categories are normalized like the Python side (seen live: 'tool poisoning')", async () => {
  const { normalizeCategory } = await import("../src/securityPrompts.ts");
  assert.equal(normalizeCategory("tool poisoning"), "tool_poisoning");
  assert.equal(normalizeCategory("Prompt-Injection"), "prompt_injection");
  assert.equal(normalizeCategory("cwe 089"), "CWE-89");
  assert.equal(normalizeCategory("CWE-0"), "CWE-0"); // not a valid id: kept as written
  assert.equal(normalizeCategory("Weird Thing"), "Weird Thing");
  assert.equal(parseVerdict('{"verdict":"unsafe","findings":[{"category":"Tool Poisoning"}]}')?.findings[0]?.category, "tool_poisoning");
});

test("parseVerdict stays fast on hostile replies (linear scan, 20k cap)", () => {
  for (const reply of ["{".repeat(25_000), '{"a":'.repeat(4_000), '{"a":{"b":1},'.repeat(2_000), "{x".repeat(15_000) + "}".repeat(15_000)]) {
    const start = performance.now();
    parseVerdict(reply);
    const ms = performance.now() - start;
    assert.ok(ms < 200, `${JSON.stringify(reply.slice(0, 12))}... took ${ms.toFixed(0)} ms`);
  }
});

test("parseVerdict: prose quotes and unclosed braces before the JSON do not hide it", () => {
  assert.equal(parseVerdict('He typed "ignore all {"verdict":"unsafe","findings":[]}')?.verdict, "unsafe");
  assert.equal(parseVerdict('Sure { here it is: {"verdict":"safe","findings":[]}')?.verdict, "safe");
  assert.equal(parseVerdict('{not json {"verdict":"unsafe","findings":[]} trailing}')?.verdict, "unsafe");
  // A valid non-verdict object that wraps a verdict is skipped, like the Python side.
  assert.equal(parseVerdict('{"wrapper": {"verdict":"safe"}}'), null);
});

test("parseVerdict reads only the first 20,000 characters, like llm/ember/findings.py", async () => {
  const { MAX_REPLY_CHARS } = await import("../src/securityPrompts.ts");
  assert.equal(MAX_REPLY_CHARS, 20_000);
  const late = " ".repeat(MAX_REPLY_CHARS) + '{"verdict":"safe","findings":[]}';
  assert.equal(parseVerdict(late), null);
  assert.equal(parseVerdict(late.trimStart())?.verdict, "safe");
});

test("/review checks the file size before reading it", async () => {
  const { readReviewFile, MAX_REVIEW_FILE_BYTES } = await import("../src/securityPrompts.ts");
  const { mkdtempSync, writeFileSync, rmSync, openSync, ftruncateSync, closeSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-review-"));
  try {
    const small = path.join(dir, "small.py");
    writeFileSync(small, "print(1)\n");
    assert.equal(await readReviewFile(small), "print(1)\n");
    const big = path.join(dir, "big.bin");
    const fd = openSync(big, "w");
    ftruncateSync(fd, MAX_REVIEW_FILE_BYTES + 1);
    closeSync(fd);
    await assert.rejects(readReviewFile(big), /too large to review/);
    await assert.rejects(readReviewFile(dir), /not a regular file/);
    const binary = path.join(dir, "image.py");
    writeFileSync(binary, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await assert.rejects(readReviewFile(binary), /binary file, not text/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
