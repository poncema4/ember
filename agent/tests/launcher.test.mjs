// scripts/Ember-Terminal.cmd's script (scripts/Ember-Terminal.ps1) and scripts/ember-terminal.sh in a sandbox: a copied repo
// folder and FAKE node, npm, ollama and winget passed by full path (never found through PATH), so a test can
// never install anything, reach the real Ollama models or run the real agent.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const isWin = process.platform === "win32";
const sandboxes = [];
const mkSandbox = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
};
// The environment the launchers see: the real one minus anything that would change where --cwd is read from.
const baseEnv = () => {
  const env = { ...process.env };
  delete env.EMBER_START_DIR;
  return env;
};
test.after(() => {
  for (const d of sandboxes) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

// ---------------------------------------------------------------- Windows (PowerShell 5.1)

function winSandbox({ node = "v24.1.0", ollama = "stopped", env = "" } = {}) {
  const tmp = mkSandbox("ember-launch-");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(repo, "agent"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "scripts", "Ember-Terminal.ps1"), path.join(repo, "scripts", "Ember-Terminal.ps1"));
  fs.copyFileSync(path.join(ROOT, "scripts", "Ember-Terminal.cmd"), path.join(repo, "scripts", "Ember-Terminal.cmd"));
  fs.writeFileSync(path.join(repo, "agent", "package.json"), '{"name":"x","engines":{"node":">=22"}}');
  fs.writeFileSync(path.join(repo, "agent", "package-lock.json"), '{"lockfileVersion":3}');
  if (env) fs.writeFileSync(path.join(repo, "agent", ".env"), env);
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  const w = (name, body) => fs.writeFileSync(path.join(bin, name), "@echo off\r\n" + body.join("\r\n") + "\r\n", "ascii");
  const nodeOk = ["echo node %*>>\"%~dp0calls.log\"", "echo v24.1.0"];
  w("node-ok.cmd", nodeOk);
  if (node) w("node.cmd", ["echo node %*>>\"%~dp0calls.log\"", `echo ${node}`]);
  w("npm.cmd", [
    "echo npm %* @ %CD%>>\"%~dp0calls.log\"",
    "if \"%1\"==\"ci\" mkdir node_modules 2>nul",
    "exit /b 0",
  ]);
  const ollamaBody = [
    "echo ollama %*>>\"%~dp0calls.log\"",
    "if \"%1\"==\"serve\" (echo.>\"%~dp0serving\"& exit /b 0)",
    "if exist \"%~dp0serving\" exit /b 0",
    "exit /b 1",
  ];
  w("ollama-ok.cmd", ollamaBody);
  if (ollama) w("ollama.cmd", ollamaBody);
  if (ollama === "running") fs.writeFileSync(path.join(bin, "serving"), "");
  // The fake winget "installs" by copying the ready fake into place.
  w("winget.cmd", [
    "echo winget %*>>\"%~dp0calls.log\"",
    "if \"%4\"==\"OpenJS.NodeJS.LTS\" copy /y \"%~dp0node-ok.cmd\" \"%~dp0node.cmd\" >nul",
    "if \"%4\"==\"Ollama.Ollama\" copy /y \"%~dp0ollama-ok.cmd\" \"%~dp0ollama.cmd\" >nul",
    "exit /b 0",
  ]);
  return { tmp, repo, bin, log: path.join(bin, "calls.log") };
}

const fakeArgs = (sb) => [
  "-NodeCmd", path.join(sb.bin, "node.cmd"), "-NpmCmd", path.join(sb.bin, "npm.cmd"),
  "-OllamaCmd", path.join(sb.bin, "ollama.cmd"), "-WingetCmd", path.join(sb.bin, "winget.cmd"),
];

// Runs the .ps1 directly, from sb.cwd when set, else the sandbox folder.
function runPs(sb, answers, ...extra) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(sb.repo, "scripts", "Ember-Terminal.ps1"), ...fakeArgs(sb), ...extra],
    {
      input: answers,
      encoding: "utf8",
      cwd: sb.cwd ?? sb.tmp,
      timeout: 120_000,
      env: { ...baseEnv(), LOCALAPPDATA: path.join(sb.tmp, "lad") },
    },
  );
  const calls = fs.existsSync(sb.log) ? fs.readFileSync(sb.log, "utf8") : "";
  return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status, calls };
}

const win = { skip: isWin ? false : "Windows PowerShell only" };

