import path from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadEnv } from "dotenv";
import { z } from "zod";
import type { ProviderName } from "./providers.js";

// Settings come from .env in the current folder, then agent/.env (where first-run setup saves;
// setupLogic.defaultEnvPath points at the same file). EMBER_ENV_FILE names one file to use
// instead. Values already in the environment win.
const agentEnv = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");
const envOverride = process.env.EMBER_ENV_FILE?.trim();
const envFiles = envOverride ? [path.resolve(envOverride)] : [...new Set([path.resolve(".env"), agentEnv])];
loadEnv({ quiet: true, path: envFiles });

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
  ANTHROPIC_MODEL: z.string().min(1).default("claude-sonnet-4-20250514"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().min(1).default("gemini-2.5-flash"),
  // OPENAI_BASE_URL is validated only when the openai provider is chosen (see loadConfig), so a
  // stray value there never blocks the local default.
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().optional(),
  OPENAI_MODEL: z.string().min(1).default("gpt-5-mini"),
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
    const baseURL = rawBase.replace(/\/+$/, "");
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
