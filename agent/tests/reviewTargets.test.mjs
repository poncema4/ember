// /review and /scan paths, folder file selection, and smart routing of security questions.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, openSync, ftruncateSync, closeSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  describeSkipped,
  detectSecurityRoute,
  parsePathArg,
  pathCandidates,
  resolveUserPath,
  selectScanFiles,
} from "../src/reviewTargets.ts";
import { MAX_REVIEW_FILE_BYTES } from "../src/securityPrompts.ts";

const win = process.platform === "win32";

test("parsePathArg removes one pair of quotes and keeps spaces", () => {
  assert.equal(parsePathArg('"C:\\Users\\Owner\\My Files\\app.py"'), "C:\\Users\\Owner\\My Files\\app.py");
  assert.equal(parsePathArg("'src/my file.py'"), "src/my file.py");
  assert.equal(parsePathArg("  src/db.py  "), "src/db.py");
  assert.equal(parsePathArg("C:\\Users\\Owner\\Desktop\\app.py"), "C:\\Users\\Owner\\Desktop\\app.py");
  assert.equal(parsePathArg('"unclosed.py'), '"unclosed.py', "a lone quote is part of the name");
  assert.equal(parsePathArg(""), "");
  assert.equal(parsePathArg("~"), os.homedir());
  assert.equal(parsePathArg("~/x.py"), path.join(os.homedir(), "x.py"));
});

test("resolveUserPath: relative paths stay inside, absolute paths elsewhere are outside", () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-ws-"));
  const other = mkdtempSync(path.join(os.tmpdir(), "ember-other-"));
  try {
    assert.deepEqual(resolveUserPath(ws, "src/a.py"), { fullPath: path.join(ws, "src", "a.py"), outside: false });
    assert.equal(resolveUserPath(ws, "../x.py").outside, true);
    assert.equal(resolveUserPath(ws, path.join(other, "app.py")).outside, true);
    assert.equal(resolveUserPath(ws, path.join(ws, "in.py")).outside, false, "absolute but inside");
    assert.equal(resolveUserPath(`${ws}-evil`, "a.py").outside, false); // its own workspace
    assert.equal(resolveUserPath(ws, `${ws}-evil${path.sep}a.py`).outside, true, "a sibling with the same prefix is outside");
    if (win) {
      assert.equal(resolveUserPath(ws, "C:\\Users\\Owner\\Desktop\\app.py").outside, !ws.toLowerCase().startsWith("c:\\users\\owner\\desktop"));
      assert.equal(resolveUserPath(ws, ws.toUpperCase() + "\\a.py").outside, false, "case-insensitive on Windows");
    }
    assert.throws(() => resolveUserPath(ws, ""), /No path/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("selectScanFiles keeps code files and skips dependency folders, binaries and big files", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ember-scan-"));
  try {
    const put = (rel, data = "print(1)\n") => {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), data);
    };
    put("app.py");
    put("src/db.ts");
    put("src/deep/util.go");
    put("README.md"); // not code
    put("notes.txt");
    put("node_modules/lib/index.js");
    put(".git/hooks/pre-commit.sh");
    put(".venv/lib/site.py");
    put("venv/x.py");
    put("dist/bundle.js");
    put("build/out.js");
    put("blob.js", Buffer.from([0x41, 0x00, 0x42]));
    const fd = openSync(path.join(root, "huge.py"), "w");
    ftruncateSync(fd, MAX_REVIEW_FILE_BYTES + 1);
    closeSync(fd);

    const sel = await selectScanFiles(root);
    assert.deepEqual(sel.files, ["app.py", "src/db.ts", "src/deep/util.go"]);
    assert.deepEqual(sel.skipped, { tooLarge: 1, binary: 1, overCap: 0 });
    assert.equal(describeSkipped(sel.skipped), "Skipped 2 files: 1 too large, 1 binary.");

    for (let i = 0; i < 6; i++) put(`many/f${i}.py`);
    const capped = await selectScanFiles(root, { maxFiles: 4 });
    assert.equal(capped.files.length, 4);
    assert.equal(capped.skipped.overCap, 5);
    assert.match(describeSkipped(capped.skipped), /5 over the 25-file limit/);
    assert.equal(describeSkipped({ tooLarge: 0, binary: 0, overCap: 0 }), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pathCandidates finds quoted paths and strips trailing punctuation", () => {
  assert.deepEqual(pathCandidates('is "C:\\My Files\\app.py" safe?').slice(0, 1), ["C:\\My Files\\app.py"]);
  assert.ok(pathCandidates("is src/db.py vulnerable?").includes("src/db.py"));
  assert.ok(pathCandidates("check (app.py).").includes("app.py"));
});

test("smart routing: security questions about a real code file or folder become /review or /scan", () => {
  const cwd = win ? "C:\\ws" : "/ws";
  const fs = {
    [path.resolve(cwd, "app.py")]: "file",
    [path.resolve(cwd, "src/db.py")]: "file",
    [path.resolve(cwd, "src")]: "dir",
    [path.resolve(cwd, "README.md")]: "file",
    [path.resolve(cwd, "C:\\Users\\Owner\\Desktop\\app.py")]: "file",
    [path.resolve(cwd, "C:\\My Files\\run.js")]: "file",
  };
  const kindOf = (p) => fs[p] ?? null;
  const route = (line) => detectSecurityRoute(line, cwd, kindOf);

  assert.deepEqual(route("is app.py safe?"), { kind: "review", typed: "app.py", fullPath: path.resolve(cwd, "app.py") });
  assert.equal(route("Is src/db.py vulnerable to SQL injection?")?.kind, "review");
  assert.equal(route("any vulnerabilities in src/ ?")?.kind, "scan");
  assert.equal(route("can someone exploit src/db.py")?.kind, "review");
  assert.equal(route("how secure is app.py?")?.kind, "review");
  if (win) {
    assert.equal(route("is C:\\Users\\Owner\\Desktop\\app.py safe")?.typed, "C:\\Users\\Owner\\Desktop\\app.py");
    assert.equal(route('is "C:\\My Files\\run.js" secure?')?.typed, "C:\\My Files\\run.js");
  }

  // Negatives: no security word, no real path, not code, a URL, or a question about a file operation.
  assert.equal(route("what does app.py do?"), null);
  assert.equal(route("explain src/db.py"), null);
  assert.equal(route("is missing.py safe?"), null, "the file must exist");
  assert.equal(route("is README.md safe?"), null, "not a code file");
  assert.equal(route("is src safe?"), null, "a bare folder name is not taken as a path");
  assert.equal(route("is https://example.com/app.py safe?"), null);
  assert.equal(route("is it safe to delete app.py?"), null);
  assert.equal(route("what is SQL injection?"), null);
  assert.equal(route("/review app.py is it safe"), null, "commands are not routed");
  assert.equal(route(""), null);
});

test("smart routing with real files on disk", () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "ember-route-"));
  try {
    writeFileSync(path.join(ws, "login.py"), "x = 1\n");
    assert.equal(detectSecurityRoute("is login.py secure", ws)?.kind, "review");
    assert.equal(detectSecurityRoute("is nothere.py secure", ws), null);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