test("PowerShell 5.1 parses the launcher without errors, and it is ASCII only", win, () => {
  const file = path.join(ROOT, "scripts", "Ember-Terminal.ps1");
  assert.ok(/^[\x00-\x7f]*$/.test(fs.readFileSync(file, "latin1")), "non-ASCII character in the .ps1");
  assert.ok(/^[\x00-\x7f]*$/.test(fs.readFileSync(path.join(ROOT, "scripts", "Ember-Terminal.cmd"), "latin1")));
  const ps =
    "$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:EMBER_PS1,[ref]$t,[ref]$e);" +
    "if($e.Count){$e|ForEach-Object{Write-Output $_.Message};exit 1};Write-Output $PSVersionTable.PSVersion.Major";
  const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", env: { ...process.env, EMBER_PS1: file } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), "5");
});

test("first run: starts Ollama, installs packages once, passes the agent flags through", win, () => {
  const sb = winSandbox();
  const first = runPs(sb, "", "--setup", "--model", "x y");
  assert.equal(first.code, 0, first.out);
  assert.match(first.calls, /ollama serve/);
  assert.match(first.out, /Ollama: running/);
  assert.match(first.calls, /npm ci --no-audit --no-fund @ .*\\agent/);
  assert.match(first.calls, /npm run dev -- --setup --model "x y" @ .*\\agent/);
  assert.doesNotMatch(first.calls, /winget/);

  // The stamp is the lock file's SHA-256 in lowercase, as ember-terminal.sh writes it, so switching
  // between the two scripts does not rerun npm ci.
  const stamp = fs.readFileSync(path.join(sb.repo, "agent", "node_modules", ".ember-terminal-installed"), "utf8").trim();
  assert.match(stamp, /^[0-9a-f]{64}$/);

  const again = runPs(sb, "");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Packages already installed/);
  assert.equal((again.calls.match(/npm ci/g) ?? []).length, 1, "npm ci ran again with an unchanged lock file");
  assert.match(again.calls, /npm run dev\s+@/);

  fs.writeFileSync(path.join(sb.repo, "agent", "package-lock.json"), '{"lockfileVersion":3,"changed":true}');
  const changed = runPs(sb, "");
  assert.equal((changed.calls.match(/npm ci/g) ?? []).length, 2, "npm ci did not run after package-lock.json changed");
});

test("Node missing: n installs nothing and stops with the download link", win, () => {
  const sb = winSandbox({ node: null });
  const r = runPs(sb, "n\n");
  assert.equal(r.code, 1);
  assert.match(r.out, /Node\.js is not installed/);
  assert.match(r.out, /https:\/\/nodejs\.org/);
  assert.doesNotMatch(r.calls, /winget|npm/);
});

test("Node too old: y installs Node.js LTS with winget, then the agent starts", win, () => {
  const sb = winSandbox({ node: "v20.11.0" });
  const r = runPs(sb, "y\n");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Node\.js 20 is installed, but Ember needs 22 or newer/);
  assert.match(r.calls, /winget install -e --id OpenJS\.NodeJS\.LTS/);
  assert.match(r.out, /Node\.js: version 24/);
  assert.match(r.calls, /npm run dev/);
});

test("Ollama missing: n continues without it; y installs it with winget", win, () => {
  const no = winSandbox({ ollama: null });
  const r1 = runPs(no, "n\n");
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /only needed for local models/);
  assert.match(r1.out, /Continuing without Ollama/);
  assert.doesNotMatch(r1.calls, /winget|ollama/);
  assert.match(r1.calls, /npm run dev/);

  const yes = winSandbox({ ollama: null });
  const r2 = runPs(yes, "y\n");
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.calls, /winget install -e --id Ollama\.Ollama/);
  assert.match(r2.out, /Ollama: running/);
});

test("Ollama already running is left alone; a cloud provider in agent/.env skips the check", win, () => {
  const running = winSandbox({ ollama: "running" });
  const r1 = runPs(running, "");
  assert.match(r1.calls, /ollama list/);
  assert.doesNotMatch(r1.calls, /ollama serve/);

  const cloud = winSandbox({ ollama: null, env: "EMBER_PROVIDER=openai\nOPENAI_API_KEY=x\n" });
  const r2 = runPs(cloud, "");
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /set to use openai, so Ollama is not needed/);
  assert.doesNotMatch(r2.calls, /winget|ollama/);
});

test("a failed package install stops before the agent starts", win, () => {
  const sb = winSandbox();
  fs.writeFileSync(path.join(sb.bin, "npm.cmd"), '@echo off\r\necho npm %*>>"%~dp0calls.log"\r\nexit /b 1\r\n', "ascii");
  const r = runPs(sb, "");
  assert.equal(r.code, 1);
  assert.match(r.out, /Installing the packages failed/);
  assert.doesNotMatch(r.calls, /npm run dev/);
});

