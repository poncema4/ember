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
