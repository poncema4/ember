import { AnthropicProvider, GeminiProvider, OpenAIProvider, type LlmProvider, type ProviderName } from "./providers.js";

export type AgentTurnResult = {
  text: string;
};

export class CodingAgent {
  private readonly provider: LlmProvider;

  constructor(args: { provider: ProviderName; apiKey: string; model: string; cwd: string; baseURL?: string; reasoningEffort?: string }) {
    if (args.provider === "gemini") {
      this.provider = new GeminiProvider({
        apiKey: args.apiKey,
        model: args.model,
        cwd: args.cwd,
      });
      return;
    }

    if (args.provider === "openai") {
      if (!args.baseURL) {
        throw new Error("baseURL is required for the openai provider");
      }
      this.provider = new OpenAIProvider({
        apiKey: args.apiKey,
        model: args.model,
        cwd: args.cwd,
        baseURL: args.baseURL,
        ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
      });
      return;
    }

    // "local" (Ollama) and "anthropic" both speak the Messages API; local just has a baseURL.
    this.provider = new AnthropicProvider({
      apiKey: args.apiKey,
      model: args.model,
      cwd: args.cwd,
      ...(args.baseURL ? { baseURL: args.baseURL } : {}),
      disableThinking: args.provider === "local",
    });
  }

  clear(): void {
    this.provider.clear();
  }

  async runTurn(prompt: string): Promise<AgentTurnResult> {
    return this.provider.runTurn(prompt);
  }

  // Stateless, tool-free request for a security verdict (/check, /review).
  async check(prompt: string): Promise<AgentTurnResult> {
    return this.provider.check(prompt);
  }
}
