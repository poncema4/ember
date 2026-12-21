// The choices on setup's first screen. Local (Ollama), Anthropic and Gemini use Ember's own
// clients; every other entry is an OpenAI-compatible server with a fixed address, so nobody has to
// type a URL. Each preset's address, key style and models were checked against the provider's
// own documentation (the `source` next to it) on 2026-12-21.
//
// Pure data and small lookups only: setupLogic.ts, config.ts and providers.ts all read it.

import type { ProviderName } from "./providers.js";

export type ChoiceId =
  | "local"
  | "anthropic"
  | "deepseek"
  | "gemini"
  | "groq"
  | "kimi"
  | "openai"
  | "openrouter"
  | "qwen"
  | "custom";

export type ProviderChoice = {
  id: ChoiceId;
  /** The client Ember uses: an OpenAI-compatible preset runs on "openai". */
  provider: ProviderName;
  label: string;
  hint: string;
  defaultModel: string;
  /** Offered on the model screen (the default first); "type a different model" is always there too. */
  models: readonly string[];
  /** Where the key is read from (and saved to, only when the user says so). */
  keyVar?: string;
  modelVar: string;
  keyHelpUrl?: string;
  /** OpenAI-compatible base URL. Unset for local, Anthropic, Gemini and "type a URL". */
  baseURL?: string;
  /**
   * The key check, when "GET {baseURL}/models" does not prove the key: OpenRouter lists models
   * without any key, and Model Studio documents its model list at /api/v1/models.
   */
  keyCheckUrl?: string;
  /**
   * Added to every request in Quick mode: turns thinking off where the provider documents a
   * switch for it. Deep mode leaves the provider's default (thinking on).
   */
  quickBody?: Readonly<Record<string, unknown>>;
  /** The page the address, key and models were verified against. */
  source?: string;
};

