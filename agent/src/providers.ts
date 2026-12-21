import Anthropic, { APIConnectionError, APIConnectionTimeoutError } from "@anthropic-ai/sdk";
import type { MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { GoogleGenAI, FunctionCallingConfigMode } from "@google/genai";

import { maxTokensFor, type Mode } from "./mode.js";
import { presetForBaseURL } from "./presets.js";
import { redactSecret } from "./sanitize.js";
import { executeTool, toolDefinitions, type ConfirmTool } from "./tools.js";

// Every SDK client gets its server address explicitly, so ANTHROPIC_BASE_URL or
// GOOGLE_GEMINI_BASE_URL in the environment can never redirect a key somewhere else.
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/";
const OLLAMA_DOWNLOAD_URL = "https://ollama.com/download";

export type AgentTurnResult = {
  text: string;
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
  clear(): void;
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

export class AnthropicProvider implements LlmProvider {
  confirmTool: ConfirmTool | undefined;
  mode: Mode;
  private readonly client: Anthropic;
  private readonly model: string;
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

  // Quick: thinking off (when asked for) and 2048 tokens. Deep: the model may think, with room for it.
  private extra(): { max_tokens: number; thinking?: { type: "disabled" } } {
    const thinkingOff = this.disableThinking && this.mode === "quick";
    return { max_tokens: maxTokensFor(this.mode), ...(thinkingOff ? { thinking: { type: "disabled" as const } } : {}) };
  }

  clear(): void {
    this.messages.length = 0;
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
      temperature: 0,
      ...this.extra(),
      system: CHECK_SYSTEM_PROMPT,
      messages: [{ role: "user", content: prompt }],
    });
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    return { text };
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

      this.messages.push({
        role: "assistant",
        content: response.content,
      });

      const textBlocks = response.content.filter((block) => block.type === "text");
      if (textBlocks.length > 0) {
        assistantText = textBlocks.map((block) => block.text).join("\n");
      }

      const toolUses = response.content.filter((block) => block.type === "tool_use");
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
  private readonly model: string;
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

  async check(prompt: string): Promise<AgentTurnResult> {
    const response = await this.client.models.generateContent({
      model: this.model,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: { systemInstruction: CHECK_SYSTEM_PROMPT, temperature: 0 },
    });
    return { text: response.text ?? "" };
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
      const parts = (candidate?.content?.parts ?? []) as Array<Record<string, unknown>>;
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
        return { text: assistantText || response.text || "" };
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
  private readonly model: string;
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

  clear(): void {
    this.messages.length = 0;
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
        // OpenAI reasoning models (gpt-5-mini) reject any temperature but the default, and want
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
    return { text: response.choices?.[0]?.message?.content ?? "" };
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
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...this.messages],
        tools,
      });

      const message = response.choices?.[0]?.message ?? {};
      const content = typeof message.content === "string" ? message.content : null;
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

      this.messages.push({
        role: "assistant",
        content,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

