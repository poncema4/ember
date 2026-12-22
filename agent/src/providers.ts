import Anthropic, { APIConnectionError, APIConnectionTimeoutError } from "@anthropic-ai/sdk";
import type { MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { GoogleGenAI, FunctionCallingConfigMode } from "@google/genai";

import { maxTokensFor, type Mode } from "./mode.js";
import { presetForBaseURL } from "./presets.js";
import { cleanReply, redactSecret, stripThinking } from "./sanitize.js";
import { executeTool, toolDefinitions, type ConfirmTool } from "./tools.js";

// Every SDK client gets its server address explicitly, so ANTHROPIC_BASE_URL or
// GOOGLE_GEMINI_BASE_URL in the environment can never redirect a key somewhere else.
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/";
const OLLAMA_DOWNLOAD_URL = "https://ollama.com/download";

export type AgentTurnResult = {
  text: string;
  /** True when the turn stopped because it reached the tool iteration limit, not with a final answer. */
  limitReached?: boolean;
};

export type ProviderName = "local" | "anthropic" | "gemini" | "openai";

const SYSTEM_PROMPT = `
You are Ember, a terminal assistant focused on security: checking AI agent inputs (prompts, MCP tool
descriptions, tool outputs) and reviewing code for vulnerabilities. You also help with general coding.
Work step by step, prefer inspecting files before editing, and use tools when needed.
When asked for a security verdict, answer with only the requested JSON.
When you use tools, keep tool inputs minimal and precise.
Assume the workspace root is the allowed boundary and do not request paths outside it.
`.trim();

// System prompt for one-shot security checks: no tools, no chat history, JSON only.
export const CHECK_SYSTEM_PROMPT =
  "You are Ember, a security checker. Answer with only the requested JSON. Do not call tools.";

export interface LlmProvider {
  runTurn(prompt: string): Promise<AgentTurnResult>;
  // A single stateless request with NO tools offered. Used by /check and /review: small local
  // models otherwise wander into tool calls instead of giving the verdict.
  check(prompt: string): Promise<AgentTurnResult>;
  /** Add a finished exchange (a /check or /review and its verdict) to the chat, so a follow-up question knows about it. */
  remember(user: string, assistant: string): void;
  clear(): void;
  /** The model each request names. /model can change it; the conversation stays. */
  model: string;
  /** Quick (thinking off, short answers) or Deep (thinking on, more room). */
  mode: Mode;
  /** Asked before every side-effecting tool call (write_file, run_shell). Unset means deny. */
  confirmTool?: ConfirmTool | undefined;
}

export type AnthropicProviderArgs = {
  apiKey: string;
  model: string;
  cwd: string;
  baseURL?: string;
  disableThinking?: boolean;
  mode?: Mode;
  /** The server is the local Ollama: never send ANTHROPIC_AUTH_TOKEN, explain a refused connection. */
  local?: boolean;
  confirmTool?: ConfirmTool;
  maxRetries?: number;
};

// Claude model ids as "claude-<family>-<major>[-<minor>][-<date>]" (claude-sonnet-5-5,
// claude-opus-4-1-20250805). Older ids such as claude-3-5-haiku-20241022 and any non-Claude name
// (a local Ollama model) give undefined.
function claudeVersion(model: string): { family: string; version: number } | undefined {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model.trim().toLowerCase());
  if (!m) return undefined;
  return { family: m[1]!, version: Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0) };
}

/**
 * Whether a check may send temperature 0. The SDK sends anthropic-version 2023-06-01, where
 * Claude 4.7 and later models accept only temperature 1 and Claude 4.6 with thinking only 1, and
 * any other value is a 400 error; Fable and Mythos models take none at all. Those models get the
 * default. Older Claude models and every non-Claude model (local Ollama) keep temperature 0.
 * Source: https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration#sampling-parameters
 * (checked 2026-12-21).
 */
export function claudeTakesTemperatureZero(model: string): boolean {
  const name = model.trim().toLowerCase();
  if (/^claude-(fable|mythos)\b/.test(name)) return false;
  const v = claudeVersion(name);
  return !v || v.version < 4.6;
}

