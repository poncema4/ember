// The full list of a provider's models, asked live from the provider's own list-models endpoint
// with the user's key: Anthropic GET /v1/models, Gemini models.list, and GET /models on OpenAI and
// every OpenAI-compatible server (Kimi, DeepSeek, OpenRouter, Groq, Qwen, LM Studio ...).
// Models that cannot chat (embeddings, speech, images, moderation) are left out. The curated
// default comes first; when the call fails, the curated list is used instead.

import type { ProviderName } from "./providers.js";
import { choiceById, presetForBaseURL, providerChoice, type ProviderChoice } from "./presets.js";
import { redactSecret } from "./sanitize.js";

export type FetchLike = typeof fetch;

export type ModelList = {
  /** Model ids, the recommended default first. */
  models: string[];
  /** The curated default for this provider (marked "recommended"), when it has one. */
  recommended?: string;
  /** "live" when the provider's own list answered, "curated" when Ember's suggestions are used. */
  source: "live" | "curated";
  /** One line for the screen: where the list came from, or why the curated one is shown. */
  note: string;
};

const DEFAULT_BASE = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
} as const;

const trim = (u: string) => u.replace(/\/+$/, "");

/** The setup entry for a provider and server: its preset (Kimi, Groq ...), else the client's own. */
export function choiceFor(provider: ProviderName, baseURL?: string): ProviderChoice {
  if (provider === "openai") {
    const preset = presetForBaseURL(baseURL ?? DEFAULT_BASE.openai);
    return preset ?? choiceById("custom");
  }
  return providerChoice(provider);
}

// Ids that name models for embeddings, speech, images, video, moderation or search: not chat.
const NOT_CHAT =
  /embed|whisper|tts|speech|transcri|audio|realtime|dall-?e|image|imagen|veo|sora|moderation|rerank|guard|davinci|babbage|^ada|search|aqa|computer-use|similarity|edit$|gpt-3.5-turbo-instruct/i;

/** True for a model id that can chat (by its name). */
export function isChatModel(id: string): boolean {
  return Boolean(id.trim()) && !NOT_CHAT.test(id);
}

/** The request that lists models: same server and same key header as the key check. */
export function listModelsRequest(
  provider: Exclude<ProviderName, "local">,
  apiKey: string,
  baseURL?: string,
): { url: string; headers: Record<string, string> } {
  if (provider === "anthropic") {
    return {
      url: `${trim(baseURL || DEFAULT_BASE.anthropic)}/v1/models?limit=1000`,
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    };
  }
  if (provider === "gemini") {
    return { url: `${trim(baseURL || DEFAULT_BASE.gemini)}/v1beta/models?pageSize=1000`, headers: { "x-goog-api-key": apiKey } };
  }
  return { url: `${trim(baseURL || DEFAULT_BASE.openai)}/models`, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} };
}

