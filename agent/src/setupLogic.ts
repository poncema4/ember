// Pure logic behind Ember's first-run setup (src/setup.tsx draws the screens).
// Everything here is testable without a terminal: .env merging, key masking, key checks,
// Ollama checks and the model download. Nothing is downloaded or saved unless the caller
// passes an explicit yes.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ProviderName } from "./providers.js";

export type FetchLike = typeof fetch;

// ---------------------------------------------------------------------------------------------
// Providers offered on the first screen
// ---------------------------------------------------------------------------------------------

export type ProviderChoice = {
  id: ProviderName;
  label: string;
  hint: string;
  defaultModel: string;
  keyVar?: string;
  modelVar: string;
  keyHelpUrl?: string;
};

export const PROVIDER_CHOICES: readonly ProviderChoice[] = [
  {
    id: "local",
    label: "Local model with Ollama",
    hint: "free, private, runs on this computer (Qwen and others)",
    defaultModel: "qwen3.5:2b",
    modelVar: "EMBER_MODEL",
  },
  {
    id: "openai",
    label: "OpenAI / ChatGPT",
    hint: "needs an OpenAI API key; also works with OpenAI-compatible servers",
    defaultModel: "gpt-5-mini",
    keyVar: "OPENAI_API_KEY",
    modelVar: "OPENAI_MODEL",
    keyHelpUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "anthropic",
    label: "Anthropic / Claude",
    hint: "needs an Anthropic API key",
    defaultModel: "claude-sonnet-4-20250514",
    keyVar: "ANTHROPIC_API_KEY",
    modelVar: "ANTHROPIC_MODEL",
    keyHelpUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "gemini",
    label: "Google / Gemini",
    hint: "needs a Google AI Studio API key",
    defaultModel: "gemini-2.5-flash",
    keyVar: "GEMINI_API_KEY",
    modelVar: "GEMINI_MODEL",
    keyHelpUrl: "https://aistudio.google.com/apikey",
  },
];

export function providerChoice(id: ProviderName): ProviderChoice {
  const found = PROVIDER_CHOICES.find((c) => c.id === id);
  if (!found) throw new Error(`unknown provider ${id}`);
  return found;
}

export const HOSTED_MODEL_SUGGESTIONS: Record<Exclude<ProviderName, "local">, string[]> = {
  openai: ["gpt-5-mini", "gpt-5", "gpt-5-nano", "gpt-4.1"],
  anthropic: ["claude-sonnet-4-20250514", "claude-opus-4-1-20250805", "claude-3-5-haiku-20241022"],
  gemini: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"],
};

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

// ---------------------------------------------------------------------------------------------
// Startup decision
// ---------------------------------------------------------------------------------------------

export type StartupDecision = "setup" | "run" | "fail";

/**
 * Decide whether to show setup. Flags (--provider / --model) always skip it; --setup forces it.
 * Without flags, setup runs when EMBER_PROVIDER is not set (in the environment or agent/.env).
 * With no terminal to ask in, an unconfigured start fails instead of prompting.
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
  return opts.isTTY ? "setup" : "fail";
}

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

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** agent/.env, or the file named by EMBER_ENV_FILE (used by tests and unusual setups). */
export function defaultEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.EMBER_ENV_FILE?.trim();
  return override ? path.resolve(override) : path.join(AGENT_DIR, ".env");
}

const LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0])) {
    const inner = v.slice(1, -1);
    return v[0] === '"' ? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner;
  }
  // Unquoted: a " #" starts a comment.
  const hash = v.search(/\s#/);
  return (hash >= 0 ? v.slice(0, hash) : v).trim();
}

/** Parse the active (uncommented) KEY=value lines. Later lines win, like dotenv. */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = LINE_RE.exec(line);
    if (m?.[1] !== undefined) out[m[1]] = unquote(m[2] ?? "");
  }
  return out;
}

function formatValue(value: string): string {
  if (value.includes("\n")) throw new Error("setting values cannot contain line breaks");
  if (/^[A-Za-z0-9_\-.:/@+,=~]*$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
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
    return `${prefix}${key}=${formatValue(pending.get(key) ?? "")}`;
  });
  for (const [key, value] of pending) {
    if (!seen.has(key)) result.push(`${key}=${formatValue(value)}`);
  }
  return result.join(eol) + (result.length > 0 ? eol : "");
}

export function readEnvFile(filePath: string): Record<string, string> {
  return existsSync(filePath) ? parseEnvText(readFileSync(filePath, "utf8")) : {};
}

