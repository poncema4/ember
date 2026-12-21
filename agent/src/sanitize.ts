// Text from a model, a file name or a model list can carry terminal control sequences
// (ESC [ ... cursor moves, OSC 8 links, OSC 52 clipboard writes, a bare carriage return that
// overwrites a line). Strip them before Ink draws the text, so what the user sees is what is there.

// OSC: ESC ] ... ended by BEL or ESC \ (or never ended: drop to the end).
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g;
// CSI: ESC [ params intermediates final.
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]?/g;
// DCS / SOS / PM / APC strings: ESC P|X|^|_ ... ESC \.
const STRING_SEQ = /\x1b[PX^_][^\x1b]*(?:\x1b\\|$)/g;
// Any other ESC plus the one character after it.
const ESC_PAIR = /\x1b[\s\S]?/g;
// C0 controls except \t and \n, DEL, and the C1 range (0x80-0x9f, which includes the one-byte CSI).
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Invisible characters that can make text look different from what it is (bidi overrides such as
// U+202E, zero-width spaces/joiners, BOM). They are made VISIBLE rather than removed, so a shell
// command shown for approval looks exactly like what will run (security re-check, 2026-12-20).
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩؜﻿]/g;

/** Remove terminal control sequences and control characters (keeping newlines and tabs), and
 *  show invisible bidi / zero-width characters as visible ⟨U+XXXX⟩ markers. */
export function stripControl(text: string): string {
  if (!text) return text;
  return text
    .replace(OSC, "")
    .replace(STRING_SEQ, "")
    .replace(CSI, "")
    .replace(ESC_PAIR, "")
    .replace(CONTROL, "")
    .replace(INVISIBLE, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

// A model's hidden reasoning, when it leaks into the answer text as <think> ... </think> (small
// Qwen-based models do this even with thinking off, sometimes as empty tag pairs, line after line).
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi;
const UNCLOSED_THINK = /<think>[\s\S]*$/i;
const THINK_TAG = /<\/?think>/gi;

/**
 * The reply without any <think> ... </think> block (empty or not), without an unclosed <think>
 * and everything after it, and without a stray </think> (the reasoning before a lone closing tag,
 * whose opening tag was in the prompt template, is dropped too). Trimmed.
 */
export function stripThinking(text: string): string {
  if (!text) return "";
  let out = text.replace(THINK_BLOCK, "");
  const lastClose = out.search(/<\/think>(?![\s\S]*<\/think>)/i);
  if (lastClose !== -1 && !/<think>/i.test(out.slice(0, lastClose))) out = out.slice(lastClose + "</think>".length);
  out = out.replace(UNCLOSED_THINK, "").replace(THINK_TAG, "");
  return out.trim();
}

/**
 * Guard against a runaway reply: a line repeated over and over in a row is kept once, with a note
 * saying how many copies were dropped, and long runs of blank lines become one blank line.
 */
export function collapseRepeats(text: string, keep = 2): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j += 1;
    const run = j - i;
    const line = lines[i]!;
    if (line.trim() === "") out.push("");
    else if (run > keep) out.push(...Array(keep).fill(line), `[... the same line ${run - keep} more times]`);
    else out.push(...Array(run).fill(line));
    i = j;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** What is stored and shown of a model's reply: no <think> text, no runaway repetition. */
export function cleanReply(text: string): string {
  return collapseRepeats(stripThinking(text ?? "")).trim();
}

/** Said instead of an empty answer box when nothing is left of a reply. */
export function emptyAnswerNote(emberSize: boolean): string {
  return emberSize
    ? "Ember gave no answer to that. Ember sizes are trained for security checks; for general questions switch with /model (for example qwen3.5:2b)."
    : "The model gave no answer to that. Try asking again in other words, or switch model with /model.";
}

/**
 * The API keys Ember knows about: the value of every *_API_KEY variable in the environment
 * (agent/.env is loaded into it at startup). Short values (under 8 characters) and the
 * placeholders copied from an example file are not keys.
 */
export function apiKeyValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!/_API_KEY$/i.test(name)) continue;
    const v = value?.trim() ?? "";
    if (v.length >= 8 && !/^your_.*_here$/i.test(v)) out.add(v);
  }
  // Longest first, so a key that contains a shorter one is replaced whole.
  return [...out].sort((a, b) => b.length - a.length);
}

// Keys saved on disk (the per-user keys file and agent/.env), remembered once at startup by
// loadAgentEnv: they are redacted even when an environment variable overrides them.
const savedKeys = new Set<string>();

/** Remember saved key values so they are always redacted (called at startup). */
export function rememberKeyValues(values: readonly string[]): void {
  for (const v of values) {
    const t = v.trim();
    if (t.length >= 8 && !/^your_.*_here$/i.test(t)) savedKeys.add(t);
  }
}

// The value of any NAME_API_KEY=value or NAME_API_KEY: value assignment (a .env file, a YAML file,
// a command's output), quoted or not. Empty values and example placeholders are left alone.
const KEY_ASSIGNMENT = /\b([A-Za-z0-9_]*_API_KEY)(\s*[=:]\s*)(["'`]?)([^\s"'`#,;]+)/g;

/**
 * Replace every API key Ember knows about (the environment, see apiKeyValues; the keys saved on
 * disk, see rememberKeyValues; any `extra` key of 8 or more characters) with [redacted], and the
 * value of every *_API_KEY assignment. Used on errors, tool results and saved reports.
 */
export function redactApiKeys(text: string, env: NodeJS.ProcessEnv = process.env, extra: (string | undefined)[] = []): string {
  if (!text) return text;
  const keys = [...extra.map((k) => k?.trim() ?? "").filter((k) => k.length >= 8), ...apiKeyValues(env), ...savedKeys];
  let out = text;
  for (const key of [...new Set(keys)].sort((a, b) => b.length - a.length)) out = out.split(key).join("[redacted]");
  return out.replace(KEY_ASSIGNMENT, (whole, name: string, sep: string, quote: string, value: string) =>
    // Something that looks like a key: 8+ characters with a digit (not code such as os.environ.get).
    value.length < 8 || !/\d/.test(value) || /^your_.*_here$/i.test(value) ? whole : `${name}${sep}${quote}[redacted]`,
  );
}

/** Replace every occurrence of a secret (4+ characters) with [redacted]. */
export function redactSecret(text: string, secret: string | undefined): string {
  const s = secret?.trim() ?? "";
  if (s.length < 4) return text;
  let out = text.split(s).join("[redacted]");
  // A key with spaces or line breaks in it can show up in an error with them collapsed.
  for (const part of s.split(/\s+/)) {
    if (part.length >= 4) out = out.split(part).join("[redacted]");
  }
  return out;
}