/**
 * The thinking value that turns thinking off in Quick mode for a hosted Claude model, or
 * undefined to send none. Claude Sonnet 5.5 takes "between_tools" ("disabled" is a 400 error);
 * Claude Haiku 5.5, Opus 5, Sonnet 5 and the 4.5-4.8 models with thinking on by default take
 * "disabled"; Claude Opus 5.5, Fable and Mythos always think and take neither. Older models do
 * not think unless asked, so they get nothing.
 * Source: https://platform.claude.com/docs/en/build-with-claude/thinking/turn-off and the model
 * pages under https://platform.claude.com/docs/en/models/ (checked 2026-12-21).
 */
export function claudeQuickThinking(model: string): "disabled" | "between_tools" | undefined {
  const v = claudeVersion(model);
  if (!v) return undefined;
  if (v.family === "sonnet" && v.version === 5.5) return "between_tools";
  if (v.family === "opus" && v.version >= 5.5) return undefined;
  if (v.family === "haiku" && v.version === 5.5) return "disabled";
  if (v.version === 5 && (v.family === "opus" || v.family === "sonnet")) return "disabled";
  if (v.version >= 4.6 && v.version < 5) return "disabled";
  return undefined;
}

export class AnthropicProvider implements LlmProvider {
  confirmTool: ConfirmTool | undefined;
  mode: Mode;
  private readonly client: Anthropic;
  // Not readonly: /model switches it within the provider, keeping the conversation.
  model: string;
  private readonly cwd: string;
  private readonly baseURL: string;
  private readonly local: boolean;
  private readonly messages: MessageParam[] = [];
  private readonly disableThinking: boolean;

  // baseURL lets the same Messages-API client talk to a local Ollama server (which serves /v1/messages).
  // disableThinking: small local "thinking" models (Qwen3.5) otherwise spend the whole token budget
  // on hidden reasoning and return no answer; Ollama honors thinking: {type: "disabled"}.
  constructor(args: AnthropicProviderArgs) {
    this.baseURL = args.baseURL || ANTHROPIC_DEFAULT_BASE_URL;
    this.local = args.local ?? false;
    // authToken: null stops the SDK from reading ANTHROPIC_AUTH_TOKEN and sending it as a Bearer
    // header (to Ollama or anyone else). Ember always authenticates with apiKey.
    this.client = new Anthropic({
      apiKey: args.apiKey,
      authToken: null,
      baseURL: this.baseURL,
      ...(args.maxRetries !== undefined ? { maxRetries: args.maxRetries } : {}),
    });
    this.model = args.model;
    this.cwd = args.cwd;
    this.confirmTool = args.confirmTool;
    this.disableThinking = args.disableThinking ?? false;
    this.mode = args.mode ?? "quick";
  }

  // Quick: thinking off (where the model allows it) and 2048 tokens. Deep: the model may think,
  // with room for it. A local model gets "disabled"; a hosted Claude model gets the value its
  // documentation names, or nothing when thinking cannot be turned off or is already off.
  private extra(): { max_tokens: number; thinking?: { type: "disabled" } } {
    const off = this.mode !== "quick" ? undefined : this.disableThinking ? "disabled" : claudeQuickThinking(this.model);
    // The SDK's types predate "between_tools"; the API takes it for Claude Sonnet 5.5.
    const thinking = off ? { thinking: { type: off } as { type: "disabled" } } : {};
    return { max_tokens: maxTokensFor(this.mode), ...thinking };
  }

  clear(): void {
    this.messages.length = 0;
  }

  remember(user: string, assistant: string): void {
    this.messages.push({ role: "user", content: user }, { role: "assistant", content: cleanReply(assistant) || NO_ANSWER });
  }

  // "Connection error." alone does not tell the user that Ollama is simply not running.
  private explain(error: unknown): unknown {
    if (this.local && error instanceof APIConnectionError && !(error instanceof APIConnectionTimeoutError)) {
      return new Error(
        `Can't reach Ollama at ${this.baseURL}. Start Ollama (${OLLAMA_DOWNLOAD_URL}) or run with --setup.`,
      );
    }
    return error;
  }

