// Up/Down input history (this session only) and the /save report.

import test from "node:test";
import assert from "node:assert/strict";

import { InputHistory } from "../src/inputHistory.ts";
import { defaultReportName, findingLabel, reportMarkdown, topFinding } from "../src/report.ts";

test("Up walks back through earlier inputs, Down walks forward and returns the draft", () => {
  const h = new InputHistory();
  assert.equal(h.up(""), null, "nothing yet");
  h.push("/review app.py");
  h.push("hello");
  h.push("hello"); // a repeat is stored once
  h.push("   "); // blank lines are not stored
  assert.equal(h.size, 2);
  assert.equal(h.down(), null, "not browsing yet");
  assert.equal(h.up("half typed"), "hello");
  assert.equal(h.up("hello"), "/review app.py");
  assert.equal(h.up("/review app.py"), null, "stops at the oldest");
  assert.equal(h.down(), "hello");
  assert.equal(h.down(), "half typed", "past the newest comes back to the draft");
  assert.equal(h.down(), null);
  h.push("/scan src");
  assert.equal(h.up(""), "/scan src", "a new submit resets the position");
});

test("history keeps only the newest entries past its limit", () => {
  const h = new InputHistory(2);
  h.push("a");
  h.push("b");
  h.push("c");
  assert.equal(h.up(""), "c");
  assert.equal(h.up(""), "b");
  assert.equal(h.up(""), null);
});

test("report: default name, top finding and Markdown tables", () => {
  assert.equal(defaultReportName(new Date(2026, 11, 21, 9, 5)), "ember-report-20261221-0905.md");
  const v = {
    verdict: "unsafe",
    findings: [
      { category: "CWE-79", severity: "low", evidence: "e1", fix: "f1" },
      { category: "CWE-89", severity: "high", evidence: "e|2", fix: "f2" },
    ],
  };
  assert.equal(topFinding(v)?.category, "CWE-89");
  assert.equal(findingLabel({ label: "a.py", verdict: v }), "CWE-89 · high");
  assert.equal(findingLabel({ label: "b.py", verdict: { verdict: "safe", findings: [] } }), "-");
  const md = reportMarkdown(
    { kind: "scan", title: "Scan of src", rows: [{ label: "a|b.py", verdict: v }, { label: "c.py", verdict: null, error: "too big" }], note: "Skipped 1 file: 1 binary." },
    new Date("2026-12-21T12:00:00Z"),
  );
  assert.match(md, /^# Ember security report/);
  assert.match(md, /\| File \| Verdict \| Top finding \|/);
  assert.match(md, /\| a\\\|b\.py \| UNSAFE \| CWE-89 · high \|/);
  assert.match(md, /\| c\.py \| error \| too big \|/);
  assert.match(md, /Skipped 1 file/);
  assert.match(md, /### 2\. CWE-89 \(high\)/);
  const single = reportMarkdown({ kind: "verdict", title: "Review of app.py", verdict: v });
  assert.match(single, /\*\*Verdict:\*\* UNSAFE \(2 findings\)/);
  const cfg = reportMarkdown({ kind: "config", title: "Tools", rows: [{ label: "add", verdict: { verdict: "unsafe", findings: [{ category: "tool_poisoning", severity: "high", evidence: "", fix: "" }] } }] });
  assert.match(cfg, /\| add \| UNSAFE \| tool_poisoning \|/);
});
