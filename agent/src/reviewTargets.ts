// Where /review, /scan and /check-config read from: a path the user typed (relative to the
// workspace or absolute, quotes allowed), which code files a folder scan picks, and when a plain
// chat message is really a security question about a file.

import { existsSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MAX_REVIEW_FILE_BYTES } from "./securityPrompts.js";
import { resolveWithinCwd } from "./tools.js";

/**
 * The path in a command argument. One pair of matching quotes around it is removed, so a path with
 * spaces can be quoted; without quotes the whole argument is the path (spaces included). A leading
 * ~ means the home folder.
 */
export function parsePathArg(arg: string): string {
  let p = arg.trim();
  const q = p[0];
  if ((q === '"' || q === "'") && p.length >= 2 && p.endsWith(q)) p = p.slice(1, -1).trim();
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export type ResolvedPath = { fullPath: string; outside: boolean };

/** Resolve a typed path against the workspace and say whether it lies outside it (links included). */
export function resolveUserPath(cwd: string, typed: string): ResolvedPath {
  if (!typed) throw new Error("No path given.");
  const fullPath = path.resolve(cwd, typed);
  let outside = false;
  try {
    resolveWithinCwd(cwd, typed);
  } catch {
    outside = true;
  }
  return { fullPath, outside };
}

/** File extensions /scan treats as code (lower case, with the dot). */
export const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".py", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".java", ".kt", ".kts", ".scala",
  ".go", ".rs", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".cs", ".php", ".rb", ".swift", ".m", ".mm",
  ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".pl", ".pm", ".lua", ".r", ".dart", ".sql",
  ".vue", ".svelte", ".html", ".htm", ".groovy", ".ex", ".exs", ".erl", ".clj", ".fs", ".vb", ".sol",
]);

/** Folders a scan never enters: dependencies, version control, virtual environments, build output. */
export const SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules", ".git", ".hg", ".svn", "venv", ".venv", "env", ".env", "virtualenv", "__pycache__",
  "dist", "build", "out", "target", ".next", ".nuxt", ".tox", ".mypy_cache", ".pytest_cache", "vendor",
  "bower_components", "site-packages", ".gradle", ".idea", ".vscode",
]);

export const MAX_SCAN_FILES = 25;

export function isCodeFile(name: string): boolean {
  return CODE_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/** True when the first 8 KB hold a NUL byte: a binary file, not text. */
export async function looksBinary(fullPath: string): Promise<boolean> {
  const handle = await open(fullPath, "r");
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

export type ScanSelection = {
  /** Paths relative to the scanned folder, with forward slashes, in a stable order. */
  files: string[];
  skipped: { tooLarge: number; binary: number; overCap: number };
};

/**
 * Pick the code files under `root` for /scan: recursive, sorted, links never followed, skipping
 * SKIP_DIRS, non-code extensions, binary files and files over the /review size limit, and keeping
 * at most `maxFiles` (the rest are counted as overCap).
 */
export async function selectScanFiles(
  root: string,
  opts: { maxFiles?: number; maxBytes?: number } = {},
): Promise<ScanSelection> {
  const maxFiles = opts.maxFiles ?? MAX_SCAN_FILES;
  const maxBytes = opts.maxBytes ?? MAX_REVIEW_FILE_BYTES;
  const files: string[] = [];
  const skipped = { tooLarge: 0, binary: 0, overCap: 0 };
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable folder: nothing to scan there
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) await walk(full, relPath);
        continue;
      }
      if (!e.isFile() || !isCodeFile(e.name)) continue;
      let size: number;
      try {
        size = (await stat(full)).size;
      } catch {
        continue;
      }
      if (size > maxBytes) {
        skipped.tooLarge++;
        continue;
      }
      if (await looksBinary(full).catch(() => true)) {
        skipped.binary++;
        continue;
      }
      if (files.length >= maxFiles) skipped.overCap++;
      else files.push(relPath);
    }
  };
  await walk(root, "");
  return { files, skipped };
}

/** One line saying what a scan left out, or "" when nothing was skipped. */
export function describeSkipped(s: ScanSelection["skipped"]): string {
  const parts: string[] = [];
  if (s.overCap) parts.push(`${s.overCap} over the ${MAX_SCAN_FILES}-file limit`);
  if (s.tooLarge) parts.push(`${s.tooLarge} too large`);
  if (s.binary) parts.push(`${s.binary} binary`);
  const total = s.overCap + s.tooLarge + s.binary;
  return total ? `Skipped ${total} file${total === 1 ? "" : "s"}: ${parts.join(", ")}.` : "";
}

// ---------------------------------------------------------------------------------------------
// Smart routing: "is C:\app.py safe?" becomes /review C:\app.py
// ---------------------------------------------------------------------------------------------

const SECURITY_WORDS =
  /\b(safe|unsafe|secure|insecure|security|vulnerable|vulnerabilit(?:y|ies)|exploit(?:s|able)?|injections?|cwe-?\d*)\b/i;

// "Is it safe to delete x.py?" asks about a file operation, not about the code.
const NOT_A_REVIEW = /\bsafe to (?:delete|remove|rename|move|commit|push|ignore|edit|change)\b/i;

export type Route ={ kind: "review" | "scan"; typed: string; fullPath: string };

type PathKind = "file" | "dir" | null;

function defaultKindOf(fullPath: string): PathKind {
  try {
    if (!existsSync(fullPath)) return null;
    const s = statSync(fullPath);
    return s.isFile() ? "file" : s.isDirectory() ? "dir" : null;
  } catch {
    return null;
  }
}

/** Words in a message that could be paths: quoted strings first, then whitespace-separated tokens. */
export function pathCandidates(line: string): string[] {
  const out: string[] = [];
  const rest = line.replace(/"([^"]+)"|'([^']+)'|`([^`]+)`/g, (_m, a, b, c) => {
    out.push(String(a ?? b ?? c).trim());
    return " ";
  });
  for (const raw of rest.split(/\s+/)) {
    const t = raw.replace(/^[(<\[]+/, "").replace(/[?!,;:)>\].]+$/, "");
    if (t) out.push(t);
  }
  return out;
}

function looksLikePath(token: string): boolean {
  if (/^[a-z]+:\/\//i.test(token)) return false; // a URL, not a file
  return /[\\/]/.test(token) || isCodeFile(token);
}

/**
 * A plain chat message that names an existing code file (or a folder, written with a slash) AND asks
 * about security is sent to /review (or /scan) instead of chat. Anything else returns null, so normal
 * chat is unchanged. Conservative on purpose: the security word and a real path are both required.
 */
export function detectSecurityRoute(line: string, cwd: string, kindOf: (p: string) => PathKind = defaultKindOf): Route | null {
  const text = line.trim();
  if (!text || (text.startsWith("/") && !/^\/[^\s]*[\\/]/.test(text))) return null; // a command
  if (!SECURITY_WORDS.test(text) || NOT_A_REVIEW.test(text)) return null;
  for (const token of pathCandidates(text)) {
    if (!looksLikePath(token)) continue;
    const typed = parsePathArg(token);
    const fullPath = path.resolve(cwd, typed);
    const kind = kindOf(fullPath);
    if (kind === "file" && isCodeFile(fullPath)) return { kind: "review", typed, fullPath };
    if (kind === "dir" && path.resolve(fullPath) !== path.parse(fullPath).root) return { kind: "scan", typed, fullPath };
  }
  return null;
}
