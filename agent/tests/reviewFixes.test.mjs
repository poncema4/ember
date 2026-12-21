// Fixes from the independent review of the terminal features: secrets in /check-config server
// lines, UNC/device paths, the /save report, scan cancelling and the file cap, stricter chat
// routing, and UTF-16 text files.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { redactArgs, redactText } from "../src/redact.ts";
import { parseToolsConfig } from "../src/mcpConfig.ts";
import {
  detectSecurityRoute,
  isTooBroadFolder,
  isUncOrDevicePath,
  lexicallyInside,
  looksBinary,
  resolveUserPath,
  selectScanFiles,
} from "../src/reviewTargets.ts";
import { reportMarkdown } from "../src/report.ts";
import { decodeText, readReviewFile } from "../src/securityPrompts.ts";

const win = process.platform === "win32";

// 1. Secrets in server arguments and URLs -------------------------------------------------------

test("redact: URL user:password, query values, connection strings", () => {
  assert.equal(redactText("postgresql://admin:Hunter2Pass@db.internal/prod"), "postgresql://[redacted]@db.internal/prod");
  assert.equal(
    redactText("https://mcp.example.com/sse?api_key=sk-LEAKED&region=eu"),
    "https://mcp.example.com/sse?api_key=[redacted]&region=[redacted]",
  );
  assert.equal(redactText("https://mcp.example.com/sse"), "https://mcp.example.com/sse", "a plain URL is unchanged");
  assert.equal(redactText("Server=db;User Id=sa;Password=Hunter2;"), "Server=db;User Id=sa;Password=[redacted];");
});

test("redact: the value after secret flags, --flag=value, and known key formats", () => {
  assert.deepEqual(redactArgs(["--token", "ghp_SECRET"]), ["--token", "[redacted]"]);
  assert.deepEqual(redactArgs(["--api-key=abc123", "--password", "pw", "-t", "tok", "--secret", "s"]), [
    "--api-key=[redacted]",
    "--password",
    "[redacted]",
    "-t",
    "[redacted]",
    "--secret",
    "[redacted]",
  ]);
  assert.deepEqual(redactArgs(["--auth-header", "Bearer x"]), ["--auth-header", "[redacted]"]);
  for (const key of [
    "ghp_0123456789abcdefABCDEF",
    "github_pat_11ABCDEFG0123456789_abcdef",
    "sk-proj-0123456789abcdef",
    "sk-ant-api03-0123456789abcdef",
    "xoxb-1234567890-abcdefghij",
    "AKIAIOSFODNN7EXAMPLE",
    "AIzaSyD0123456789abcdefghijklmnopqrs",
    "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
  ]) {
    assert.deepEqual(redactArgs([key]), ["[redacted]"], key);
  }
  // Ordinary arguments stay readable.
  assert.deepEqual(redactArgs(["-y", "@modelcontextprotocol/server-filesystem", "C:\\data", "--port", "8080"]), [
    "-y",
    "@modelcontextprotocol/server-filesystem",
    "C:\\data",
    "--port",
    "8080",
  ]);
});

test("/check-config never puts the reviewer's example secrets in what it sends", () => {
  const items = parseToolsConfig(
    JSON.stringify({
      mcpServers: {
        pg: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://admin:Hunter2Pass@db.internal/prod"] },
        gh: { command: "gh-mcp", args: ["--token", "ghp_SECRET"] },
        remote: { url: "https://mcp.example.com/sse?api_key=sk-LEAKED" },
      },
    }),
  );
  const all = items.map((i) => i.text).join("\n");
  for (const secret of ["Hunter2Pass", "ghp_SECRET", "sk-LEAKED", "admin:"]) assert.ok(!all.includes(secret), secret);
  assert.match(all, /postgresql:\/\/\[redacted\]@db\.internal\/prod/);
  assert.match(all, /--token \[redacted\]/);
  assert.match(all, /sse\?api_key=\[redacted\]/);
});

// 2. UNC and device paths -------------------------------------------------------------------------

test("UNC and device paths are recognised and refused before any access", () => {
  for (const p of ["\\\\host\\share\\a.py", "//host/share/a.py", "\\\\?\\C:\\a.py", "\\\\.\\pipe\\x", " \\\\host\\s"]) {
    assert.equal(isUncOrDevicePath(p), true, p);
    assert.throws(() => resolveUserPath(win ? "C:\\ws" : "/ws", p), /UNC and device paths/, p);
  }
  for (const p of ["C:\\a.py", "src/a.py", "/home/a.py", "\\a.py"]) assert.equal(isUncOrDevicePath(p), false, p);
});

test("smart routing never touches a UNC path, not even to check that it exists", () => {
  const touched = [];
  const kindOf = (p) => {
    touched.push(p);
    return "file";
  };
  assert.equal(detectSecurityRoute("is \\\\attacker\\share\\a.py safe?", "C:\\ws", kindOf), null);
  assert.equal(detectSecurityRoute('is "//attacker/share/a.py" secure?', "C:\\ws", kindOf), null);
  assert.deepEqual(touched, []);
});

test("outside the workspace is decided from the path text alone", () => {
  const ws = win ? "C:\\work\\proj" : "/work/proj";
  assert.equal(lexicallyInside(ws, path.join(ws, "src", "a.py")), true);
  assert.equal(lexicallyInside(ws, path.resolve(ws, "..", "proj-evil", "a.py")), false);
  // A path on a drive or folder that does not exist still resolves (no file system access needed).
  const far = win ? "Q:\\does\\not\\exist\\a.py" : "/does/not/exist/a.py";
  assert.deepEqual(resolveUserPath(ws, far), { fullPath: far, outside: true });
});