export const PROVIDER_CHOICES: readonly ProviderChoice[] = [
  {
    id: "local",
    provider: "local",
    label: "Local model with Ollama",
    hint: "free, private, runs on this computer (Qwen and others)",
    defaultModel: "qwen3.5:2b",
    models: [],
    modelVar: "EMBER_MODEL",
  },
  // --- cloud presets, alphabetical ---
  {
    id: "anthropic",
    provider: "anthropic",
    label: "Anthropic (Claude)",
    hint: "needs an Anthropic API key",
    defaultModel: "claude-sonnet-4-20250514",
    models: ["claude-sonnet-4-20250514", "claude-opus-4-1-20250805", "claude-3-5-haiku-20241022"],
    keyVar: "ANTHROPIC_API_KEY",
    modelVar: "ANTHROPIC_MODEL",
    keyHelpUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    // Source: https://api-docs.deepseek.com/ (base URL, Bearer DEEPSEEK_API_KEY),
    // https://api-docs.deepseek.com/quick_start/pricing (deepseek-flash = DeepSeek-V4.1-Flash, deepseek-v4-pro),
    // https://api-docs.deepseek.com/guides/thinking_mode (thinking on by default; {"thinking":{"type":"disabled"}};
    // with tools, reasoning_content must be sent back, which OpenAIProvider does).
    id: "deepseek",
    provider: "openai",
    label: "DeepSeek",
    hint: "needs a DeepSeek API key",
    defaultModel: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    keyVar: "DEEPSEEK_API_KEY",
    modelVar: "OPENAI_MODEL",
    keyHelpUrl: "https://platform.deepseek.com/api_keys",
    baseURL: "https://api.deepseek.com",
    quickBody: { thinking: { type: "disabled" } },
    source: "https://api-docs.deepseek.com/",
  },
  {
    id: "gemini",
    provider: "gemini",
    label: "Gemini (Google)",
    hint: "needs a Google AI Studio API key",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"],
    keyVar: "GEMINI_API_KEY",
    modelVar: "GEMINI_MODEL",
    keyHelpUrl: "https://aistudio.google.com/apikey",
  },
  {
    // Source: https://console.groq.com/docs/openai (base URL, GROQ_API_KEY, no logprobs/logit_bias/n>1,
    // none of which Ember sends), https://console.groq.com/docs/models (production models),
    // https://console.groq.com/docs/tool-use (gpt-oss-120b, llama-3.3-70b and qwen3.8-27b call tools).
    id: "groq",
    provider: "openai",
    label: "Groq",
    hint: "needs a Groq API key; very fast open models",
    defaultModel: "openai/gpt-oss-120b",
    models: ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "qwen/qwen3.8-27b"],
    keyVar: "GROQ_API_KEY",
    modelVar: "OPENAI_MODEL",
    keyHelpUrl: "https://console.groq.com/keys",
    baseURL: "https://api.groq.com/openai/v1",
    source: "https://console.groq.com/docs/openai",
  },
  {
    // Source: https://platform.kimi.ai/docs/guide/start-using-kimi-api (base URL, Bearer MOONSHOT_API_KEY,
    // kimi-k3.1-pro and kimi-k3.1-pro-highspeed), https://platform.kimi.ai/docs/api/chat (K3 models
    // always think, take no `thinking` parameter, and want reasoning_content sent back with tool calls).
    id: "kimi",
    provider: "openai",
    label: "Kimi (Moonshot AI)",
    hint: "needs a Moonshot AI API key",
    defaultModel: "kimi-k3.1-pro",
    models: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3"],
    keyVar: "MOONSHOT_API_KEY",
    modelVar: "OPENAI_MODEL",
    keyHelpUrl: "https://platform.kimi.ai/console/api-keys",
    baseURL: "https://api.moonshot.ai/v1",
    source: "https://platform.kimi.ai/docs/guide/start-using-kimi-api",
  },
  {
    id: "openai",
    provider: "openai",
    label: "OpenAI (ChatGPT)",
    hint: "needs an OpenAI API key",
    defaultModel: "gpt-5-mini",
    models: ["gpt-5-mini", "gpt-5", "gpt-5-nano", "gpt-4.1"],
    keyVar: "OPENAI_API_KEY",
    modelVar: "OPENAI_MODEL",
    keyHelpUrl: "https://platform.openai.com/api-keys",
    baseURL: "https://api.openai.com/v1",
  },
  {
    // Source: https://openrouter.ai/docs/quickstart (base URL, Bearer OPENROUTER_API_KEY; the
    // HTTP-Referer and X-OpenRouter-Title headers are optional and not sent),
    // https://openrouter.ai/docs/api/reference/limits (GET /api/v1/key checks a key; /models is public),
    // https://openrouter.ai/docs/guides/best-practices/reasoning-tokens (reasoning_details sent back
    // with tool calls). Model IDs from https://openrouter.ai/api/v1/models on 2026-12-21.
    id: "openrouter",
    provider: "openai",
    label: "OpenRouter",
    hint: "one key for many models (Kimi, Qwen, DeepSeek, Llama...)",
    defaultModel: "moonshotai/kimi-k3.1-pro",
    models: ["moonshotai/kimi-k3.1-pro", "qwen/qwen3.7-plus", "deepseek/deepseek-v4.1-flash", "meta-llama/llama-4-maverick"],
    keyVar: "OPENROUTER_API_KEY",
    modelVar: "OPENAI_MODEL",
    keyHelpUrl: "https://openrouter.ai/settings/keys",
    baseURL: "https://openrouter.ai/api/v1",
    keyCheckUrl: "https://openrouter.ai/api/v1/key",
    source: "https://openrouter.ai/docs/quickstart",
  },
  {
    // Source: https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope
    // (international endpoint dashscope-intl.aliyuncs.com/compatible-mode/v1, Bearer DASHSCOPE_API_KEY;
    // keys are bound to their region), https://www.alibabacloud.com/help/en/model-studio/models
    // (qwen4-max, qwen3.7-plus, qwen3.8-flash), https://www.alibabacloud.com/help/en/model-studio/deep-thinking
    // (thinking on by default for these; "enable_thinking": false turns it off),
    // https://www.alibabacloud.com/help/en/model-studio/list-models (GET /api/v1/models).
    id: "qwen",
    provider: "openai",
    label: "Qwen (Alibaba Cloud Model Studio)",
    hint: "needs a Model Studio API key (international region)",
    defaultModel: "qwen3.7-plus",
    models: ["qwen3.7-plus", "qwen3.8-flash", "qwen4-max"],
    keyVar: "DASHSCOPE_API_KEY",
    modelVar: "OPENAI_MODEL",
    keyHelpUrl: "https://modelstudio.console.alibabacloud.com/",
    baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    keyCheckUrl: "https://dashscope-intl.aliyuncs.com/api/v1/models?page_size=1",
    quickBody: { enable_thinking: false },
    source: "https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope",
  },
  // --- last: any other OpenAI-compatible server ---
  {
    id: "custom",
    provider: "openai",
    label: "Other OpenAI-compatible server",
    hint: "type its address (LM Studio, vLLM, a company gateway...)",
    defaultModel: "gpt-5-mini",
    models: [],
    keyVar: "OPENAI_API_KEY",
    modelVar: "OPENAI_MODEL",
  },
];

export function choiceById(id: ChoiceId): ProviderChoice {
  const found = PROVIDER_CHOICES.find((c) => c.id === id);
  if (!found) throw new Error(`unknown setup choice ${id}`);
  return found;
}

/** The choice for a client: local, anthropic, gemini or plain OpenAI. */
export function providerChoice(id: ProviderName): ProviderChoice {
  return choiceById(id);
}

function hostOf(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * The OpenAI-compatible preset a base URL belongs to (matched on its https host), or undefined for
 * any other server. Used to read the right key variable and to add the preset's Quick-mode switch.
 */
export function presetForBaseURL(baseURL: string | undefined): ProviderChoice | undefined {
  const host = baseURL ? hostOf(baseURL) : null;
  if (!host) return undefined;
  return PROVIDER_CHOICES.find((c) => c.baseURL && hostOf(c.baseURL) === host);
}
