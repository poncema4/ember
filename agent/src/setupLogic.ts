// Pure logic behind Ember's first-run setup (src/setup.tsx draws the screens).
// Everything here is testable without a terminal: .env merging, key masking, key checks,
// Ollama checks and the model download. Nothing is downloaded or saved unless the caller
// passes an explicit yes.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseDotenv } from "dotenv";

import { EMBER_SIZES, emberSize, isEmberSizeName, type EmberModel } from "./device.js";
import { REPO_DIR, defaultEnvPath, isInsideRepo, isKeyVar, keysInFile, keysPathLabel, system32Exe, userKeysPath } from "./envPath.js";
import type { ProviderName } from "./providers.js";
import { PROVIDER_CHOICES, choiceById, presetForBaseURL, providerChoice, type ChoiceId, type ProviderChoice } from "./presets.js";
import { isNewerRelease, type EmberRelease } from "./releases.js";
import { redactSecret, stripControl } from "./sanitize.js";

export { defaultEnvPath, keysPathLabel, userKeysPath };

export type FetchLike = typeof fetch;

// ---------------------------------------------------------------------------------------------
// Providers offered on the first screen
// ---------------------------------------------------------------------------------------------

// The table itself (local, the cloud presets, "type a URL") lives in presets.ts.
export { PROVIDER_CHOICES, choiceById, presetForBaseURL, providerChoice };
export type { ChoiceId, ProviderChoice };

/** The choice a finished setup used: its preset when it has one, else its client's own entry. */
export function choiceOf(r: { provider: ProviderName; preset?: ChoiceId }): ProviderChoice {
  return r.preset ? choiceById(r.preset) : providerChoice(r.provider);
}

export const DEFAULT_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  local: "http://127.0.0.1:11434",
} as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True when an OpenAI-compatible base URL is on this machine (LM Studio, vLLM...), where no key is needed. */
export function isLocalUrl(raw: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/**
 * Check a server address typed in setup. Returns an error to show, or null when it is fine.
 * Keys travel with every request, so plain http is only accepted for a server on this machine.
 */
export function baseUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `That isn't a valid address. Use one like ${DEFAULT_BASE_URLS.openai}`;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return "The address must start with https:// (or http:// for a server on this computer).";
  }
  if (u.protocol === "http:" && !LOCAL_HOSTS.has(u.hostname)) {
    return "Use https:// for a server that is not on this computer, so your key is not sent in plain text.";
  }
  return null;
}

/**
 * The saved key setup may offer to reuse. A saved key is only offered for the server it belongs
 * to: OPENAI_API_KEY for OpenAI, MOONSHOT_API_KEY for Kimi and so on. A key is never offered for
 * an address typed in setup, so it cannot be sent to a different server.
 */
export function reusableSavedKey(env: NodeJS.ProcessEnv, provider: Exclude<ProviderName, "local">, baseURL?: string): string {
  let keyVar = providerChoice(provider).keyVar ?? "";
  if (provider === "openai") {
    const preset = presetForBaseURL(baseURL ?? DEFAULT_BASE_URLS.openai);
    if (!preset?.keyVar) return "";
    keyVar = preset.keyVar;
  } else if (baseURL && trimBase(baseURL) !== trimBase(DEFAULT_BASE_URLS[provider])) {
    return "";
  }
  const v = env[keyVar]?.trim() ?? "";
  // A placeholder such as "your_openai_api_key_here" copied from .env.example is not a key.
  return /^your_.*_here$/i.test(v) ? "" : v;
}

// ---------------------------------------------------------------------------------------------
// Startup decision
// ---------------------------------------------------------------------------------------------

export type StartupDecision = "setup" | "run" | "fail" | "needs-terminal";

/**
 * Decide whether to show setup. Flags (--provider / --model) always skip it; --setup forces it.
 * Without flags, setup runs when EMBER_PROVIDER is not set (in the environment or agent/.env).
 * With no terminal to ask in, an unconfigured start fails ("fail") and an explicit --setup
 * fails with "needs-terminal" instead of prompting.
 */
export function decideStartup(opts: {
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  forceSetup?: boolean;
  hasProviderFlag?: boolean;
  hasModelFlag?: boolean;
}): StartupDecision {
  const configured = Boolean(opts.env.EMBER_PROVIDER?.trim()) || opts.hasProviderFlag || opts.hasModelFlag;
  const wantsSetup = opts.forceSetup || !configured;
  if (!wantsSetup) return "run";
  if (opts.isTTY) return "setup";
  return opts.forceSetup ? "needs-terminal" : "fail";
}

export const SETUP_NEEDS_TERMINAL_MESSAGE = [
  "--setup asks questions, so it needs an interactive terminal.",
  "Run `npm run dev -- --setup` in a terminal window,",
  "or set EMBER_PROVIDER (and its model and key) in agent/.env, or pass --provider and --model.",
].join("\n");

export const NOT_CONFIGURED_MESSAGE = [
  "Ember is not set up yet, and there is no terminal to ask in.",
  "Run `npm run dev` once in a terminal to pick a model,",
  "or set EMBER_PROVIDER (local, openai, anthropic or gemini) in agent/.env or the environment,",
  "or pass --provider (for example: --provider local --model qwen3.5:2b).",
].join("\n");

// ---------------------------------------------------------------------------------------------
// Answers and masking
// ---------------------------------------------------------------------------------------------

