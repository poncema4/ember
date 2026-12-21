import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveWithinCwd, toolHandlers } from "../src/tools.ts";

function makeSandbox() {
  const base = mkdtempSync(path.join(os.tmpdir(), "ember-tools-"));
  const ws = path.join(base, "ws");
  const sibling = path.join(base, "ws-evil");
  mkdirSync(ws);
  mkdirSync(sibling);
  writeFileSync(path.join(ws, "a.txt"), "inside");
  writeFileSync(path.join(sibling, "secret.txt"), "SECRET");
  return { base, ws, sibling, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("paths inside the workspace are allowed, including new files and other letter case", () => {
  const s = makeSandbox();
  try {
    assert.equal(resolveWithinCwd(s.ws, "a.txt"), path.join(s.ws, "a.txt"));
    assert.ok(resolveWithinCwd(s.ws, "new/dir/b.txt").startsWith(s.ws));
    if (process.platform === "win32") {
      assert.ok(resolveWithinCwd(s.ws, path.join(s.ws.toUpperCase(), "a.txt")));
    }
  } finally {
    s.cleanup();
  }
});

test("escapes are refused: parent, absolute elsewhere, and a sibling with the same prefix", async () => {
  const s = makeSandbox();
  try {
    for (const p of ["../x.txt", path.join(s.base, "x.txt"), "../ws-evil/secret.txt", path.join(s.sibling, "secret.txt")]) {
      assert.throws(() => resolveWithinCwd(s.ws, p), /escapes/, p);
    }
    await assert.rejects(toolHandlers.read_file({ path: "../ws-evil/secret.txt" }, s.ws), /escapes/);
    await assert.rejects(toolHandlers.write_file({ path: "../ws-evil/pwned.txt", content: "x" }, s.ws), /escapes/);
    assert.equal(existsSync(path.join(s.sibling, "pwned.txt")), false);
  } finally {
    s.cleanup();
  }
});

test("a link inside the workspace that points outside is refused", (t) => {
  const s = makeSandbox();
  try {
    try {
      symlinkSync(s.sibling, path.join(s.ws, "lnk"), "junction");
    } catch {
      t.skip("cannot create a junction here");
      return;
    }
    assert.throws(() => resolveWithinCwd(s.ws, "lnk/secret.txt"), /escapes/);
  } finally {
    s.cleanup();
  }
});

test("search queries are passed as plain text, never run by a shell", async () => {
  const s = makeSandbox();
  try {
    const marker = path.join(s.ws, "amp_ran.txt");
    const result = await toolHandlers.search_text({ query: `x" & echo AMP > "${marker}" & echo "` }, s.ws);
    assert.equal(existsSync(marker), false, "the injected command must not run");
    assert.equal(typeof result.content, "string");
  } finally {
    s.cleanup();
  }
});