  private async create(
    params: Parameters<Anthropic["messages"]["create"]>[0] & { stream?: false },
  ): Promise<Anthropic.Messages.Message> {
    try {
      return (await this.client.messages.create(params)) as Anthropic.Messages.Message;
    } catch (error) {
      throw this.explain(error);
    }
  }

  async check(prompt: string): Promise<AgentTurnResult> {
    const response = await this.create({
      model: this.model,
      ...(claudeTakesTemperatureZero(this.model) ? { temperature: 0 } : {}),
      ...this.extra(),
      system: CHECK_SYSTEM_PROMPT,
      messages: [{ role: "user", content: prompt }],
    });
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    return { text: stripThinking(text) };
  }

  async runTurn(prompt: string): Promise<AgentTurnResult> {
    this.messages.push({
      role: "user",
      content: prompt,
    });

    let assistantText = "";

    for (let i = 0; i < 8; i += 1) {
      const response = await this.create({
        model: this.model,
        ...this.extra(),
        system: SYSTEM_PROMPT,
        messages: this.messages,
        tools: toolDefinitions,
      });

      // <think> text that leaked into the answer is dropped before it is stored or shown, so it
      // never builds up in the conversation (a small model copies what it sees in its history).
      const content = cleanAnthropicContent(response.content);
      this.messages.push({
        role: "assistant",
        content,
      });

      const textBlocks = content.filter(
        (block): block is Anthropic.Messages.TextBlock => block.type === "text" && block.text !== NO_ANSWER,
      );
      if (textBlocks.length > 0) {
        assistantText = textBlocks.map((block) => block.text).join("\n");
      }

      const toolUses = content.filter((block) => block.type === "tool_use");
      if (toolUses.length === 0) {
        return { text: assistantText };
      }

      const toolResults: ToolResultBlockParam[] = [];
      for (const toolUse of toolUses) {
        const input = isRecord(toolUse.input) ? toolUse.input : {};
        const result = await executeTool(toolUse.name, input, this.cwd, this.confirmTool);
        const toolResult: ToolResultBlockParam = {
          type: "tool_result",
          tool_use_id: toolUse.id,
          content: result.content,
        };
        if (result.isError !== undefined) {
          toolResult.is_error = result.isError;
        }
        toolResults.push(toolResult);
      }

      this.messages.push({
        role: "user",
        content: toolResults,
      });
    }

    return {
      text: assistantText || "Stopped after reaching the tool iteration limit.",
      limitReached: true,
    };
  }
}

type GeminiContent = {
  role: "user" | "model";
  parts: Array<Record<string, unknown>>;
};

export class GeminiProvider implements LlmProvider {
  confirmTool: ConfirmTool | undefined;
  // Kept for the header; Gemini requests are the same in both modes.
  mode: Mode = "quick";
  private readonly client: GoogleGenAI;
  // Not readonly: /model switches it within the provider, keeping the conversation.
  model: string;
  private readonly cwd: string;
  private readonly contents: GeminiContent[] = [];

  constructor(args: { apiKey: string; model: string; cwd: string; baseURL?: string; confirmTool?: ConfirmTool; mode?: Mode }) {
    this.mode = args.mode ?? "quick";
    this.client = new GoogleGenAI({
      apiKey: args.apiKey,
      httpOptions: { baseUrl: args.baseURL || GEMINI_DEFAULT_BASE_URL },
    });
    this.model = args.model;
    this.cwd = args.cwd;
    this.confirmTool = args.confirmTool;
  }

  clear(): void {
    this.contents.length = 0;
  }

  remember(user: string, assistant: string): void {
    this.contents.push({ role: "user", parts: [{ text: user }] }, { role: "model", parts: [{ text: cleanReply(assistant) || NO_ANSWER }] });
  }

  async check(prompt: string): Promise<AgentTurnResult> {
    const response = await this.client.models.generateContent({
      model: this.model,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: { systemInstruction: CHECK_SYSTEM_PROMPT, temperature: 0 },
    });
    return { text: stripThinking(response.text ?? "") };
  }