/** Only an explicit y / yes counts as yes. Empty input, n, or anything else is no. */
export function parseYesNo(input: string): boolean {
  const v = input.trim().toLowerCase();
  return v === "y" || v === "yes";
}

/** Never show a key in full: at most its last 4 characters, and none for short keys. */
export function maskKey(key: string): string {
  const k = key.trim();
  if (!k) return "(empty)";
  if (k.length < 12) return "•".repeat(Math.min(k.length, 8));
  return `${"•".repeat(8)}${k.slice(-4)}`;
}

// ---------------------------------------------------------------------------------------------
// .env reading and merging
// ---------------------------------------------------------------------------------------------

// KEY=value, and the KEY: value form dotenv also reads.
const LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/;

/** Parse a .env text exactly the way dotenv (which loads the file at startup) reads it. */
export function parseEnvText(text: string): Record<string, string> {
  return parseDotenv(text);
}

/**
 * Write a value so dotenv reads back exactly the same string. dotenv has no escape for quotes
 * or backslashes: single quotes keep everything literally, double quotes turn \n into a line
 * break, backticks keep everything literally. Pick the first quoting that fits the value.
 */
export function formatEnvValue(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("setting values cannot contain line breaks");
  if (/^[A-Za-z0-9_\-.:/@+,=~]*$/.test(value)) return value;
  const candidates = [`'${value}'`, `"${value}"`, `\`${value}\``];
  for (const c of candidates) {
    if (parseDotenv(`K=${c}`).K === value) return c;
  }
  throw new Error("this value cannot be saved in a .env file (it mixes ', \" and ` quotes); set it in the environment instead");
}

/**
 * Set KEY=value lines in a .env text. Existing active lines for a key are updated in place;
 * keys not present are appended at the end. Comments, blank lines, other keys and the file's
 * line endings are kept exactly as they were.
 */
export function mergeEnvText(text: string, updates: Record<string, string>): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.length > 0 ? text.split(/\r?\n/) : [];
  const trailingNewline = text.length === 0 || /\r?\n$/.test(text);
  if (trailingNewline && lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const pending = new Map(Object.entries(updates));
  const seen = new Set<string>();
  const result = lines.map((line) => {
    if (/^\s*#/.test(line)) return line;
    const m = LINE_RE.exec(line);
    const key = m?.[1];
    if (key === undefined || !pending.has(key)) return line;
    seen.add(key);
    const prefix = /^\s*export\s+/.test(line) ? "export " : "";
    return `${prefix}${key}=${formatEnvValue(pending.get(key) ?? "")}`;
  });
  for (const [key, value] of pending) {
    if (!seen.has(key)) result.push(`${key}=${formatEnvValue(value)}`);
  }
  return result.join(eol) + (result.length > 0 ? eol : "");
}

/** Drop the active KEY=value lines for the given keys from a .env text; everything else is kept. */
export function removeEnvKeys(text: string, names: readonly string[]): string {
  const drop = new Set(names);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const trailingNewline = /\r?\n$/.test(text);
  if (trailingNewline && lines[lines.length - 1] === "") lines.pop();
  const kept = lines.filter((line) => {
    if (/^\s*#/.test(line)) return true;
    const key = LINE_RE.exec(line)?.[1];
    return key === undefined || !drop.has(key);
  });
  return kept.join(eol) + (kept.length > 0 && trailingNewline ? eol : "");
}

export function readEnvFile(filePath: string): Record<string, string> {
  return existsSync(filePath) ? parseEnvText(readFileSync(filePath, "utf8")) : {};
}

export type AtomicWriteFs = {
  writeFileSync: typeof writeFileSync;
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
};

/**
 * Write a file in one step: the new text goes to a temporary file in the same folder, which then
 * replaces the old file. A crash or a full disk midway leaves the old file as it was.
 */
export function writeFileAtomic(
  filePath: string,
  text: string,
  fsImpl: AtomicWriteFs = { writeFileSync, renameSync, rmSync },
  /** Runs on the temporary file before it replaces the old one (restrictToCurrentUser). */
  beforeRename?: (tmpPath: string) => void,
): void {
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    fsImpl.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    beforeRename?.(tmp);
    fsImpl.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fsImpl.rmSync(tmp, { force: true });
    } catch {
      // nothing more to clean up
    }
    throw error;
  }
}

export type ExecFileSyncLike = (
  file: string,
  args: readonly string[],
  options: { stdio: "ignore" | ["ignore", "pipe", "ignore"]; windowsHide: true; encoding?: "utf8" },
) => unknown;

export type RestrictOptions = {
  platform?: NodeJS.Platform;
  /** Runs whoami and icacls on Windows; tests pass a fake. */
  execFileSyncImpl?: ExecFileSyncLike;
  chmodSyncImpl?: (file: string, mode: number) => void;
  /** The account to grant access to on Windows. Defaults to the signed-in user's SID. */
  username?: string;
  env?: NodeJS.ProcessEnv;
};

/**
 * The signed-in Windows account as icacls takes it: "*<SID>" from `whoami /user` (System32's own
 * whoami, by full path), else DOMAIN\user from the environment.
 */
