import { config as loadEnv } from "dotenv";
import { z } from "zod";
import type { ProviderName } from "./providers.js";

loadEnv({ quiet: true });

export const PROVIDERS = ["local", "anthropic", "gemini"] as const;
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
});

export type AppConfig = {
  provider: ProviderName;
  apiKey: string;
  model: string;
  baseURL?: string;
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
