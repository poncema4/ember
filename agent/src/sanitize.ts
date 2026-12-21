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

/**
 * Replace every API key from the environment (see apiKeyValues), and any `extra` key of 8 or more
 * characters, with [redacted]. Used on errors, tool results and saved reports.
 */
export function redactApiKeys(text: string, env: NodeJS.ProcessEnv = process.env, extra: (string | undefined)[] = []): string {
  if (!text) return text;
  const keys = [...extra.map((k) => k?.trim() ?? "").filter((k) => k.length >= 8), ...apiKeyValues(env)];
  let out = text;
  for (const key of keys.sort((a, b) => b.length - a.length)) out = out.split(key).join("[redacted]");
  return out;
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