// 3. /save sanitizes model output -------------------------------------------------------------------

test("the report strips control sequences and keeps every field on one line", () => {
  const v = {
    verdict: "unsafe",
    findings: [
      {
        category: "CWE-89\n# Injected heading",
        severity: "high\x1b[2J",
        evidence: "line one\r\nline two\x1b]52;c;ZXZpbA==\x07",
        fix: "use | params\n\n## fake",
      },
    ],
  };
  const md = reportMarkdown({ kind: "scan", title: "Scan\nof\x1b[31m src", rows: [{ label: "a|b\n.py", verdict: v }] });
  assert.ok(!md.includes("\x1b"), "no escape sequences");
  assert.ok(!/^# Injected heading/m.test(md), "a newline in a field cannot start a heading");
  assert.ok(!/^## fake/m.test(md));
  assert.match(md, /^Scan of src$/m);
  assert.match(md, /\| a\\\|b \.py \| UNSAFE \| CWE-89 # Injected heading · high \|/);
  assert.match(md, /- Evidence: line one line two$/m);
  assert.match(md, /- Fix: use \| params ## fake$/m);
});

// 4. Scan: cancel during the walk, nothing opened past the cap ------------------------------------------

test("selectScanFiles stops when cancelled and never opens files past the cap", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ember-cap-"));
  try {
    for (let i = 0; i < 5; i++) writeFileSync(path.join(root, `f${i}.py`), "x = 1\n");
    writeFileSync(path.join(root, "z_binary.py"), Buffer.from([0x41, 0x00])); // sorted last, past the cap
    const sel = await selectScanFiles(root, { maxFiles: 3 });
    assert.deepEqual(sel.files, ["f0.py", "f1.py", "f2.py"]);
    assert.deepEqual(sel.skipped, { tooLarge: 0, binary: 0, overCap: 3 }, "the binary file past the cap was not opened");

    const cancelled = await selectScanFiles(root, { isCancelled: () => true });
    assert.deepEqual(cancelled.files, []);
    assert.equal(cancelled.stoppedEarly, true);

    mkdirSync(path.join(root, "deep"));
    for (let i = 0; i < 5; i++) writeFileSync(path.join(root, "deep", `g${i}.py`), "y = 2\n");
    const limited = await selectScanFiles(root, { maxEntries: 4 });
    assert.equal(limited.stoppedEarly, true, "the listing stops at the entry limit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 5. Stricter chat routing ------------------------------------------------------------------------------

test("smart routing: only plain questions about a file's security", () => {
  const cwd = win ? "C:\\ws" : "/ws";
  const home = win ? "C:\\Users\\me" : "/home/me";
  const kinds = {
    [path.resolve(cwd, "src/a.py")]: "file",
    [path.resolve(cwd, "src")]: "dir",
    [home]: "dir",
    [path.parse(path.resolve(cwd)).root]: "dir",
  };
  const route = (line) => detectSecurityRoute(line, cwd, (p) => kinds[p] ?? null, home);

  assert.equal(route("is src/a.py secure?")?.kind, "review");
  assert.equal(route("can you check src/a.py for security issues")?.kind, "review");
  assert.equal(route("review src/a.py for vulnerabilities")?.kind, "review");
  assert.equal(route("does src/a.py have any injection bugs")?.kind, "review");

  // The reviewer's examples, and other messages that ask for something else.
  assert.equal(route("write a commit message for the security fix in src/a.py"), null);
  assert.equal(route("Is it safe to use eval in src/a.py?"), null);
  assert.equal(route("is it safe to share src/a.py with a friend"), null);
  assert.equal(route("explain why src/a.py is vulnerable?"), null);
  assert.equal(route("src/a.py has a security fix now"), null, "not a question");
  assert.equal(route("is it safe to run src/a.py?"), null);

  // Never the home folder or a drive root.
  assert.equal(route(`is ${home}${path.sep} secure?`), null);
  assert.equal(route(`is ${path.parse(path.resolve(cwd)).root} secure?`), null);
  assert.equal(isTooBroadFolder(path.dirname(home), home), true, "a folder above home is too broad");
  assert.equal(isTooBroadFolder(path.join(home, "proj"), home), false);
});

test('smart routing: "is ~/ secure?" never scans the real home folder', () => {
  const touched = [];
  const r = detectSecurityRoute("is ~/ secure?", os.tmpdir(), (p) => {
    touched.push(p);
    return "dir";
  });
  assert.equal(r, null);
});

// 6. UTF-16 text is text --------------------------------------------------------------------------------

test("UTF-16 LE/BE and UTF-8 files with a byte-order mark are read as text", async () => {
  const src = 'q = "SELECT " + uid\n';
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(src, "utf16le")]);
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(src, "utf16le").swap16()]);
  const u8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(src, "utf8")]);
  assert.equal(decodeText(le), src);
  assert.equal(decodeText(be), src);
  assert.equal(decodeText(u8), src);
  assert.throws(() => decodeText(Buffer.from([0x41, 0x00, 0x42])), /binary file/);

  const dir = mkdtempSync(path.join(os.tmpdir(), "ember-utf16-"));
  try {
    const file = path.join(dir, "app.py");
    writeFileSync(file, le);
    assert.equal(await looksBinary(file), false);
    assert.equal(await readReviewFile(file), src);
    const sel = await selectScanFiles(dir);
    assert.deepEqual(sel.files, ["app.py"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