/** Update (or create) a .env file with only the given keys changed. */
export function writeEnvUpdates(filePath: string, updates: Record<string, string>): void {
  const before = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  writeFileSync(filePath, mergeEnvText(before, updates), { encoding: "utf8", mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------
// The finished setup and what it saves
// ---------------------------------------------------------------------------------------------

export type SetupResult = {
  provider: ProviderName;
  model: string;
  apiKey?: string;
  baseURL?: string;
  /** What the user agreed to save to agent/.env. */
  saveChoice: boolean;
  saveKey: boolean;
};

/** The settings for this run (applied to process.env so loadConfig picks them up). */
export function sessionEnv(r: SetupResult): Record<string, string> {
  const c = providerChoice(r.provider);
  const env: Record<string, string> = { EMBER_PROVIDER: r.provider, [c.modelVar]: r.model };
  if (c.keyVar && r.apiKey) env[c.keyVar] = r.apiKey;
  if (r.provider === "openai" && r.baseURL) env.OPENAI_BASE_URL = r.baseURL;
  if (r.provider === "local" && r.baseURL) env.OLLAMA_BASE_URL = r.baseURL;
  return env;
}

/** Only the lines the user agreed to save. The key is written only when saveKey is true. */
export function envUpdatesToSave(r: SetupResult): Record<string, string> {
  const all = sessionEnv(r);
  const keyVar = providerChoice(r.provider).keyVar;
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
    return { url: `${base}/models`, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} };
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

export async function validateApiKey(
  provider: Exclude<ProviderName, "local">,
  apiKey: string,
  opts: { baseURL?: string; fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<CheckResult> {
  const { url, headers } = keyCheckRequest(provider, apiKey.trim(), opts.baseURL);
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `Could not reach ${new URL(url).host} (${reason}). Check your internet connection.` };
  }
  if (res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: true };
  }
  await res.body?.cancel().catch(() => {});
  if (res.status === 401 || res.status === 403 || (provider === "gemini" && res.status === 400)) {
    return { ok: false, message: `That key was not accepted (HTTP ${res.status}). Check it and try again.` };
  }
  if (res.status === 429) {
    return { ok: false, message: "The key works but the account is out of quota or rate limited (HTTP 429)." };
  }
  return { ok: false, message: `The server answered HTTP ${res.status}. Try again in a moment.` };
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
};

export function knownModelSize(model: string): string {
  return KNOWN_MODEL_SIZES[normalizeModelName(model)] ?? KNOWN_MODEL_SIZES[model.trim().toLowerCase()] ?? "size unknown";
}

export const RECOMMENDED_LOCAL_MODEL = "qwen3.5:2b";

export type LocalModelOption = { name: string; installed: boolean; note: string };

// Embedding models (used for search, e.g. nomic-embed-text) cannot chat, so they are never offered.
// Seen live: the real Ollama listed nomic-embed-text next to qwen3.5:2b.
export function isEmbeddingModel(name: string): boolean {
  return /embed|(^|[/:])bge[-:]|minilm|arctic-embed/i.test(name);
}

/** `ember` first when installed (Ember's own model), then the default, then other chat models. */
export function localModelOptions(installed: readonly InstalledModel[]): LocalModelOption[] {
  const options: LocalModelOption[] = [];
  const add = (name: string, note: string) => {
    if (isEmbeddingModel(name)) return;
    if (options.some((o) => normalizeModelName(o.name) === normalizeModelName(name))) return;
    const isIn = isModelInstalled(name, installed);
    options.push({ name, installed: isIn, note: isIn ? `installed${note ? `, ${note}` : ""}` : note });
  };
  const emberInstalled = isModelInstalled("ember", installed);
  if (emberInstalled) add("ember", "recommended, Ember's own model");
  add(RECOMMENDED_LOCAL_MODEL, emberInstalled ? "base model" : "recommended");
  for (const m of installed) add(m.name, m.size ? formatBytes(m.size) : "");
  return options;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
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

/**
 * Use the finished setup: put its settings in `env` for this run, and write to the .env file
 * only what the user agreed to save. Returns the keys written (empty when nothing was saved).
 */
export function applySetupResult(
  r: SetupResult,
  opts: { env?: NodeJS.ProcessEnv; envPath?: string } = {},
): string[] {
  const env = opts.env ?? process.env;
  for (const [k, v] of Object.entries(sessionEnv(r))) env[k] = v;
  const updates = envUpdatesToSave(r);
  const keys = Object.keys(updates);
  if (keys.length > 0) writeEnvUpdates(opts.envPath ?? defaultEnvPath(env), updates);
  return keys;
}