export function currentWindowsAccount(exec: ExecFileSyncLike = execFileSync as unknown as ExecFileSyncLike, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const out = String(
      exec(system32Exe("whoami.exe", env), ["/user", "/fo", "csv", "/nh"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, encoding: "utf8" }) ?? "",
    );
    const sid = /"(S-1-[0-9-]+)"/.exec(out)?.[1];
    if (sid) return `*${sid}`;
  } catch {
    // fall through to the name
  }
  const user = env.USERNAME?.trim() || os.userInfo().username;
  const domain = env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${user}` : user;
}

/**
 * Limit a file to the current user, because it can hold API keys.
 * Windows: %SystemRoot%\System32\icacls.exe <file> /inheritance:r /grant:r *<SID>:F (inherited
 * access removed, full control for the signed-in user only), run with execFile and an argument
 * list, so no shell reads the path and no icacls.exe found through PATH runs. macOS and Linux:
 * chmod 600. Throws when that is not possible.
 */
export function restrictToCurrentUser(filePath: string, opts: RestrictOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform === "win32") {
    const exec = opts.execFileSyncImpl ?? (execFileSync as unknown as ExecFileSyncLike);
    const account = opts.username ?? currentWindowsAccount(exec, env);
    try {
      exec(system32Exe("icacls.exe", env), [filePath, "/inheritance:r", "/grant:r", `${account}:F`], { stdio: "ignore", windowsHide: true });
    } catch {
      throw new Error(`Could not limit ${filePath} to your user account (icacls failed), so nothing was saved.`);
    }
    return;
  }
  try {
    (opts.chmodSyncImpl ?? chmodSync)(filePath, 0o600);
  } catch {
    throw new Error(`Could not limit ${filePath} to your user account (chmod 600 failed), so nothing was saved.`);
  }
}

/** Limit a file to the user when possible; a drive that has no permissions (exFAT, some network shares) is fine. */
export function bestEffort(restrict: (file: string) => void): (file: string) => void {
  return (file) => {
    try {
      restrict(file);
    } catch {
      // the settings file holds no key, so it is still written
    }
  };
}

/**
 * Update (or create) a .env file with only the given keys changed. The new file goes through
 * `restrict` before it replaces the old one; when that throws, nothing is written. The keys file
 * requires the lock; the settings file (which never receives a key) passes bestEffort(...).
 */
export function writeEnvUpdates(
  filePath: string,
  updates: Record<string, string>,
  fsImpl?: AtomicWriteFs,
  restrict: (file: string) => void = restrictToCurrentUser,
): void {
  const before = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  writeFileAtomic(filePath, mergeEnvText(before, updates), fsImpl, restrict);
}

/**
 * Save API keys to the per-user keys file (outside the repository). The folder is created; the
 * file is limited to the current user and read back before it replaces the old one, and nothing
 * is written when either fails. A path inside the repository (by text, or once the folder exists,
 * by its real path through junctions, links and short names) is refused.
 */
export function writeUserKeys(
  keysPath: string,
  keys: Record<string, string>,
  restrict: (file: string) => void = restrictToCurrentUser,
  repoDir: string = REPO_DIR,
): void {
  for (const k of Object.keys(keys)) {
    if (!isKeyVar(k)) throw new Error(`${k} is not an API key variable`);
  }
  const refuse = () => new Error(`Refusing to save an API key inside the repository (${keysPath}). Nothing was saved.`);
  if (isInsideRepo(keysPath, repoDir)) throw refuse();
  mkdirSync(path.dirname(keysPath), { recursive: true, mode: 0o700 });
  if (isInsideRepo(keysPath, repoDir)) throw refuse(); // the real path, now that the folder exists
  writeEnvUpdates(keysPath, keys, undefined, (tmp) => {
    restrict(tmp);
    try {
      readFileSync(tmp, "utf8");
    } catch {
      throw new Error(`Could not read ${keysPath} back after limiting it to your user account, so nothing was saved.`);
    }
  });
}

/**
 * Take key lines out of an older agent/.env (or EMBER_ENV_FILE). Returns the names removed.
 * The file is parsed again afterwards, and a name that is still there is an error.
 */
export function removeKeysFromSettings(
  envPath: string,
  names: readonly string[],
  restrict: (file: string) => void = restrictToCurrentUser,
): string[] {
  if (!existsSync(envPath)) return [];
  const before = readFileSync(envPath, "utf8");
  const present = names.filter((n) => n in parseEnvText(before));
  if (present.length === 0) return [];
  writeFileAtomic(envPath, removeEnvKeys(before, present), undefined, restrict);
  const left = present.filter((n) => n in parseEnvText(readFileSync(envPath, "utf8")));
  if (left.length > 0) throw new Error(`Could not remove ${left.join(", ")} from ${envPath}; remove the line by hand.`);
  return present;
}

/** API keys still saved in the settings file inside the repository by an older version. */
export function legacyKeys(envPath: string): string[] {
  return Object.keys(keysInFile(envPath));
}

/** The one line shown when a key is still saved in agent/.env, offering to move it. */
export function legacyKeysNotice(envPath: string, keysPath: string): string | null {
  const names = legacyKeys(envPath);
  if (names.length === 0) return null;
  return `${names.join(", ")} ${names.length === 1 ? "is" : "are"} saved in ${envPath}, inside the Ember folder. Run \`npm run dev -- --move-keys\` to move ${names.length === 1 ? "it" : "them"} to ${keysPath} (outside the repository).`;
}

export type MovedKeys = {
  /** Copied to the keys file, then removed from the settings file. */
  moved: string[];
  /** Removed from the settings file only: the keys file already had a key under that name. */
  alreadySaved: string[];
};