/** Model ids from a list-models reply (OpenAI-style data[], Anthropic data[], Gemini models[]). */
export function parseModelIds(provider: Exclude<ProviderName, "local">, body: unknown): string[] {
  const out: string[] = [];
  if (!body || typeof body !== "object") return out;
  const o = body as Record<string, unknown>;
  if (provider === "gemini") {
    for (const m of Array.isArray(o.models) ? o.models : []) {
      const r = (m ?? {}) as { name?: unknown; supportedGenerationMethods?: unknown };
      if (typeof r.name !== "string") continue;
      const methods = Array.isArray(r.supportedGenerationMethods) ? r.supportedGenerationMethods : null;
      if (methods && !methods.includes("generateContent")) continue;
      out.push(r.name.replace(/^models\//, ""));
    }
  } else {
    for (const m of Array.isArray(o.data) ? o.data : []) {
      const r = (m ?? {}) as { id?: unknown; architecture?: { output_modalities?: unknown } };
      if (typeof r.id !== "string") continue;
      // OpenRouter says what a model outputs; a model that cannot write text is left out.
      const outputs = r.architecture?.output_modalities;
      if (Array.isArray(outputs) && !outputs.includes("text")) continue;
      out.push(r.id);
    }
  }
  return out;
}

/** The recommended default first, then Ember's other suggestions, then the rest by name; no repeats. */
export function orderModels(live: readonly string[], choice: Pick<ProviderChoice, "defaultModel" | "models">): string[] {
  const chat = [...new Set(live.map((m) => m.trim()).filter(isChatModel))];
  const have = new Set(chat);
  const curated = [choice.defaultModel, ...choice.models].filter((m) => m && have.has(m));
  const rest = chat.filter((m) => !curated.includes(m)).sort((a, b) => a.localeCompare(b));
  const first = choice.defaultModel && !have.has(choice.defaultModel) ? [choice.defaultModel] : [];
  return [...new Set([...first, ...curated, ...rest])];
}

/** Ember's own suggestions for a provider: the curated default first. */
export function curatedModels(choice: Pick<ProviderChoice, "defaultModel" | "models">): string[] {
  return [...new Set([choice.defaultModel, ...choice.models].filter(Boolean))];
}

/**
 * The provider's full model list, asked live with the key. Never throws: a failure (network,
 * refused, an unexpected reply) gives the curated list with a note saying why. The key is never in
 * the note.
 */
export async function listProviderModels(
  provider: Exclude<ProviderName, "local">,
  apiKey: string,
  opts: { baseURL?: string; fetchImpl?: FetchLike; timeoutMs?: number; choice?: ProviderChoice } = {},
): Promise<ModelList> {
  const choice = opts.choice ?? choiceFor(provider, opts.baseURL);
  const recommended = choice.defaultModel || undefined;
  const fallback = (why: string): ModelList => ({
    models: curatedModels(choice),
    ...(recommended ? { recommended } : {}),
    source: "curated",
    note: redactSecret(`${why} Showing Ember's suggestions instead.`, apiKey),
  });
  const base = provider === "openai" ? (opts.baseURL ?? choice.baseURL) : opts.baseURL;
  const { url, headers } = listModelsRequest(provider, apiKey.trim(), base);
  let host = "the provider";
  try {
    host = new URL(url).host;
  } catch {
    return fallback("The server address is not valid.");
  }
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return fallback(`${host} did not list its models (HTTP ${res.status}).`);
    }
    const ids = parseModelIds(provider, await res.json());
    const models = orderModels(ids, choice);
    if (ids.length === 0 || models.length === 0) return fallback(`${host} listed no chat models.`);
    return {
      models,
      ...(recommended ? { recommended } : {}),
      source: "live",
      note: `${models.length} model${models.length === 1 ? "" : "s"} from ${host}.`,
    };
  } catch {
    // fetch's own text can quote the request, key included: never shown.
    return fallback(`Could not load the model list from ${host}.`);
  }
}

/**
 * The models /model can switch to without a new key: the provider's live list for a cloud
 * provider, or the chat models already installed in Ollama for a local one (a model that is not
 * installed yet is downloaded through setup, "Change provider").
 */
export async function listModelsFor(
  config: { provider: ProviderName; apiKey: string; baseURL?: string; model?: string },
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<ModelList> {
  if (config.provider !== "local") {
    return listProviderModels(config.provider, config.apiKey, {
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...opts,
    });
  }
  const base = trim(config.baseURL || "http://127.0.0.1:11434");
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${base}/api/tags`, { signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { models?: Array<{ name?: unknown; model?: unknown }> };
    const names = (body.models ?? [])
      .map((m) => (typeof m.name === "string" ? m.name : typeof m.model === "string" ? m.model : ""))
      .filter((n) => n && !/embed|(^|[/:])bge[-:]|minilm|arctic-embed/i.test(n));
    // Ember sizes first (smallest first), then the rest by name.
    const ember = ["ember-mini", "ember", "ember-pro", "ember-max"];
    const rank = (n: string) => {
      const i = ember.indexOf(n.replace(/:latest$/, ""));
      return i === -1 ? ember.length : i;
    };
    const models = [...new Set(names)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (models.length === 0) {
      return { models: config.model ? [config.model] : [], source: "curated", note: "No chat models are installed in Ollama yet." };
    }
    return { models, source: "live", note: `${models.length} installed model${models.length === 1 ? "" : "s"} in Ollama at ${base}.` };
  } catch {
    return {
      models: config.model ? [config.model] : [],
      source: "curated",
      note: `Could not reach Ollama at ${base}. Is it running?`,
    };
  }
}