test("npm's warnings on stderr print as plain lines, not a NativeCommandError block", win, () => {
  const sb = winSandbox();
  fs.writeFileSync(
    path.join(sb.bin, "npm.cmd"),
    '@echo off\r\necho npm %* @ %CD%>>"%~dp0calls.log"\r\nif "%1"=="ci" (echo npm warn deprecated inflight@1.0.6: not supported 1>&2& mkdir node_modules 2>nul)\r\nexit /b 0\r\n',
    "ascii",
  );
  const r = runPs(sb, "");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /npm warn deprecated inflight@1\.0\.6/);
  assert.doesNotMatch(r.out, /NativeCommandError|RemoteException|CategoryInfo/);
  assert.match(r.out, /"npm warn" and "npm notice" lines are normal/);
  assert.match(r.calls, /npm run dev/);
});

test("Ember-Terminal.cmd passes the agent's exit code through (a one-shot /check: 0 safe, 1 unsafe, 2 error)", win, () => {
  const sb = winSandbox({ ollama: "running" });
  fs.writeFileSync(
    path.join(sb.bin, "npm.cmd"),
    '@echo off\r\necho npm %* @ %CD%>>"%~dp0calls.log"\r\nif "%1"=="ci" (mkdir node_modules 2>nul& exit /b 0)\r\nexit /b 2\r\n',
    "ascii",
  );
  const r = runCmd(sb, "--provider", "local", "/check hello");
  assert.equal(r.code, 2, r.out);
  assert.doesNotMatch(r.out, /Press any key/, "a run with arguments never waits for a key");
});

// Runs scripts\Ember-Terminal.cmd itself, which changes to the repo folder before starting PowerShell.
function runCmd(sb, ...extra) {
  const r = spawnSync("cmd.exe", ["/d", "/c", path.join(sb.repo, "scripts", "Ember-Terminal.cmd"), ...fakeArgs(sb), ...extra], {
    input: "",
    encoding: "utf8",
    cwd: sb.cwd ?? sb.tmp,
    timeout: 120_000,
    env: { ...baseEnv(), LOCALAPPDATA: path.join(sb.tmp, "lad") },
  });
  const calls = fs.existsSync(sb.log) ? fs.readFileSync(sb.log, "utf8") : "";
  return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status, calls };
}

const devLine = (calls) => calls.split(/\r?\n/).find((l) => l.startsWith("npm run dev")) ?? "";
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);

test("a relative --cwd (both forms) is read from the folder the script was started in; full paths are kept", win, () => {
  const sb = winSandbox({ ollama: "running" });
  sb.cwd = path.join(sb.tmp, "work");
  fs.mkdirSync(sb.cwd);
  const proj = escRe(path.join(sb.tmp, "proj"));

  const split = runPs(sb, "", "--cwd", "..\\proj", "--deep");
  assert.equal(split.code, 0, split.out);
  assert.match(devLine(split.calls), new RegExp(`^npm run dev -- --cwd ${proj} --deep @ .*\\\\agent$`));

  fs.rmSync(sb.log);
  const joined = runPs(sb, "", "--cwd=sub");
  assert.match(devLine(joined.calls), new RegExp(`^npm run dev -- --cwd ${escRe(path.join(sb.cwd, "sub"))} @`));

  fs.rmSync(sb.log);
  const full = path.join(sb.tmp, "elsewhere");
  const kept = runPs(sb, "", "--cwd", full);
  assert.match(devLine(kept.calls), new RegExp(`^npm run dev -- --cwd ${escRe(full)} @`));

  // Through the .cmd, which changes to the repo folder first: still read from where it was started.
  fs.rmSync(sb.log);
  const viaCmd = runCmd(sb, "--cwd", "app");
  assert.equal(viaCmd.code, 0, viaCmd.out);
  assert.match(devLine(viaCmd.calls), new RegExp(`^npm run dev -- --cwd ${escRe(path.join(sb.cwd, "app"))} @`));

  // No --cwd: nothing is added.
  fs.rmSync(sb.log);
  const none = runCmd(sb, "--setup");
  assert.equal(none.code, 0, none.out);
  assert.match(devLine(none.calls), /^npm run dev -- --setup @/);
});

// ---------------------------------------------------------------- macOS / Linux (POSIX sh)

function findSh() {
  if (!isWin) return "/bin/sh";
  // Git for Windows' sh, never System32\bash.exe (that is WSL, a different machine).
  for (const p of [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "sh.exe")]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}
const SH = findSh();
const posix = { skip: SH ? false : "no POSIX sh" };
const toSh = (p) => p.replace(/\\/g, "/");