/**
 * Move every key from the settings file in the repository to the per-user keys file. A key the
 * keys file already holds is not overwritten (it was the one in use); the old copy is removed and
 * reported in alreadySaved. The keys file is written first, so a failure leaves the old file as it was.
 */
export function moveLegacyKeys(
  envPath: string,
  keysPath: string,
  restrict: (file: string) => void = restrictToCurrentUser,
  repoDir: string = REPO_DIR,
): MovedKeys {
  const legacy = keysInFile(envPath);
  const names = Object.keys(legacy);
  if (names.length === 0) return { moved: [], alreadySaved: [] };
  const existing = keysInFile(keysPath);
  const toWrite: Record<string, string> = {};
  for (const n of names) if (!existing[n]) toWrite[n] = legacy[n] ?? "";
  if (Object.keys(toWrite).length > 0) writeUserKeys(keysPath, toWrite, restrict, repoDir);
  const saved = keysInFile(keysPath);
  const missing = Object.keys(toWrite).filter((n) => saved[n] !== toWrite[n]);
  if (missing.length > 0) throw new Error(`Could not save ${missing.join(", ")} in ${keysPath}; nothing was removed.`);
  removeKeysFromSettings(envPath, names, restrict);
  return { moved: Object.keys(toWrite), alreadySaved: names.filter((n) => !(n in toWrite)) };
}

/**
 * Where a key in use lives: "user" (the per-user keys file), "legacy" (agent/.env inside the
 * repository, from an older version) or "environment" (set outside Ember; nothing on disk).
 */
export function whereKeyLives(
  keyVar: string,
  value: string,
  files: { keysPath: string; envPath: string },
  read: (p: string) => Record<string, string> = keysInFile,
): "user" | "legacy" | "environment" {
  const v = value.trim();
  const at = (p: string) => {
    try {
      return (read(p)[keyVar] ?? "").trim() === v && v !== "";
    } catch {
      return false;
    }
  };
  if (at(files.keysPath)) return "user";
  if (at(files.envPath)) return "legacy";
  return "environment";
}

/**
 * Where an already-set key comes from: "file" when the settings file holds that same value,
 * "environment" when it was set outside Ember (nothing of it is on disk because of Ember).
 */
export function keySource(envPath: string, keyVar: string, value: string, read: (p: string) => Record<string, string> = readEnvFile): "file" | "environment" {
  let saved = "";
  try {
    saved = read(envPath)[keyVar]?.trim() ?? "";
  } catch {
    saved = "";
  }
  return saved && saved === value.trim() ? "file" : "environment";
}

// ---------------------------------------------------------------------------------------------
// The finished setup and what it saves
// ---------------------------------------------------------------------------------------------

export type SetupResult = {
  provider: ProviderName;
  model: string;
  apiKey?: string;
  baseURL?: string;
  /** The OpenAI-compatible preset picked (kimi, qwen, deepseek...); unset for local, Anthropic, Gemini. */
  preset?: ChoiceId;
  /** What the user agreed to save: the choice to agent/.env, the key to the per-user keys file. */
  saveChoice: boolean;
  saveKey: boolean;
};

/**
 * The variable a result's key goes in: the preset's own (MOONSHOT_API_KEY...), the one for the
 * preset a typed address belongs to, or OPENAI_API_KEY for any other OpenAI-compatible server.
 */
export function keyVarOf(r: Pick<SetupResult, "provider" | "preset" | "baseURL">): string | undefined {
  if (r.provider === "openai") return presetForBaseURL(r.baseURL)?.keyVar ?? choiceOf(r).keyVar;
  return choiceOf(r).keyVar;
}

/** The settings for this run (applied to process.env so loadConfig picks them up). */
export function sessionEnv(r: SetupResult): Record<string, string> {
  const c = choiceOf(r);
  const env: Record<string, string> = { EMBER_PROVIDER: r.provider, [c.modelVar]: r.model };
  const keyVar = keyVarOf(r);
  if (keyVar && r.apiKey) env[keyVar] = r.apiKey;
  const base = r.baseURL ?? (r.provider === "openai" ? c.baseURL : undefined);
  if (r.provider === "openai" && base) env.OPENAI_BASE_URL = base;
  if (r.provider === "local" && r.baseURL) env.OLLAMA_BASE_URL = r.baseURL;
  return env;
}

/** Only the lines the user agreed to save. The key is written only when saveKey is true. */
export function envUpdatesToSave(r: SetupResult): Record<string, string> {
  const all = sessionEnv(r);
  const keyVar = keyVarOf(r);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(all)) {
    const isKey = k === keyVar;
    if (isKey ? r.saveKey : r.saveChoice) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Hosted API key check: one cheap "list models" request
// ---------------------------------------------------------------------------------------------

export type CheckResult = { ok: true } | { ok: false; message: string };

function trimBase(u: string): string {
  return u.replace(/\/+$/, "");
}

export function keyCheckRequest(
  provider: Exclude<ProviderName, "local">,
  apiKey: string,
  baseURL?: string,
): { url: string; headers: Record<string, string> } {
  if (provider === "openai") {
    const base = trimBase(baseURL || DEFAULT_BASE_URLS.openai);
    // OpenRouter answers /models without any key, so its own key endpoint is asked instead.
    const preset = presetForBaseURL(base);
    const url = preset?.keyCheckUrl && trimBase(preset.baseURL ?? "") === base ? preset.keyCheckUrl : `${base}/models`;
    return { url, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} };
  }
  if (provider === "anthropic") {
    const base = trimBase(baseURL || DEFAULT_BASE_URLS.anthropic);
    return {
      url: `${base}/v1/models?limit=1`,
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    };
  }
  const base = trimBase(baseURL || DEFAULT_BASE_URLS.gemini);
  return { url: `${base}/v1beta/models?pageSize=1`, headers: { "x-goog-api-key": apiKey } };
}

