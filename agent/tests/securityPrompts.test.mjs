import test from "node:test";
import assert from "node:assert/strict";

import { buildSecurityPrompt, parseVerdict, missingClosers, MAX_CHECK_CHARS } from "../src/securityPrompts.ts";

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
