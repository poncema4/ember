import { isEmberSizeName } from "./device.js";
import {
  AnthropicProvider,
  GeminiProvider,
  isLoopbackUrl,
  OpenAIProvider,
  type LlmProvider,
  type ProviderName,
} from "./providers.js";
import type { Mode } from "./mode.js";
import { redactApiKeys } from "./sanitize.js";
import type { ConfirmTool } from "./tools.js";

export type AgentTurnResult = {
  text: string;
  /** True when the turn stopped because it reached the tool iteration limit, not with a final answer. */
  limitReached?: boolean;
};

/** The same error with every API key in its message replaced by [redacted]. */
export function redactError(error: unknown, apiKey?: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const clean = redactApiKeys(message, process.env, [apiKey]);
  if (error instanceof Error && clean === message) return error;
  return new Error(clean);
}

export class CodingAgent {
  private readonly provider: LlmProvider;
  // Kept only to take it out of error messages (an SDK error can quote a request).
  private readonly apiKey: string;
  // A model on this computer (Ollama, or an OpenAI-compatible server on localhost).
  private readonly onThisComputer: boolean;

  // confirmTool is asked before every side-effecting tool call (write_file, run_shell). Without
  // one, those calls are denied: the safe default for scripts and pipes.
  constructor(args: {
    provider: ProviderName;
    apiKey: string;
    model: string;
    cwd: string;
    baseURL?: string;
    reasoningEffort?: string;
    confirmTool?: ConfirmTool;
    mode?: Mode;
  }) {
    this.apiKey = args.apiKey;
    this.onThisComputer =
      args.provider === "local" || (args.provider === "openai" && isLoopbackUrl(args.baseURL ?? ""));
    const gate = { ...(args.confirmTool ? { confirmTool: args.confirmTool } : {}), mode: args.mode ?? "quick" };
    if (args.provider === "gemini") {
      this.provider = new GeminiProvider({
        apiKey: args.apiKey,
        model: args.model,
        cwd: args.cwd,
        ...gate,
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
        ...gate,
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
      local: args.provider === "local",
      ...gate,
    });
  }

  /** Quick (thinking off) or Deep (thinking on, more room). /check, /review and chat all use it. */
  get mode(): Mode {
    return this.provider.mode;
  }

  setMode(mode: Mode): void {
    this.provider.mode = mode;
  }

  /** The model requests go to. */
  get model(): string {
    return this.provider.model;
  }

  /**
   * True for a local model (Ollama, an Ember size, or an OpenAI-compatible server on localhost).
   * Local models run with a 4,096-token context, so a long security input is checked in parts;
   * a cloud model gets the whole text in one request.
   */
  get splitsLongInputs(): boolean {
    return this.onThisComputer || isEmberSizeName(this.provider.model);
  }

  /** Switch to another model of the same provider (same key, same server). The conversation stays. */
  setModel(model: string): void {
    const m = model.trim();
    if (!m) throw new Error("A model name is needed.");
    this.provider.model = m;
  }

  /** Replace the confirmation callback (the REPL installs its y/N prompt here). */
  setConfirmTool(confirm: ConfirmTool | undefined): void {
    this.provider.confirmTool = confirm;
  }

  clear(): void {
    this.provider.clear();
  }

  /**
   * Keep a /check or /review and its verdict in the conversation, so "why is that unsafe?" or
   * "how do I fix it?" right after knows what was checked. Long inputs are cut to keep the chat small.
   */
  remember(user: string, assistant: string): void {
    const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}
[... cut, ${s.length - n} more characters]` : s);
    this.provider.remember(cut(user, 6000), cut(assistant, 4000));
  }

  // Errors are shown on screen and printed by a one-shot run: no key may be in them.
  async runTurn(prompt: string): Promise<AgentTurnResult> {
    try {
      return await this.provider.runTurn(prompt);
    } catch (error) {
      throw redactError(error, this.apiKey);
    }
  }

  // Stateless, tool-free request for a security verdict (/check, /review).
  async check(prompt: string): Promise<AgentTurnResult> {
    try {
      return await this.provider.check(prompt);
    } catch (error) {
      throw redactError(error, this.apiKey);
    }
  }
}