/** The server a key check talks to, for "Key accepted by api.openai.com". */
export function keyCheckHost(provider: Exclude<ProviderName, "local">, baseURL?: string): string {
  try {
    return new URL(keyCheckRequest(provider, "", baseURL).url).host;
  } catch {
    return "the server";
  }
}

const MAX_REASON_BYTES = 8 * 1024;
const MAX_REASON_CHARS = 240;

/**
 * The provider's own words for a refused request: error.message from the JSON body that OpenAI,
 * Anthropic, Gemini, OpenRouter and the other compatible servers send, or a short plain-text body.
 * Only the first 8 KB is read. Control characters are removed, the key is replaced with
 * [redacted], and the text is cut to one short line. Empty when there is nothing useful.
 */
export async function providerReason(res: Response, apiKey: string): Promise<string> {
  let text = "";
  try {
    const reader = res.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        text += decoder.decode(value, { stream: true });
        if (bytes >= MAX_REASON_BYTES) break;
      }
      await reader.cancel().catch(() => {});
    }
  } catch {
    return "";
  }
  let reason = "";
  try {
    const body = JSON.parse(text) as unknown;
    const pick = (v: unknown): string => {
      if (typeof v === "string") return v;
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        return pick(o.message) || pick(o.error) || pick(o.detail) || "";
      }
      return "";
    };
    reason = pick(Array.isArray(body) ? body[0] : body);
  } catch {
    // Not JSON: a short plain-text body is shown, an HTML page is not.
    reason = /^\s*</.test(text) ? "" : text;
  }
  reason = redactSecret(stripControl(reason), apiKey).replace(/\s+/g, " ").trim();
  if (reason.length > MAX_REASON_CHARS) reason = `${reason.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…`;
  return reason;
}

export async function validateApiKey(
  provider: Exclude<ProviderName, "local">,
  apiKey: string,
  opts: { baseURL?: string; fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<CheckResult> {
  const key = apiKey.trim();
  // A pasted key with a line break or space in it is not a key, and fetch would put the whole
  // thing in its error message ("... is an invalid header value").
  if (/[\s\x00-\x1f\x7f]/.test(key)) {
    return { ok: false, message: "That doesn't look like an API key (it has spaces or line breaks in it). Paste it again." };
  }
  if (provider === "openai" && opts.baseURL) {
    const problem = baseUrlProblem(opts.baseURL);
    if (problem) return { ok: false, message: problem };
  }
  const { url, headers } = keyCheckRequest(provider, key, opts.baseURL);
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
  } catch (error) {
    // Never show fetch's own text: it can quote the request headers, key included. Only a
    // network error code (ECONNREFUSED, ENOTFOUND...) or a timeout is passed on.
    const e = error as { name?: string; cause?: { code?: unknown } };
    const code = typeof e.cause?.code === "string" && /^[A-Z_]+$/.test(e.cause.code) ? e.cause.code : "";
    const why = e.name === "TimeoutError" ? "timed out" : code;
    const message = `Could not reach ${new URL(url).host}${why ? ` (${why})` : ""}. Check your internet connection and the server address.`;
    return { ok: false, message: redactSecret(message, key) };
  }
  if (res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: true };
  }
  // The provider's own reason, word for word (minus the key), after Ember's plain summary.
  const reason = await providerReason(res, key);
  const host = new URL(url).host;
  const said = reason ? ` ${host} said: "${reason}"` : "";
  if (res.status === 401 || res.status === 403 || (provider === "gemini" && res.status === 400)) {
    return { ok: false, message: `That key was not accepted (HTTP ${res.status}).${said} Paste it again, or press Esc to go back.` };
  }
  if (res.status === 429) {
    return { ok: false, message: `The key works but the account is out of quota or rate limited (HTTP 429).${said}` };
  }
  return { ok: false, message: `${host} answered HTTP ${res.status}.${said} Try again in a moment.` };
}

// ---------------------------------------------------------------------------------------------
// Ollama: reachable? which models? download with progress
// ---------------------------------------------------------------------------------------------

export const OLLAMA_DOWNLOAD_URL = "https://ollama.com/download";

export type OllamaStatus = { ok: true; version: string } | { ok: false; message: string };

export async function checkOllama(
  baseURL: string,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<OllamaStatus> {
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`${trimBase(baseURL)}/api/version`, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? 3_000),
    });
    if (!res.ok) return { ok: false, message: `Ollama answered HTTP ${res.status}` };
    const body = (await res.json()) as { version?: unknown };
    return { ok: true, version: typeof body.version === "string" ? body.version : "unknown" };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export type InstalledModel = { name: string; size?: number };