  async runTurn(prompt: string): Promise<AgentTurnResult> {
    this.contents.push({
      role: "user",
      parts: [{ text: prompt }],
    });

    let assistantText = "";

    for (let i = 0; i < 8; i += 1) {
      const response = await this.client.models.generateContent({
        model: this.model,
        contents: this.contents,
        config: {
          systemInstruction: SYSTEM_PROMPT,
          tools: [
            {
              functionDeclarations: toolDefinitions.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parametersJsonSchema: tool.input_schema,
              })),
            },
          ],
          toolConfig: {
            functionCallingConfig: {
              mode: FunctionCallingConfigMode.AUTO,
            },
          },
        },
      });

      const candidate = response.candidates?.[0];
      const parts = ((candidate?.content?.parts ?? []) as Array<Record<string, unknown>>)
        .map((part) => (typeof part.text === "string" ? { ...part, text: cleanReply(part.text) } : part))
        .filter((part) => part.text !== "" || part.functionCall !== undefined);
      this.contents.push({
        role: "model",
        parts,
      });

      const textParts = parts
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .filter((text) => text.length > 0);
      if (textParts.length > 0) {
        assistantText = textParts.join("\n");
      }

      const functionCalls = parts
        .map((part) => part.functionCall)
        .filter((call): call is { id?: string; name?: string; args?: unknown } => typeof call === "object" && call !== null);

      if (functionCalls.length === 0) {
        return { text: assistantText };
      }

      const functionResponses: Array<Record<string, unknown>> = [];

      for (const functionCall of functionCalls) {
        const name = typeof functionCall.name === "string" ? functionCall.name : "";
        const callId = typeof functionCall.id === "string" ? functionCall.id : name;
        const input = isRecord(functionCall.args) ? functionCall.args : {};
        const result = await executeTool(name, input, this.cwd, this.confirmTool);
        functionResponses.push({
          functionResponse: {
            name,
            id: callId,
            response: result.isError ? { error: result.content } : { content: result.content, isError: false },
          },
        });
      }

      this.contents.push({
        role: "user",
        parts: functionResponses,
      });
    }

    return {
      text: assistantText || "Stopped after reaching the tool iteration limit.",
      limitReached: true,
    };
  }
}

type OpenAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

// reasoning_content (Kimi, DeepSeek, Qwen) and reasoning_details (OpenRouter) are kept on the
// assistant message and sent back as received: Kimi K3 and DeepSeek in thinking mode refuse a tool
// conversation without them. Servers that never send them (OpenAI, Groq) never get them back.
type OpenAIReasoning = { reasoning_content?: string; reasoning_details?: unknown[] };

type OpenAIMessage =
  | { role: "system" | "user"; content: string }
  | ({ role: "assistant"; content: string | null; tool_calls?: OpenAIToolCall[] } & OpenAIReasoning)
  | { role: "tool"; tool_call_id: string; content: string };

type OpenAIChatResponse = {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: OpenAIToolCall[] } & OpenAIReasoning }>;
};

const OPENAI_DEFAULT_TIMEOUT_MS = 120_000;

// Talks to any server that implements the OpenAI Chat Completions API: OpenAI itself, OpenRouter,
// Groq, LM Studio, vLLM, Ollama's /v1. Plain fetch, no SDK dependency.
export const OPENAI_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const CHECK_MAX_TOKENS = 2048;
// Reasoning models count their hidden reasoning in max_completion_tokens, so they get more room.
const CHECK_MAX_COMPLETION_TOKENS = 8192;

export class OpenAIProvider implements LlmProvider {
  confirmTool: ConfirmTool | undefined;
  mode: Mode;
  private readonly apiKey: string;
  // Not readonly: /model switches it within the provider, keeping the conversation.
  model: string;
  private readonly cwd: string;
  private readonly baseURL: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly reasoningEffort: string | undefined;
  private readonly quickBody: Readonly<Record<string, unknown>>;
  private readonly fetchImpl: typeof fetch;
  private readonly messages: OpenAIMessage[] = [];

