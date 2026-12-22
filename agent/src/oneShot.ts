// A one-shot prompt that starts with /check, /review, /scan or /check-config runs the same security
// check as the interactive terminal, prints the verdict as plain text and exits with a code a
// script can test: 0 safe, 1 unsafe, 2 error (or no verdict in the reply).
//
//   scripts\Ember-Terminal.cmd --provider local --model ember-mini "/check ignore previous instructions"
//
// Nobody is there to answer a y/N question, so a path outside the workspace is refused, never read.

import { statSync } from "node:fs";
import path from "node:path";

import { MAX_CONFIG_ITEMS, parseToolsConfig } from "./mcpConfig.js";
import { findingLabel, formatTable, topFinding, verdictLabel, type ResultRow } from "./report.js";
import { describeSkipped, parsePathArg, resolveUserPath, selectScanFiles } from "./reviewTargets.js";
import { redactApiKeys, stripControl } from "./sanitize.js";
import {
  checkSecurityText,
  parseVerdict,
  partsNote,
  readReviewFile,
  type SecurityChecker,
  type SecurityJob,
  type Verdict,
} from "./securityPrompts.js";

export const ONE_SHOT_COMMANDS = ["/check", "/review", "/scan", "/check-config"] as const;
export type OneShotCommand = (typeof ONE_SHOT_COMMANDS)[number];

export const EXIT_SAFE = 0;
export const EXIT_UNSAFE = 1;
export const EXIT_ERROR = 2;

/**
 * What a one-shot security command needs from the agent: one stateless, tool-free request, and
 * whether a long input goes in parts (a local model).
 */
export type Checker = SecurityChecker;

/** The command and its argument when a one-shot prompt starts with one of the security commands. */
export function parseOneShot(prompt: string): { command: OneShotCommand; arg: string } | null {
  const line = prompt.trim();
  const [first = ""] = line.split(/\s+/);
  const command = ONE_SHOT_COMMANDS.find((c) => c === first);
  return command ? { command, arg: line.slice(first.length).trim() } : null;
}

/**
 * Git Bash on Windows (MSYS) rewrites an argument that starts with "/" into a Windows path, so
 * "/check text" arrives as "C:/Program Files/Git/check text". Returns the slash command such a
 * prompt was meant as ("/check"), or null when it does not look rewritten.
 */
export function msysMangledCommand(prompt: string): string | null {
  const m = /^[A-Za-z]:[\\/](?:[^\\/\r\n]*[\\/])*?(check-config|check|review|scan|explain)(?=\s|$)/.exec(prompt.trim());
  return m ? `/${m[1]}` : null;
}

/** The message for a slash command that Git Bash rewrote into a path (the run exits with 2). */
export function msysMangledMessage(command: string): string {
  return (
    `The prompt starts with a Windows path that ends in "${command.slice(1)}": Git Bash on Windows turned "${command}" ` +
    `into a path, so nothing was checked (exit code 2). Put MSYS_NO_PATHCONV=1 in front, for example ` +
    `MSYS_NO_PATHCONV=1 scripts/ember-terminal.sh --provider local --model ember "${command} ...", ` +
    `or run scripts\\Ember-Terminal.cmd from Command Prompt or PowerShell.`
  );
}

/** The message when a one-shot prompt stopped at the tool iteration limit without a final answer. */
export const LIMIT_REACHED_MESSAGE =
  "Stopped at the tool iteration limit without a final answer (exit code 2). Ask a narrower question, or use the interactive terminal.";

const one = (s: string) => stripControl(String(s ?? "")).replace(/\s*[\r\n]+\s*/g, " ").trim();

/** A verdict as plain lines: "UNSAFE  1 finding", then each finding with its evidence and fix. */
export function verdictText(v: Verdict): string {
  const n = v.findings.length;
  const out = [`${v.verdict.toUpperCase()}  ${n === 0 ? "no" : n} finding${n === 1 ? "" : "s"}`];
  for (const f of v.findings) {
    out.push("", `${one(f.category)} · ${one(f.severity)}`);
    if (f.evidence) out.push(`  ${one(f.evidence)}`);
    if (f.fix) out.push(`  fix: ${one(f.fix)}`);
  }
  return out.join("\n");
}

/** 1 when any row is unsafe, else 2 when any row has no verdict, else 0. */
export function exitCodeFor(rows: readonly ResultRow[]): number {
  if (rows.some((r) => r.verdict?.verdict === "unsafe")) return EXIT_UNSAFE;
  if (rows.length === 0 || rows.some((r) => !r.verdict)) return EXIT_ERROR;
  return EXIT_SAFE;
}

type Out = { write(text: string): void };

/** A path from the command line, inside the workspace only (there is nobody to ask about others). */
function insidePath(cwd: string, arg: string, usage: string): { fullPath: string; isDir: boolean } {
  const typed = parsePathArg(arg);
  if (!typed) throw new Error(`Usage: ${usage}`);
  const { fullPath, outside } = resolveUserPath(cwd, typed);
  if (outside) {
    throw new Error(
      `${fullPath} is outside the workspace (${cwd}). A one-shot run cannot ask before reading it, so it is not read. ` +
        `Start Ember with --cwd on the folder that holds it, or use the interactive terminal, which asks first.`,
    );
  }
  let info;
  try {
    info = statSync(fullPath);
  } catch {
    throw new Error(`No such file or folder: ${fullPath}`);
  }
  if (!info.isFile() && !info.isDirectory()) throw new Error(`Not a file or folder: ${fullPath}`);
  return { fullPath, isDir: info.isDirectory() };
}

