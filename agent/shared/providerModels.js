const MODEL_ENV_KEY_BY_PROVIDER = {
  bedrock: "BEDROCK_MODEL",
  openai: "OPENAI_MODEL",
  gemini: "GEMINI_MODEL",
  groq: "GROQ_MODEL",
  openrouter: "OPENROUTER_MODEL",
  ollama: "OLLAMA_MODEL",
  copilot: "COPILOT_MODEL",
  zai: "ZAI_MODEL",
};

const PROVIDER_LABELS = {
  bedrock: "Amazon Bedrock",
  openai: "OpenAI",
  gemini: "Google Gemini",
  groq: "Groq",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  copilot: "GitHub Copilot",
  zai: "z.ai",
};

// Cloud model ids checked on 2026-12-21 against:
//   bedrock    https://platform.claude.com/docs/en/about-claude/models/overview (Amazon Bedrock ID row)
//   openai     https://developers.openai.com/api/docs/models
//   gemini     https://aistudio.google.com/docs/models (was ai.google.dev/gemini-api/docs/models)
//   openrouter https://openrouter.ai/api/v1/models
const DEFAULT_MODEL_CATALOG = {
  bedrock: [
    "anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-fable-5-2",
    "anthropic.claude-opus-5-5",
    "anthropic.claude-haiku-5-5",
  ],
  openai: ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna"],
  gemini: ["gemini-helium", "gemini-4-neon", "gemini-4-carbon", "gemini-3.8-flash"],
  groq: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3-32b", "llama-3.3-70b-versatile"],
  openrouter: [
    "openrouter/free",
    "z-ai/glm-5.3:free",
    "google/gemma-4-31b-it:free",
    "anthropic/claude-sonnet-5.5",
    "google/gemini-helium",
    "openai/gpt-6.2-sol",
    "moonshotai/kimi-k3.1-pro",
    "openai/gpt-oss-120b",
  ],
  ollama: ["qwen3", "qwen2.5-coder:7b", "qwen2.5-coder:14b", "deepseek-r1:8b"],
  copilot: ["openai/gpt-4.1-mini", "openai/gpt-4.1", "openai/gpt-4o", "openai/o4-mini"],
  zai: ["glm-5", "glm-4.5", "glm-4.5-air"],
};

export function providerLabel(provider) {
  return PROVIDER_LABELS[provider] ?? provider;
}

export function providerModelCatalog(provider, env = process.env) {
  const modelEnvKey = MODEL_ENV_KEY_BY_PROVIDER[provider];
  const activeModel = modelEnvKey ? (env[modelEnvKey] ?? "").trim() : "";
  const customModels = parseProviderCustomCatalog(provider, env);
  return uniqueStrings([activeModel, ...customModels, ...(DEFAULT_MODEL_CATALOG[provider] ?? [])]);
}

export function providerPromptSuggestions(provider, env = process.env) {
  return providerModelCatalog(provider, env);
}

export function providerAdditionalModelOptions(provider, env = process.env) {
  const label = providerLabel(provider);
  return providerModelCatalog(provider, env).map((model) => ({
    value: model,
    label: model,
    description: `${label} model`,
  }));
}

function parseProviderCustomCatalog(provider, env) {
  // OLLAMA_MODELS is Ollama's own "models folder" setting, so Ember uses EMBER_OLLAMA_MODELS
  // for the list of Ollama model names (otherwise a folder path showed up as a "model").
  const envKey = provider === "ollama" ? "EMBER_OLLAMA_MODELS" : `${provider.toUpperCase()}_MODELS`;
  return String(env[envKey] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !looksLikeFilesystemPath(entry));
}

function looksLikeFilesystemPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.includes("\\");
}

function uniqueStrings(values) {
  return [...new Set(values.filter((value) => String(value ?? "").trim().length > 0))];
}