export async function listOllamaModels(
  baseURL: string,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<InstalledModel[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(`${trimBase(baseURL)}/api/tags`, { signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000) });
  if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status} when listing models`);
  const body = (await res.json()) as { models?: Array<{ name?: unknown; model?: unknown; size?: unknown }> };
  const out: InstalledModel[] = [];
  for (const m of body.models ?? []) {
    const name = typeof m.name === "string" ? m.name : typeof m.model === "string" ? m.model : "";
    if (!name) continue;
    out.push(typeof m.size === "number" ? { name, size: m.size } : { name });
  }
  return out;
}

/** "ember" and "ember:latest" are the same model in Ollama. */
export function normalizeModelName(name: string): string {
  const n = name.trim().toLowerCase();
  return n.includes(":") ? n : `${n}:latest`;
}

export function isModelInstalled(model: string, installed: readonly InstalledModel[]): boolean {
  const want = normalizeModelName(model);
  return installed.some((m) => normalizeModelName(m.name) === want);
}

/** Approximate download sizes for models Ember suggests. Others show "size unknown". */
export const KNOWN_MODEL_SIZES: Record<string, string> = {
  "qwen3.5:2b": "about 2.7 GB",
  "qwen3:1.7b": "about 1.4 GB",
  "qwen3:4b": "about 2.5 GB",
  "qwen3:8b": "about 5.2 GB",
  "qwen2.5-coder:7b": "about 4.7 GB",
  "llama3.2:3b": "about 2.0 GB",
  "nomic-embed-text:latest": "about 274 MB",
  "ember-mini:latest": "about 834 MB",
  "ember:latest": "about 2.1 GB",
  "ember-pro:latest": "about 2.8 GB",
  "ember-max:latest": "about 5.8 GB",
};

export function knownModelSize(model: string): string {
  return KNOWN_MODEL_SIZES[normalizeModelName(model)] ?? KNOWN_MODEL_SIZES[model.trim().toLowerCase()] ?? "size unknown";
}

export const RECOMMENDED_LOCAL_MODEL = "qwen3.5:2b";

export type LocalModelOption = {
  name: string;
  installed: boolean;
  note: string;
  /** Set for an Ember size that is not installed but published on GitHub Releases. */
  release?: EmberRelease;
  /**
   * Set for an installed Ember size whose recorded release (installed.json) is older than the
   * newest published one. Without a record nothing is compared and this stays unset.
   */
  update?: EmberRelease;
  /** The entry setup starts on: the size recommended for this computer. */
  recommended?: boolean;
};

/** The plain Qwen3.5 models Ember sizes are built from, smallest first (listed after the Ember sizes). */
export const QWEN_BASES = ["qwen3.5:0.8b", "qwen3.5:2b", "qwen3.5:4b", "qwen3.5:9b"] as const;

/** Installed release tag by Ember size, from releases.ts readInstalledRecord. */
export type InstalledTags = ReadonlyMap<EmberModel, string>;

/** Published Ember sizes, by model (from releases.ts findPublishedEmber). */
export type PublishedSizes = ReadonlyMap<EmberModel, EmberRelease>;

// Embedding models (used for search, e.g. nomic-embed-text) cannot chat, so they are never offered.
// Seen live: the real Ollama listed nomic-embed-text next to qwen3.5:2b.
export function isEmbeddingModel(name: string): boolean {
  return /embed|(^|[/:])bge[-:]|minilm|arctic-embed/i.test(name);
}

/**
 * The Ember size a model name means when it can come from a release: "ember-pro" or
 * "ember-pro:latest". Other tags ("ember:q4") and other names give null.
 */
export function emberModelOf(name: string): EmberModel | null {
  const n = normalizeModelName(name);
  const base = n.endsWith(":latest") ? n.slice(0, -":latest".length) : "";
  return EMBER_SIZES.find((s) => s.model === base)?.model ?? null;
}

export type EmberPlan = {
  /** The size marked "recommended for this computer", or null when none is installed or published. */
  pick: EmberModel | null;
  /** Sizes that are neither installed nor found on GitHub: listed as "no release found", never offered. */
  unavailable: EmberModel[];
  /** Why the pick differs from the device's size, e.g. "ember (2B) fits this computer but no release of it was found on GitHub". */
  note?: string;
};

/**
 * Adjust the device recommendation (recommendSize, which stays pure) to what can actually be
 * used: the recommended size when it is installed or published, else the largest installed or
 * published size that is not bigger, else none.
 */
export function planEmberSizes(recommended: EmberModel, installed: readonly InstalledModel[], published: PublishedSizes): EmberPlan {
  const usable = (m: EmberModel) => isModelInstalled(m, installed) || published.has(m);
  const unavailable = EMBER_SIZES.filter((s) => !usable(s.model)).map((s) => s.model);
  if (usable(recommended)) return { pick: recommended, unavailable };
  const limit = EMBER_SIZES.findIndex((s) => s.model === recommended);
  const pick = [...EMBER_SIZES.slice(0, limit)].reverse().find((s) => usable(s.model))?.model ?? null;
  const fits = `${recommended} (${emberSize(recommended).params}) fits this computer but no release of it was found on GitHub`;
  return { pick, unavailable, note: pick ? `${fits}, so ${pick} is recommended.` : `${fits}.` };
}

/** Lines shown above the list: why the pick changed, which sizes have no release, or why GitHub wasn't asked. */
export function emberListNotes(plan: EmberPlan, problem?: string): string[] {
  const out: string[] = [];
  if (plan.note) out.push(plan.note);
  if (problem) {
    out.push(`${problem} Only Ember sizes already on this computer are listed.`);
  } else if (plan.unavailable.length > 0) {
    out.push(`No release found on GitHub for: ${plan.unavailable.map((m) => `${m} (${emberSize(m).params})`).join(", ")}.`);
  }
  return out;
}

/**
 * The local models setup offers.
 * Without a device recommendation: `ember` first when installed, then the default, then other
 * installed chat models.
 * With one (`recommended`, from recommendSize): the Ember size from planEmberSizes first, marked
 * "recommended for this computer", then the other Ember sizes that are installed or published,
 * the base model and the other installed chat models. Ember sizes come from GitHub Releases, never
 * from the Ollama registry, so a size that is neither installed nor published is not offered.
 * An installed Ember size whose recorded release (`installedTags`) is older than the published
 * one is marked "installed, update available (download about N GB from GitHub)?".
 */
export function localModelOptions(
  installed: readonly InstalledModel[],
  recommended?: EmberModel,
  published: PublishedSizes = new Map(),
  installedTags: InstalledTags = new Map(),
): LocalModelOption[] {
  const options: LocalModelOption[] = [];
  const add = (name: string, note: string) => {
    if (isEmbeddingModel(name)) return;
    if (options.some((o) => normalizeModelName(o.name) === normalizeModelName(name))) return;
    const isIn = isModelInstalled(name, installed);
    const ember = emberModelOf(name);
    const newest = ember ? published.get(ember) : undefined;
    const have = ember ? installedTags.get(ember) : undefined;
    const update = isIn && ember && newest && have && isNewerRelease(ember, newest.tag, have) ? newest : undefined;
    const installedNote = update ? `installed, update available (download ${releaseSize(name, update)} from GitHub)?` : "installed";
    const option: LocalModelOption = {
      name,
      installed: isIn,
      note: isIn ? (update ? [note, installedNote] : [installedNote, note]).filter(Boolean).join(", ") : note,
    };
    if (newest && !isIn) option.release = newest;
    if (update) option.update = update;
    options.push(option);
  };
  // One fixed order, so the list reads the same on every computer: the Ember sizes smallest first
  // (Mini, Ember, Pro, Max), then the plain Qwen3.5 base models, then any other installed model.
  // The recommended entry is marked (and setup starts on it) instead of being moved to the top.
  const addBases = (recommendBase: boolean) => {
    // The default base (qwen3.5:2b) is always offered; the other sizes only when already installed.
    for (const b of QWEN_BASES) {
      if (b === RECOMMENDED_LOCAL_MODEL) {
        add(b, recommendBase ? "recommended, base model" : "base model");
        if (recommendBase) options[options.length - 1]!.recommended = true;
      } else if (isModelInstalled(b, installed)) {
        add(b, "base model");
      }
    }
  };
  const rest = () => {
    for (const m of installed) add(m.name, m.size ? formatBytes(m.size) : "");
    return options;
  };
  if (recommended) {
    const plan = planEmberSizes(recommended, installed, published);
    for (const s of EMBER_SIZES) {
      if (plan.unavailable.includes(s.model)) continue;
      const pick = s.model === plan.pick;
      add(s.model, pick ? `recommended for this computer, ${s.params}` : `Ember ${s.params}`);
      if (pick) options[options.length - 1]!.recommended = true;
    }
    addBases(!plan.pick);
    return rest();
  }
  for (const s of EMBER_SIZES) {
    if (!isModelInstalled(s.model, installed)) continue;
    add(s.model, s.model === "ember" ? "recommended, Ember's own model" : `Ember ${s.params}`);
    if (s.model === "ember") options[options.length - 1]!.recommended = true;
  }
  addBases(!options.some((o) => o.recommended));
  return rest();
}

/** Download size of a published Ember size: the real size of its release files, else the estimate. */
export function releaseSize(model: string, release?: EmberRelease): string {
  return release && release.bytes > 0 ? `about ${formatBytes(release.bytes)}` : knownModelSize(model);
}

/**
 * The note shown next to a model in the list: "not installed: download about 2.7 GB?" for an
 * Ollama model, "not installed: download about 834 MB from GitHub?" for a published Ember size.
 */
export function localOptionNote(o: LocalModelOption): string {
  if (o.installed) return o.note;
  const download = o.release ? `download ${releaseSize(o.name, o.release)} from GitHub` : `download ${knownModelSize(o.name)}`;
  return [o.note, `not installed: ${download}?`].filter(Boolean).join(", ");
}

export const EMBER_NOT_PUBLISHED_MESSAGE =
  "This Ember size could not be downloaded: no release was found on GitHub (or GitHub could not be reached). Try again later, or pick another size.";

/** What to say when a download fails. A failed Ember size gets a clear "no release found" message. */
export function pullFailureMessage(model: string, error: unknown): string {
  if (isEmberSizeName(model)) return EMBER_NOT_PUBLISHED_MESSAGE;
  return `Download failed: ${error instanceof Error ? error.message : String(error)}`;
}

/** What to say when downloading an Ember size from GitHub fails (network, checksum, ollama create). */
export function releaseFailureMessage(model: string, error: unknown): string {
  return `Download of ${model} from GitHub failed: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * A size in decimal units (1 GB = 1,000,000,000 bytes), as GitHub and Ollama show it: whole
 * numbers up to MB ("834 MB"), one decimal from GB ("2.8 GB").
 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i += 1;
  }
  // 999.6 MB would round to "1000 MB": show it in the next unit instead.
  if (i < 3 && Math.round(v) >= 1000) {
    v /= 1000;
    i += 1;
  }
  return `${v.toFixed(i >= 3 ? 1 : 0)} ${units[i]}`;
}

