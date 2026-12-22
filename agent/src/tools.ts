import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { system32Exe } from "./envPath.js";
import { redactApiKeys } from "./sanitize.js";

const execFileAsync = promisify(execFile);

export type ToolDefinition = {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
};

export type ToolResult = {
  isError?: boolean;
  content: string;
};

export type ToolHandler = (input: Record<string, unknown>, cwd: string) => Promise<ToolResult>;

/** Resolve symlinks/junctions for the path, or for its nearest existing parent (new files). */
function realpathOfNearest(p: string): string {
  let cur = p;
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return p;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(realpathSync.native(cur), ...rest);
}

function isInside(root: string, target: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const rel = path.relative(norm(root), norm(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a user-supplied path and refuse anything outside the workspace. Uses path.relative
 * (not a string prefix, which let "ws-evil" pass for "ws") and real paths (so a link inside the
 * workspace cannot point outside it). Case-insensitive on Windows.
 */
export function resolveWithinCwd(cwd: string, maybeRelative: string): string {
  const root = realpathOfNearest(path.resolve(cwd));
  const resolved = path.resolve(cwd, maybeRelative);
  if (!isInside(path.resolve(cwd), resolved) || !isInside(root, realpathOfNearest(resolved))) {
    throw new Error(`Path escapes working directory: ${maybeRelative}`);
  }
  return resolved;
}

async function listFiles(input: Record<string, unknown>, cwd: string): Promise<ToolResult> {
  const target = typeof input.path === "string" ? input.path : ".";
  const fullPath = resolveWithinCwd(cwd, target);
  const entries = await fs.readdir(fullPath, { withFileTypes: true });
  const lines = entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => `${entry.isDirectory() ? "dir " : "file"} ${entry.name}`);
  return {
    content: lines.length > 0 ? lines.join("\n") : "(empty directory)",
  };
}

async function readFile(input: Record<string, unknown>, cwd: string): Promise<ToolResult> {
  if (typeof input.path !== "string") {
    throw new Error("path is required");
  }
  const fullPath = resolveWithinCwd(cwd, input.path);
  const content = await fs.readFile(fullPath, "utf8");
  return { content };
}

async function writeFile(input: Record<string, unknown>, cwd: string): Promise<ToolResult> {
  if (typeof input.path !== "string") {
    throw new Error("path is required");
  }
  if (typeof input.content !== "string") {
    throw new Error("content is required");
  }
  const fullPath = resolveWithinCwd(cwd, input.path);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, input.content, "utf8");
  return { content: `Wrote ${input.path}` };
}

async function searchText(input: Record<string, unknown>, cwd: string): Promise<ToolResult> {
  if (typeof input.query !== "string" || input.query.length === 0) {
    throw new Error("query is required");
  }
  const target = typeof input.path === "string" ? input.path : ".";
  const fullPath = resolveWithinCwd(cwd, target);
  // execFile with an argument list: no shell, so quotes, &, |, %VAR% in the query are just text.
  // "--" ends rg's options, so a query like "--pre=x" can't be read as a flag.
  const args = ["-n", "--hidden", "--glob", "!node_modules", "--glob", "!dist", "--", input.query, fullPath];
  try {
    const { stdout } = await execFileAsync("rg", args, { cwd, windowsHide: true, maxBuffer: 1024 * 1024 });
    return { content: stdout.trim() || "(no matches)" };
  } catch (error) {
    const e = error as { code?: number | string; stdout?: string; stderr?: string };
    if (e.code === 1) return { content: "(no matches)" }; // rg exits 1 when nothing matched
    if (e.code === "ENOENT") {
      return { isError: true, content: "ripgrep (rg) is not installed or not on PATH" };
    }
    return { isError: true, content: (e.stderr || e.stdout || String(error)).trim() };
  }
}

export const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
export const MAX_SHELL_OUTPUT_BYTES = 100 * 1024;

/** EMBER_SHELL_TIMEOUT_MS (milliseconds), or 60 seconds. */
export function shellTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.EMBER_SHELL_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SHELL_TIMEOUT_MS;
}

export type CommandResult = { output: string; exitCode: number | null; timedOut: boolean; truncated: boolean };

/**
 * Run a program with a time limit and an output cap. On timeout the whole process tree is
 * stopped. Output past the cap is dropped (the run continues) and the result says so.
 */