  constructor(args: {
    apiKey: string;
    model: string;
    cwd: string;
    baseURL: string;
    timeoutMs?: number;
    reasoningEffort?: string;
    confirmTool?: ConfirmTool;
    maxResponseBytes?: number;
    mode?: Mode;
    /** Tests pass a fake; defaults to the global fetch. */
    fetchImpl?: typeof fetch;
  }) {
    this.apiKey = args.apiKey;
    this.model = args.model;
    this.cwd = args.cwd;
    this.baseURL = args.baseURL.replace(/\/+$/, "");
    this.timeoutMs = args.timeoutMs ?? OPENAI_DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = args.maxResponseBytes ?? OPENAI_MAX_RESPONSE_BYTES;
    this.confirmTool = args.confirmTool;
    this.reasoningEffort = args.reasoningEffort || undefined;
    this.mode = args.mode ?? "quick";
    this.fetchImpl = args.fetchImpl ?? fetch;
    // A preset server's documented Quick-mode switch (thinking off), matched on its address.
    this.quickBody = presetForBaseURL(this.baseURL)?.quickBody ?? {};
  }

  // Deep drops reasoning_effort "none" (the fast default for servers on this computer), so a
  // thinking model reasons before it answers. Any other effort the user set is kept.
  // Quick also adds the preset's thinking-off switch (DeepSeek, Qwen on Model Studio).
  private extra(): Record<string, unknown> {
    const quick = this.mode === "quick" ? this.quickBody : {};
    const effort = this.reasoningEffort;
    if (!effort || (this.mode === "deep" && effort.toLowerCase() === "none")) return { ...quick };
    return { ...quick, reasoning_effort: effort };
  }

  /**
   * Chat turns on a server on this computer (Ollama /v1, LM Studio, vLLM): a small model can loop
   * on one line until it runs out of tokens. Ollama's OpenAI-compatible endpoint ignores its own
   * `options` (repeat_penalty, num_predict), so the standard fields it does map are sent instead:
   * a mild frequency_penalty and max_tokens at the mode's limit (Ollama's num_predict). Hosted
   * servers, /check and /review get none of this, so verdicts and scores are unchanged.
   */
  localChatLimits(): Record<string, unknown> {
    if (!isLoopbackUrl(this.baseURL)) return {};
    return { frequency_penalty: LOCAL_CHAT_FREQUENCY_PENALTY, max_tokens: maxTokensFor(this.mode) };
  }

  clear(): void {
    this.messages.length = 0;
  }

  remember(user: string, assistant: string): void {
    this.messages.push({ role: "user", content: user }, { role: "assistant", content: cleanReply(assistant) || NO_ANSWER });
  }

  async check(prompt: string): Promise<AgentTurnResult> {
    const body: Record<string, unknown> = {
      model: this.model,
      temperature: 0,
      max_tokens: this.mode === "deep" ? CHECK_MAX_COMPLETION_TOKENS : CHECK_MAX_TOKENS,
      ...this.extra(),
      messages: [
        { role: "system", content: CHECK_SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
    };
    let response: OpenAIChatResponse | undefined;
    for (let attempt = 0; response === undefined; attempt += 1) {
      try {
        response = await this.post(body);
      } catch (error) {
        if (attempt >= 2 || !(error instanceof OpenAIHttpError) || error.status !== 400) throw error;
        // OpenAI reasoning models (gpt-6.2-sol) reject any temperature but the default, and want
        // max_completion_tokens instead of max_tokens. Adjust and retry rather than fail the check.
        if ("temperature" in body && /temperature/i.test(error.body)) {
          delete body.temperature;
        } else if ("max_tokens" in body && /max_tokens/i.test(error.body)) {
          delete body.max_tokens;
          body.max_completion_tokens = CHECK_MAX_COMPLETION_TOKENS;
        } else {
          throw error;
        }
      }
    }
    return { text: stripThinking(response.choices?.[0]?.message?.content ?? "") };
  }

  async runTurn(prompt: string): Promise<AgentTurnResult> {
    this.messages.push({ role: "user", content: prompt });

    const tools = toolDefinitions.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
    }));

    let assistantText = "";

    for (let i = 0; i < 8; i += 1) {
      const response = await this.post({
        model: this.model,
        ...this.extra(),
        ...this.localChatLimits(),
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...this.messages],
        tools,
      });

