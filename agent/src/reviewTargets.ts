// Where /review, /scan and /check-config read from: a path the user typed (relative to the
// workspace or absolute, quotes allowed), which code files a folder scan picks, and when a plain
// chat message is really a security question about a file.

import { existsSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { hasUtf16Bom, MAX_REVIEW_FILE_BYTES } from "./securityPrompts.js";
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

/**
 * A UNC or device path: \\host\share, //host/share, \\?\..., \\.\... Touching one (even a stat) can
 * make Windows connect to that host over SMB and send the user's NTLM hash, so they are refused.
 */
export function isUncOrDevicePath(p: string): boolean {
  return /^[\\/]{2}/.test(p.trim());
}

export const UNC_REFUSED = "UNC and device paths (\\\\host\\share, \\\\?\\, \\\\.\\) are not supported: local paths only.";

/** True when `target` is inside `root` by the strings alone (no file system access). */
export function lexicallyInside(root: string, target: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const rel = path.relative(norm(path.resolve(root)), norm(path.resolve(target)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a typed path against the workspace and say whether it lies outside it. A path that is
 * outside by its text is reported without touching the file system, so the y/N comes before any
 * access; a path inside by its text is then checked for links that lead outside. UNC and device
 * paths throw.
 */
export function resolveUserPath(cwd: string, typed: string): ResolvedPath {
  if (!typed) throw new Error("No path given.");
  const fullPath = path.resolve(cwd, typed);
  if (isUncOrDevicePath(typed) || isUncOrDevicePath(fullPath)) throw new Error(UNC_REFUSED);
  if (!lexicallyInside(cwd, fullPath)) return { fullPath, outside: true };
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

/** True when the first 8 KB hold a NUL byte and no UTF-16 byte-order mark: a binary file, not text. */
export async function looksBinary(fullPath: string): Promise<boolean> {
  const handle = await open(fullPath, "r");
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    return !hasUtf16Bom(head) && head.includes(0);
  } finally {
    await handle.close();
  }
}

export type ScanSelection = {
  /** Paths relative to the scanned folder, with forward slashes, in a stable order. */
  files: string[];
  /** overCap counts code files past the limit that were never opened. */
  skipped: { tooLarge: number; binary: number; overCap: number };
  /** True when the listing stopped early (too many entries, or cancelled). */
  stoppedEarly: boolean;
};

/** Folder entries a scan lists at most before it stops walking. */
export const MAX_SCAN_ENTRIES = 20_000;

/**
 * Pick the code files under `root` for /scan: recursive, sorted, links never followed, skipping
 * SKIP_DIRS and non-code extensions. The walk only lists names; files are opened (size and binary
 * check) one by one only until `maxFiles` are picked, and the code files left after that are
 * counted as overCap without being opened. `isCancelled` stops the walk.
 */
export async function selectScanFiles(
  root: string,
  opts: { maxFiles?: number; maxBytes?: number; maxEntries?: number; isCancelled?: () => boolean } = {},
): Promise<ScanSelection> {
  const maxFiles = opts.maxFiles ?? MAX_SCAN_FILES;
  const maxBytes = opts.maxBytes ?? MAX_REVIEW_FILE_BYTES;
  const maxEntries = opts.maxEntries ?? MAX_SCAN_ENTRIES;
  const cancelled = opts.isCancelled ?? (() => false);
  const candidates: string[] = [];
  let seen = 0;
  let stoppedEarly = false;
  const walk = async (dir: string, rel: string): Promise<void> => {
    if (stoppedEarly) return;
    if (cancelled()) {
      stoppedEarly = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable folder: nothing to scan there
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (++seen > maxEntries) {
        stoppedEarly = true;
        return;
      }
      if (e.isSymbolicLink()) continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) await walk(path.join(dir, e.name), relPath);
        if (stoppedEarly) return;
        continue;
      }
      if (e.isFile() && isCodeFile(e.name)) candidates.push(relPath);
    }
  };
  await walk(root, "");

  const files: string[] = [];
  const skipped = { tooLarge: 0, binary: 0, overCap: 0 };
  let i = 0;
  for (; i < candidates.length && files.length < maxFiles; i++) {
    if (cancelled()) {
      stoppedEarly = true;
      break;
    }
    const relPath = candidates[i]!;
    const full = path.join(root, ...relPath.split("/"));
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
    files.push(relPath);
  }
  skipped.overCap = candidates.length - i;
  return { files, skipped, stoppedEarly };
}

/** One line saying what a scan left out, or "" when nothing was skipped. */
export function describeSkipped(s: ScanSelection["skipped"], stoppedEarly = false): string {
  const parts: string[] = [];
  if (s.overCap) parts.push(`${s.overCap} over the ${MAX_SCAN_FILES}-file limit`);
  if (s.tooLarge) parts.push(`${s.tooLarge} too large`);
  if (s.binary) parts.push(`${s.binary} binary`);
  const total = s.overCap + s.tooLarge + s.binary;
  const line = total ? `Skipped ${total} file${total === 1 ? "" : "s"}: ${parts.join(", ")}.` : "";
  const early = stoppedEarly ? `The folder listing stopped after ${MAX_SCAN_ENTRIES} entries.` : "";
  return [line, early].filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------------------------
// Smart routing: "is C:\app.py safe?" becomes /review C:\app.py
// ---------------------------------------------------------------------------------------------

const SECURITY_WORDS =
  /\b(safe|unsafe|secure|insecure|security|vulnerable|vulnerabilit(?:y|ies)|exploit(?:s|able)?|injections?|cwe-?\d*)\b/i;

// The message has to be a question about the file: it starts like one, or ends with "?".
const QUESTION_START = /^(?:(?:can|could|would) you\s+|please\s+)?(?:is|are|does|do|can|could|check|review|scan)\b/i;

// Any other task in the message means it is not a plain "is this file secure?" question.
const OTHER_TASK =
  /\b(?:write|explain|commit|share|run|open|deploy|upload|install|delete|rename|move|edit|refactor|fix|add|create|use|remove|push|copy|send|change|ignore)\b/i;

export type Route = { kind: "review" | "scan"; typed: string; fullPath: string };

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

/** A folder too broad to scan from a chat message: a drive root, the home folder or above it. */
export function isTooBroadFolder(fullPath: string, home: string = os.homedir()): boolean {
  return path.resolve(fullPath) === path.parse(path.resolve(fullPath)).root || lexicallyInside(fullPath, home);
}

/**
 * A plain chat message that asks whether an existing code file (or a folder, written with a slash)
 * is secure is sent to /review (or /scan) instead of chat. It must read as a question (starts with
 * is/are/does/can/check/review/scan, or ends with "?"), use a security word, and ask for nothing
 * else (no write, explain, commit, share, run, use ...). UNC and device paths are never touched,
 * and a drive root or the home folder is never scanned this way. Anything else returns null.
 */
export function detectSecurityRoute(
  line: string,
  cwd: string,
  kindOf: (p: string) => PathKind = defaultKindOf,
  home: string = os.homedir(),
): Route | null {
  const text = line.trim();
  if (!text || (text.startsWith("/") && !/^\/[^\s]*[\\/]/.test(text))) return null; // a command
  // The words of the message without its paths, so a file named run.js is not read as "run".
  const words = text
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, " ")
    .split(/\s+/)
    .filter((w) => !looksLikePath(w.replace(/^[(<\[]+/, "").replace(/[?!,;:)>\].]+$/, "")))
    .join(" ");
  if (!SECURITY_WORDS.test(words) || OTHER_TASK.test(words)) return null;
  if (!QUESTION_START.test(text) && !text.endsWith("?")) return null;
  for (const token of pathCandidates(text)) {
    if (!looksLikePath(token) || isUncOrDevicePath(token)) continue;
    const typed = parsePathArg(token);
    const fullPath = path.resolve(cwd, typed);
    if (isUncOrDevicePath(typed) || isUncOrDevicePath(fullPath)) continue;
    const kind = kindOf(fullPath);
    if (kind === "file" && isCodeFile(fullPath)) return { kind: "review", typed, fullPath };
    if (kind === "dir" && !isTooBroadFolder(fullPath, home)) return { kind: "scan", typed, fullPath };
  }
  return null;
}