function shSandbox({ node = "v24.1.0", ollama = true } = {}) {
  const tmp = mkSandbox("ember-launch-sh-");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, "agent"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "scripts", "ember-terminal.sh"), path.join(repo, "scripts", "ember-terminal.sh"));
  fs.writeFileSync(path.join(repo, "agent", "package.json"), '{"name":"x","engines":{"node":">=22"}}');
  fs.writeFileSync(path.join(repo, "agent", "package-lock.json"), '{"lockfileVersion":3}');
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  const log = toSh(path.join(bin, "calls.log"));
  const w = (name, body) => fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body.join("\n") + "\n", { mode: 0o755 });
  w("node", [`echo "node $*" >> '${log}'`, `echo ${node}`]);
  w("npm", [`echo "npm $* @ $(pwd)" >> '${log}'`, 'if [ "$1" = ci ]; then mkdir -p node_modules; fi', "exit 0"]);
  w("ollama", [
    `echo "ollama $*" >> '${log}'`,
    `if [ "$1" = serve ]; then : > '${toSh(path.join(bin, "serving"))}'; exit 0; fi`,
    `[ -f '${toSh(path.join(bin, "serving"))}' ]`,
  ]);
  return {
    tmp, repo, bin, log: path.join(bin, "calls.log"),
    env: {
      ...baseEnv(),
      NODE: node ? toSh(path.join(bin, "node")) : toSh(path.join(bin, "no-node")),
      NPM: toSh(path.join(bin, "npm")),
      OLLAMA: ollama ? toSh(path.join(bin, "ollama")) : toSh(path.join(bin, "no-ollama")),
    },
  };
}

function runSh(sb, ...args) {
  const r = spawnSync(SH, [toSh(path.join(sb.repo, "scripts", "ember-terminal.sh")), ...args], {
    encoding: "utf8", cwd: sb.cwd ?? sb.tmp, env: sb.env, timeout: 60_000,
  });
  const calls = fs.existsSync(sb.log) ? fs.readFileSync(sb.log, "utf8") : "";
  return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status, calls };
}

test("ember-terminal.sh: starts Ollama, installs once, passes flags through", posix, () => {
  const sb = shSandbox();
  const r = runSh(sb, "--setup");
  assert.equal(r.code, 0, r.out);
  assert.match(r.calls, /ollama serve/);
  assert.match(r.calls, /npm ci --no-audit --no-fund @ .*agent/);
  assert.match(r.calls, /npm run dev -- --setup @ .*agent/);
  const again = runSh(sb);
  assert.match(again.out, /Packages already installed/);
  assert.equal((again.calls.match(/npm ci/g) ?? []).length, 1);
});

test("ember-terminal.sh: missing tools print the install command and install nothing", posix, () => {
  const old = shSandbox({ node: "v20.1.0" });
  const r1 = runSh(old);
  assert.equal(r1.code, 1);
  assert.match(r1.out, /Node\.js 20 is installed, but Ember needs 22 or newer/);
  assert.match(r1.out, /brew install node|nvm install --lts/);
  assert.doesNotMatch(r1.calls, /npm/);

  const noOllama = shSandbox({ ollama: false });
  const r2 = runSh(noOllama);
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /brew install ollama|ollama\.com\/install\.sh/);
  assert.match(r2.calls, /npm run dev/);
});

test("ember-terminal.sh: a relative --cwd (both forms) is read from the folder it was started in; full paths are kept", posix, () => {
  const sb = shSandbox();
  sb.cwd = path.join(sb.tmp, "work");
  fs.mkdirSync(sb.cwd);
  fs.mkdirSync(path.join(sb.tmp, "proj"));
  const tmpName = escRe(path.basename(sb.tmp));

  const split = runSh(sb, "--cwd", "../proj", "--deep");
  assert.equal(split.code, 0, split.out);
  assert.match(devLine(split.calls), new RegExp(`^npm run dev -- --cwd \\S*/${tmpName}/proj --deep @ \\S*/agent$`));

  fs.rmSync(sb.log);
  const joined = runSh(sb, "--cwd=sub");
  assert.match(devLine(joined.calls), new RegExp(`^npm run dev -- --cwd \\S*/${tmpName}/work/sub @`), "a folder that does not exist is still made full");

  fs.rmSync(sb.log);
  const kept = runSh(sb, "--cwd", "/opt/my app", "--setup");
  assert.match(devLine(kept.calls), /^npm run dev -- --cwd \/opt\/my app --setup @/);

  fs.rmSync(sb.log);
  const none = runSh(sb, "--setup");
  assert.match(devLine(none.calls), /^npm run dev -- --setup @/);
});