export type PullProgress = { status: string; completed?: number; total?: number; error?: string };

/** One line of Ollama's NDJSON pull stream. Blank or broken lines give null. */
export function parsePullLine(line: string): PullProgress | null {
  const t = line.trim();
  if (!t) return null;
  let obj: { status?: unknown; completed?: unknown; total?: unknown; error?: unknown };
  try {
    obj = JSON.parse(t);
  } catch {
    return null;
  }
  const out: PullProgress = { status: typeof obj.status === "string" ? obj.status : "" };
  if (typeof obj.completed === "number") out.completed = obj.completed;
  if (typeof obj.total === "number") out.total = obj.total;
  if (typeof obj.error === "string") out.error = obj.error;
  return out;
}

/** Percent 0..100 when completed/total are known, else null. */
export function pullPercent(p: PullProgress): number | null {
  if (!p.total || p.total <= 0 || p.completed === undefined) return null;
  return Math.max(0, Math.min(100, Math.floor((p.completed / p.total) * 100)));
}

export function progressBar(percent: number, width = 24): string {
  const filled = Math.round((Math.max(0, Math.min(100, percent)) / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

export const MAX_PULL_LINE_CHARS = 1024 * 1024;

/** Download a model with POST /api/pull, reporting each progress line. Throws on error or cancel. */
export async function pullOllamaModel(
  baseURL: string,
  model: string,
  onProgress: (p: PullProgress) => void,
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<void> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(`${trimBase(baseURL)}/api/pull`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: true }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    const parsed = parsePullLine(text);
    throw new Error(parsed?.error ?? `Ollama answered HTTP ${res.status} to the download request`);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let sawSuccess = false;
  const handle = (line: string) => {
    const p = parsePullLine(line);
    if (!p) return;
    if (p.error) throw new Error(p.error);
    if (p.status === "success") sawSuccess = true;
    onProgress(p);
  };
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      handle(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
    // Progress lines are tiny; a server that never sends a line break must not fill memory.
    if (buffer.length > MAX_PULL_LINE_CHARS) {
      await res.body.cancel().catch(() => {});
      throw new Error("Ollama sent a progress line longer than 1 MB; stopping the download");
    }
  }
  handle(buffer + decoder.decode());
  if (!sawSuccess) throw new Error("the download stopped before it finished");
}

/**
 * The download gate: pull only after an explicit yes. Any other answer returns "declined"
 * without calling pull.
 */
export async function downloadIfConfirmed(answer: string, pull: () => Promise<void>): Promise<"pulled" | "declined"> {
  if (!parseYesNo(answer)) return "declined";
  await pull();
  return "pulled";
}

export type SaveOptions = {
  env?: NodeJS.ProcessEnv;
  /** The settings file (agent/.env or EMBER_ENV_FILE). Never receives an API key. */
  envPath?: string;
  /** The per-user keys file outside the repository. Defaults to userKeysPath(env). */
  keysPath?: string;
  /** Limits a written file to the current user; tests pass a fake. */
  restrict?: (file: string) => void;
  /** The repository folder a key must never be saved in; tests pass their own. */
  repoDir?: string;
};

export type SavedSetup = {
  /** Settings written to envPath (provider, model, server). */
  settings: string[];
  /** API key variables written to keysPath. */
  keys: string[];
  envPath: string;
  keysPath: string;
};

/**
 * Use the finished setup: put its settings in `env` for this run, and save only what the user
 * agreed to: settings to the settings file, the API key to the per-user keys file outside the
 * repository (never to agent/.env). A key saved there by an older version is removed from
 * agent/.env when a new one is saved, so only one copy remains.
 */
export function saveSetupResult(r: SetupResult, opts: SaveOptions = {}): SavedSetup {
  const env = opts.env ?? process.env;
  for (const [k, v] of Object.entries(sessionEnv(r))) env[k] = v;
  const envPath = opts.envPath ?? defaultEnvPath(env);
  const restrict = opts.restrict ?? restrictToCurrentUser;
  // The settings file never holds a key: lock it when the drive allows, but a drive without
  // permissions (exFAT, some network shares) must not stop "remember this choice".
  const settingsRestrict = bestEffort(restrict);
  const updates = envUpdatesToSave(r);
  const keyUpdates: Record<string, string> = {};
  const settingUpdates: Record<string, string> = {};
  for (const [k, v] of Object.entries(updates)) (isKeyVar(k) ? keyUpdates : settingUpdates)[k] = v;
  const keys = Object.keys(keyUpdates);
  const settings = Object.keys(settingUpdates);
  // Only worked out when a key is saved, so an injected environment needs no home folder otherwise.
  const keysPath = keys.length > 0 ? (opts.keysPath ?? userKeysPath(env)) : (opts.keysPath ?? "");
  if (keys.length > 0) {
    writeUserKeys(keysPath, keyUpdates, restrict, opts.repoDir ?? REPO_DIR);
    removeKeysFromSettings(envPath, keys, settingsRestrict);
  }
  if (settings.length > 0) writeEnvUpdates(envPath, settingUpdates, undefined, settingsRestrict);
  return { settings, keys, envPath, keysPath };
}

/** saveSetupResult, returning every variable saved (empty when nothing was saved). */
export function applySetupResult(r: SetupResult, opts: SaveOptions = {}): string[] {
  const s = saveSetupResult(r, opts);
  return [...s.settings, ...s.keys];
}