export function runCommand(
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; maxOutputBytes: number },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    // On macOS and Linux the child leads its own process group, so a timeout can stop its children too.
    const child = spawn(file, args, {
      cwd: opts.cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    const collect = (chunk: Buffer) => {
      if (size >= opts.maxOutputBytes) {
        truncated = true;
        return;
      }
      const room = opts.maxOutputBytes - size;
      if (chunk.length > room) truncated = true;
      const part = chunk.subarray(0, room);
      chunks.push(part);
      size += part.length;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      child.kill();
    }, opts.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ output: Buffer.concat(chunks).toString("utf8"), exitCode: code, timedOut, truncated });
    });
  });
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      execFileSync(system32Exe("taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // already gone
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * The program and arguments that run one shell command: PowerShell on Windows, /bin/sh on macOS
 * and Linux. `name` is the shell's name as the confirm question shows it.
 */
export function shellCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; name: string } {
  if (platform === "win32") {
    return { file: "powershell.exe", args: ["-NoLogo", "-NonInteractive", "-Command", command], name: "PowerShell" };
  }
  return { file: "/bin/sh", args: ["-c", command], name: "shell" };
}

async function runShell(input: Record<string, unknown>, cwd: string): Promise<ToolResult> {
  if (typeof input.command !== "string" || input.command.length === 0) {
    throw new Error("command is required");
  }
  const timeoutMs = shellTimeoutMs();
  const shell = shellCommand(input.command);
  const r = await runCommand(shell.file, shell.args, {
    cwd,
    timeoutMs,
    maxOutputBytes: MAX_SHELL_OUTPUT_BYTES,
  });
  return shellToolResult(r, timeoutMs);
}

export function shellToolResult(r: CommandResult, timeoutMs: number): ToolResult {
  const notes: string[] = [];
  if (r.truncated) notes.push(`[output cut at ${MAX_SHELL_OUTPUT_BYTES / 1024} KB]`);
  if (r.timedOut) notes.push(`[command stopped after ${Math.round(timeoutMs / 1000)} s time limit]`);
  else if (r.exitCode !== 0 && r.exitCode !== null) notes.push(`[exit code ${r.exitCode}]`);
  const content = [r.output.trim(), ...notes].filter(Boolean).join("\n");
  return { content: content || "(command produced no output)", ...(r.timedOut || (r.exitCode ?? 0) !== 0 ? { isError: true } : {}) };
}

export const toolDefinitions: ToolDefinition[] = [
  {
    name: "list_files",
    description: "List files and directories inside a path relative to the current workspace.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to inspect." },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file from the workspace.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write a UTF-8 text file inside the workspace. The user must approve each write first.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        content: { type: "string", description: "Full file content." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "search_text",
    description: "Search for text using ripgrep in the workspace.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text." },
        path: { type: "string", description: "Optional relative path to narrow the search." },
      },
      required: ["query"],
    },
  },
  {
    name: "run_shell",
    description:
      "Run a shell command (PowerShell on Windows, sh on macOS and Linux) in the current workspace and capture stdout and stderr. NOT sandboxed: the command runs with the user's full permissions, so the user is shown the exact command and must approve it first (a denied call returns \"denied by user\"). Stopped after 60 seconds by default (EMBER_SHELL_TIMEOUT_MS); output is cut at 100 KB.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute (PowerShell on Windows, sh on macOS and Linux)." },
      },
      required: ["command"],
    },
  },
];

export const toolHandlers: Record<string, ToolHandler> = {
  list_files: listFiles,
  read_file: readFile,
  write_file: writeFile,
  search_text: searchText,
  run_shell: runShell,
};

// ---------------------------------------------------------------------------------------------
// The confirmation gate
// ---------------------------------------------------------------------------------------------

/** Tools that change files or run programs. Every call needs a yes from the user. */
export const SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set(["write_file", "run_shell"]);

/** Tools that only read inside the workspace. These run without asking. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["list_files", "read_file", "search_text"]);

export function needsConfirmation(name: string): boolean {
  // Anything not listed as read-only is gated, so a tool added later asks until proven harmless.
  return !READ_ONLY_TOOLS.has(name);
}

/** Asks the user whether a tool call may run. Resolves true only for an explicit yes. */
export type ConfirmTool = (name: string, input: Record<string, unknown>) => Promise<boolean>;

export const DENIED_MESSAGE = "denied by user";

/**
 * Run one tool call through the gate. Read-only tools run right away; side-effecting ones run
 * only when `confirm` says yes. With no `confirm` at all they are denied.
 */
export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  cwd: string,
  confirm?: ConfirmTool,
): Promise<ToolResult> {
  const handler = toolHandlers[name];
  if (!handler) {
    return { isError: true, content: `Unknown tool: ${name}` };
  }
  if (needsConfirmation(name)) {
    let allowed = false;
    try {
      allowed = confirm ? (await confirm(name, input)) === true : false;
    } catch {
      allowed = false;
    }
    if (!allowed) return { isError: true, content: DENIED_MESSAGE };
  }
  // A tool result goes to the model (and so to its provider). Before it is sent, redactApiKeys
  // replaces every key Ember knows (the environment, plus the keys saved in the per-user keys file
  // and agent/.env, remembered at startup) and the value of any *_API_KEY= or *_API_KEY: line
  // (a read of a .env file, a search hit, a command's output) with [redacted].
  try {
    const result = await handler(input, cwd);
    return { ...result, content: redactApiKeys(result.content) };
  } catch (error) {
    return { isError: true, content: redactApiKeys(error instanceof Error ? error.message : String(error)) };
  }
}

const PREVIEW_LINES = 8;
const PREVIEW_CHARS = 600;

/**
 * What the user sees before approving a call: the exact command, or the target path plus the
 * start of the new content. Plain text; the caller strips control characters before drawing it.
 */
export function describeToolCall(name: string, input: Record<string, unknown>): { title: string; body: string } {
  if (name === "run_shell") {
    return { title: `Run this ${shellCommand("").name} command?`, body: String(input.command ?? "") };
  }
  if (name === "write_file") {
    const content = typeof input.content === "string" ? input.content : "";
    const lines = content.split(/\r?\n/);
    let preview = lines.slice(0, PREVIEW_LINES).join("\n");
    if (preview.length > PREVIEW_CHARS) preview = preview.slice(0, PREVIEW_CHARS);
    const more = preview.length < content.length ? `\n... (${content.length} characters in total)` : "";
    return { title: `Write the file ${String(input.path ?? "")}?`, body: `${preview}${more}` };
  }
  return { title: `Run the tool ${name}?`, body: JSON.stringify(input).slice(0, PREVIEW_CHARS) };
}
