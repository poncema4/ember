import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultCweDir, lookupCwe, parseCweNote } from "../src/cweNotes.ts";

const NOTE = [
  "# CWE-89: Improper Neutralization of Special Elements used in an SQL Command",
  "CWE-89 (Base, Stable). Also known as: SQL Injection, SQLi.",
  "",
  "## CWE-89 description",
  "The product constructs SQL from input.",
  "",
  "## CWE-89 potential mitigations",
  "- [CWE-89] Architecture and Design (Parameterization): Use prepared statements [REF-76].",
  "",
  "- [CWE-89] Operation: Run with least privilege.",
  "",
  "## CWE-89 demonstrative example",
  "code",
].join("\r\n");

test("parses MITRE's name, aliases and first mitigation from a note", () => {
  const n = parseCweNote("CWE-89", NOTE);
  assert.equal(n?.name, "Improper Neutralization of Special Elements used in an SQL Command");
  assert.equal(n?.alsoKnownAs, "SQL Injection, SQLi");
  assert.equal(n?.mitigation, "Architecture and Design (Parameterization): Use prepared statements.");
  assert.equal(parseCweNote("CWE-90", NOTE), null); // id must match the note
});

test("lookupCwe reads notes by id only and refuses anything path-like", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-cwe-"));
  writeFileSync(path.join(dir, "CWE-89.md"), NOTE);
  assert.equal(lookupCwe("CWE-89", dir)?.id, "CWE-89");
  assert.equal(lookupCwe("CWE-79", dir), null); // not built
  for (const bad of ["../CWE-89", "CWE-89/../x", "CWE-0", "cwe-89", "prompt_injection", ""]) {
    assert.equal(lookupCwe(bad, dir), null, bad);
  }
  const long = NOTE.replace("Use prepared statements", "x".repeat(600));
  writeFileSync(path.join(dir, "CWE-89.md"), long);
  assert.ok(lookupCwe("CWE-89", dir).mitigation.length <= 320);
});

test("reference folder: EMBER_REFERENCE_DIR wins, else data/reference/cwe in the repo", () => {
  assert.equal(defaultCweDir({ EMBER_REFERENCE_DIR: "/x/ref" }), path.join("/x/ref", "cwe"));
  assert.ok(defaultCweDir({}).endsWith(path.join("data", "reference", "cwe")));
});