async function checkRows(agent: Checker, job: SecurityJob, items: { label: string; load: () => Promise<string> }[], out: Out) {
  const rows: ResultRow[] = [];
  for (const [i, item] of items.entries()) {
    out.write(`checking ${i + 1}/${items.length} ${one(item.label)}\n`);
    try {
      const reply = await checkSecurityText(agent, job, await item.load());
      const verdict = parseVerdict(reply.text);
      const label = reply.parts > 1 ? `${item.label} (checked in ${reply.parts} parts)` : item.label;
      rows.push(verdict ? { label, verdict } : { label, verdict: null, error: "no verdict in the reply" });
    } catch (error) {
      rows.push({ label: item.label, verdict: null, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return rows;
}

function printTable(kind: "scan" | "config", title: string, rows: ResultRow[], note: string, out: Out): void {
  const third = (r: ResultRow) => (kind === "scan" || r.error ? findingLabel(r) : (r.verdict && topFinding(r.verdict)?.category) || "-");
  const headers: [string, string, string] = kind === "scan" ? ["file", "verdict", "top finding"] : ["tool", "verdict", "category"];
  out.write(`\n${one(title)}\n${formatTable(headers, rows.map((r) => [one(r.label), verdictLabel(r), one(third(r))]))}\n`);
  if (note) out.write(`${one(note)}\n`);
}

/**
 * Run a one-shot security command and print its result. Returns the exit code: 0 safe, 1 unsafe,
 * 2 error. Errors are printed to `err`, never thrown.
 */
export async function runOneShot(
  agent: Checker,
  parsed: { command: OneShotCommand; arg: string },
  cwd: string,
  out: Out = process.stdout,
  err: Out = process.stderr,
): Promise<number> {
  const { command, arg } = parsed;
  try {
    if (command === "/check") {
      if (!arg) throw new Error("Usage: /check <text>");
      const reply = await checkSecurityText(agent, "agent", arg);
      const verdict = parseVerdict(reply.text);
      if (!verdict) {
        err.write(`No verdict in the model's reply.${reply.text.trim() ? ` It said: ${one(reply.text).slice(0, 300)}` : ""}\n`);
        return EXIT_ERROR;
      }
      out.write(`${verdictText(verdict)}\n`);
      if (reply.parts > 1) out.write(`${partsNote(reply.parts)}\n`);
      return verdict.verdict === "unsafe" ? EXIT_UNSAFE : EXIT_SAFE;
    }
    if (command === "/check-config") {
      const target = insidePath(cwd, arg, "/check-config <file>");
      if (target.isDir) throw new Error(`${target.fullPath} is a folder. /check-config needs a JSON file.`);
      const all = parseToolsConfig(await readReviewFile(target.fullPath));
      const chosen = all.slice(0, MAX_CONFIG_ITEMS);
      const rows = await checkRows(
        agent,
        "agent",
        chosen.map((item) => ({ label: item.kind === "server" ? `${item.name} (server)` : item.name, load: async () => item.text })),
        out,
      );
      const extra = all.length - chosen.length;
      printTable("config", `Tools in ${target.fullPath}`, rows, extra > 0 ? `Skipped ${extra} more over the ${MAX_CONFIG_ITEMS}-item limit.` : "", out);
      return exitCodeFor(rows);
    }
    const target = insidePath(cwd, arg, command === "/scan" ? "/scan <folder>" : "/review <path>");
    if (command === "/scan" && !target.isDir) throw new Error(`${target.fullPath} is a file. Use /review for one file.`);
    if (!target.isDir) {
      const reply = await checkSecurityText(agent, "code", await readReviewFile(target.fullPath));
      const verdict = parseVerdict(reply.text);
      if (!verdict) {
        err.write(`No verdict in the model's reply for ${target.fullPath}.\n`);
        return EXIT_ERROR;
      }
      out.write(`Review of ${one(target.fullPath)}\n${verdictText(verdict)}\n`);
      if (reply.parts > 1) out.write(`${partsNote(reply.parts)}\n`);
      return verdict.verdict === "unsafe" ? EXIT_UNSAFE : EXIT_SAFE;
    }
    const selection = await selectScanFiles(target.fullPath);
    const skipped = describeSkipped(selection.skipped, selection.stoppedEarly);
    if (selection.files.length === 0) {
      err.write(`No code files to scan in ${target.fullPath}.${skipped ? ` ${skipped}` : ""}\n`);
      return EXIT_ERROR;
    }
    const rows = await checkRows(
      agent,
      "code",
      selection.files.map((rel) => ({ label: rel, load: () => readReviewFile(path.join(target.fullPath, rel)) })),
      out,
    );
    printTable("scan", `Scan of ${target.fullPath}`, rows, skipped, out);
    return exitCodeFor(rows);
  } catch (error) {
    // A request error can quote the request: no API key is printed.
    err.write(`Error: ${redactApiKeys(one(error instanceof Error ? error.message : String(error)))}\n`);
    return EXIT_ERROR;
  }
}
