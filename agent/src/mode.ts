// Quick or Deep: how much the model thinks before it answers.
// Quick (the default) keeps thinking off for fast, short JSON answers. Deep lets local thinking
// models (Qwen and Ember on Ollama) reason first, with more room to answer: slower, more careful.

export const MODES = ["quick", "deep"] as const;
export type Mode = (typeof MODES)[number];

export function parseMode(raw: string | undefined): Mode | null {
  const v = raw?.trim().toLowerCase();
  return v === "quick" || v === "deep" ? v : null;
}

/** --deep wins; otherwise EMBER_MODE (quick or deep); otherwise quick. A bad EMBER_MODE is an error. */
export function resolveMode(opts: { deepFlag?: boolean }, env: NodeJS.ProcessEnv = process.env): Mode {
  if (opts.deepFlag) return "deep";
  const raw = env.EMBER_MODE;
  if (raw === undefined || raw.trim() === "") return "quick";
  const mode = parseMode(raw);
  if (!mode) throw new Error(`EMBER_MODE must be quick or deep (got ${JSON.stringify(raw)})`);
  return mode;
}

/** max_tokens for a request: Deep leaves room for the hidden reasoning as well as the answer. */
export const QUICK_MAX_TOKENS = 2048;
export const DEEP_MAX_TOKENS = 8192;

export function maxTokensFor(mode: Mode): number {
  return mode === "deep" ? DEEP_MAX_TOKENS : QUICK_MAX_TOKENS;
}