      const message = response.choices?.[0]?.message ?? {};
      const content = typeof message.content === "string" ? cleanReply(message.content) || null : null;
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

      this.messages.push({
        role: "assistant",
        // An assistant turn with neither text nor tool calls is refused by some servers.
        content: content ?? (toolCalls.length > 0 ? null : NO_ANSWER),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(typeof message.reasoning_content === "string" ? { reasoning_content: message.reasoning_content } : {}),
        ...(Array.isArray(message.reasoning_details) ? { reasoning_details: message.reasoning_details } : {}),
      });

      if (content && content.length > 0) {
        assistantText = content;
      }

      if (toolCalls.length === 0) {
        return { text: assistantText };
      }

      for (const call of toolCalls) {
        const result = await this.runToolCall(call);
        this.messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }

    return {
      text: assistantText || "Stopped after reaching the tool iteration limit.",
      limitReached: true,
    };
  }

  private async runToolCall(call: OpenAIToolCall): Promise<string> {
    const name = call.function?.name ?? "";
    let input: unknown;
    const rawArgs = call.function?.arguments ?? "";
    try {
      input = rawArgs.trim() === "" ? {} : JSON.parse(rawArgs);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `Error: tool arguments for ${name} are not valid JSON (${reason})`;
    }
    if (!isRecord(input)) {
      return `Error: tool arguments for ${name} must be a JSON object`;
    }

    const result = await executeTool(name, input, this.cwd, this.confirmTool);
    return result.isError ? `Error: ${result.content}` : result.content;
  }

  private async post(body: Record<string, unknown>): Promise<OpenAIChatResponse> {
    const url = `${this.baseURL}/chat/completions`;
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await readCapped(res, this.maxResponseBytes);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new Error(`OpenAI-compatible server at ${url} sent more than ${this.maxResponseBytes} bytes; stopped reading`);
      }
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new Error(`OpenAI-compatible request to ${url} timed out after ${this.timeoutMs} ms`);
      }
      // fetch's own message can quote the request headers, key included.
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`OpenAI-compatible request to ${url} failed: ${this.redact(reason)}`);
    }

    if (!res.ok) {
      throw new OpenAIHttpError(res.status, url, this.redact(text));
    }
    try {
      return JSON.parse(text) as OpenAIChatResponse;
    } catch {
      throw new Error(`OpenAI-compatible server at ${url} returned invalid JSON: ${shorten(this.redact(text))}`);
    }
  }

  // Never let the key leak into an error message, even if a server echoes it back.
  private redact(text: string): string {
    return redactSecret(text, this.apiKey);
  }
}

class ResponseTooLargeError extends Error {}

/** Read a response body as text, giving up once it passes maxBytes. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class OpenAIHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, url: string, body: string) {
    super(`OpenAI-compatible request to ${url} failed with HTTP ${status}: ${shorten(body) || "(empty body)"}`);
    this.name = "OpenAIHttpError";
    this.status = status;
    this.body = body;
  }
}

function shorten(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/** frequency_penalty for chat on a server on this computer (see OpenAIProvider.localChatLimits). */
export const LOCAL_CHAT_FREQUENCY_PENALTY = 0.3;

/** A server on this computer: localhost, 127.x or ::1. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "::1" || /^127\./.test(host);
  } catch {
    return false;
  }
}

/** Stored in the chat history for a reply that had nothing left once <think> text was dropped. */
export const NO_ANSWER = "(no answer)";

/**
 * A Messages-API reply as it is stored and shown: text blocks without <think> text or runaway
 * repetition, empty text blocks dropped (servers refuse them), tool calls and thinking blocks kept.
 * A reply with nothing left keeps one short placeholder, since an empty assistant turn is refused.
 */
export function cleanAnthropicContent(content: Anthropic.Messages.ContentBlock[]): Anthropic.Messages.ContentBlock[] {
  const out = content
    .map((block) => (block.type === "text" ? { ...block, text: cleanReply(block.text) } : block))
    .filter((block) => block.type !== "text" || block.text !== "");
  if (out.length === 0) return [{ type: "text", text: NO_ANSWER, citations: null }];
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

