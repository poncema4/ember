import { z } from "zod";
import { loadAgentEnv } from "./envPath.js";
import { presetForBaseURL } from "./presets.js";
import type { ProviderName } from "./providers.js";

// Settings come only from agent/.env (where first-run setup saves a choice), or the one file named
// by EMBER_ENV_FILE; saved API keys from the per-user keys file outside the repository (envPath.ts).
// A .env in the folder Ember was started from is never read. Values already in the environment win.
loadAgentEnv();

export const PROVIDERS = ["local", "openai", "anthropic", "gemini"] as const;

const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const providerSchema = z.enum(PROVIDERS);

// Ember is local-first: by default it runs on a model served by Ollama on this machine,
// with no API key and nothing leaving the laptop.
const envSchema = z.object({
  EMBER_PROVIDER: providerSchema.optional(),
  EMBER_MODEL: z.string().min(1).default("qwen3.5:2b"),
  OLLAMA_BASE_URL: z.string().url().default("http://127.0.0.1:11434"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().min(1).default("claude-sonnet-5-5"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().min(1).default("gemini-helium"),
  // OPENAI_BASE_URL is validated only when the openai provider is chosen (see loadConfig), so a
  // stray value there never blocks the local default.
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().optional(),
  OPENAI_MODEL: z.string().min(1).default("gpt-6.2-sol"),
  // Sent as reasoning_effort. Local servers default to "none": thinking models (Qwen3.5 on Ollama /v1)
  // otherwise reason for a long time before answering (measured: 25 s vs 0.8 s for a tiny reply).
  OPENAI_REASONING_EFFORT: z.string().optional(),
});

export type AppConfig = {
  provider: ProviderName;
  apiKey: string;
  model: string;
  baseURL?: string;
  reasoningEffort?: string;
};

export function loadConfig(
  overrides?: Partial<Pick<AppConfig, "provider" | "model">>,
  env: NodeJS.ProcessEnv = process.env,
): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ");
    throw new Error(message);
  }
  const d = parsed.data;
  const provider = overrides?.provider ?? d.EMBER_PROVIDER ?? "local";

  if (provider === "local") {
    // Ollama ignores the key, but the Messages-API client requires a non-empty one.
    return {
      provider,
      apiKey: "ollama",
      model: overrides?.model ?? d.EMBER_MODEL,
      baseURL: d.OLLAMA_BASE_URL.replace(/\/+$/, ""),
    };
  }

  if (provider === "openai") {
    const rawBase = d.OPENAI_BASE_URL?.trim() || OPENAI_DEFAULT_BASE_URL;
    let url: URL;
    try {
      url = new URL(rawBase);
    } catch {
      throw new Error(`OPENAI_BASE_URL must be a URL like ${OPENAI_DEFAULT_BASE_URL} (got ${JSON.stringify(rawBase)})`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`OPENAI_BASE_URL must start with http:// or https:// (got ${JSON.stringify(rawBase)})`);
    }
    // The key travels with every request: plain http is only allowed to a server on this machine.
    if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname)) {
      throw new Error(
        `OPENAI_BASE_URL must use https:// (plain http:// is only allowed for localhost, 127.0.0.1 or ::1; got ${JSON.stringify(rawBase)})`,
      );
    }
    const baseURL = rawBase.replace(/\/+$/, "");
    // A preset server (Kimi, Qwen, DeepSeek, OpenRouter, Groq) reads only its own key variable,
    // so a saved OpenAI key is never sent to another company's server.
    const preset = presetForBaseURL(baseURL);
    if (preset?.keyVar && preset.keyVar !== "OPENAI_API_KEY") {
      const presetKey = env[preset.keyVar]?.trim();
      if (!presetKey) {
        throw new Error(`${preset.keyVar} is required for ${preset.label} (${baseURL}). Run with --setup to paste it.`);
      }
      // No local-only default here: reasoning_effort is sent only when the user set one.
      const presetEffort = d.OPENAI_REASONING_EFFORT?.trim();
      return {
        provider,
        apiKey: presetKey,
        model: overrides?.model ?? d.OPENAI_MODEL,
        baseURL,
        ...(presetEffort ? { reasoningEffort: presetEffort } : {}),
      };
    }
    // A local server (LM Studio, vLLM, Ollama /v1) usually needs no key; send a placeholder.
    const apiKey = d.OPENAI_API_KEY?.trim() || (LOCAL_HOSTS.has(url.hostname) ? "local" : "");
    if (!apiKey) {
      throw new Error(
        "OPENAI_API_KEY is required for --provider openai (not needed when OPENAI_BASE_URL points at localhost or 127.0.0.1)",
      );
    }
    const effort = d.OPENAI_REASONING_EFFORT?.trim() ?? (LOCAL_HOSTS.has(url.hostname) ? "none" : "");
    return {
      provider,
      apiKey,
      model: overrides?.model ?? d.OPENAI_MODEL,
      baseURL,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }

  if (provider === "gemini") {
    const apiKey = d.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is required for --provider gemini");
    }
    return { provider, apiKey, model: overrides?.model ?? d.GEMINI_MODEL };
  }

  const apiKey = d.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is required for --provider anthropic");
  }
  return { provider, apiKey, model: overrides?.model ?? d.ANTHROPIC_MODEL };
}
