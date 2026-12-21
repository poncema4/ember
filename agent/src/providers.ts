import Anthropic from "@anthropic-ai/sdk";
import type { MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { GoogleGenAI, FunctionCallingConfigMode } from "@google/genai";

import { toolDefinitions, toolHandlers } from "./tools.js";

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
}

export class AnthropicProvider implements LlmProvider {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly cwd: string;
  private readonly messages: MessageParam[] = [];
  private readonly extra: { thinking?: { type: "disabled" } };

  // baseURL lets the same Messages-API client talk to a local Ollama server (which serves /v1/messages).
  // disableThinking: small local "thinking" models (Qwen3.5) otherwise spend the whole token budget
  // on hidden reasoning and return no answer; Ollama honors thinking: {type: "disabled"}.
  constructor(args: { apiKey: string; model: string; cwd: string; baseURL?: string; disableThinking?: boolean }) {
    this.client = new Anthropic({ apiKey: args.apiKey, ...(args.baseURL ? { baseURL: args.baseURL } : {}) });
    this.model = args.model;
    this.cwd = args.cwd;
    this.extra = args.disableThinking ? { thinking: { type: "disabled" } } : {};
  }

  clear(): void {
    this.messages.length = 0;
  }

  async check(prompt: string): Promise<AgentTurnResult> {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 2048,
      temperature: 0,
      ...this.extra,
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
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: 2048,
        ...this.extra,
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
        const handler = toolHandlers[toolUse.name];
        if (!handler) {
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            is_error: true,
            content: `Unknown tool: ${toolUse.name}`,
          });
          continue;
        }

        try {
          const result = await handler(toolUse.input as Record<string, unknown>, this.cwd);
          const toolResult: ToolResultBlockParam = {
            type: "tool_result",
            tool_use_id: toolUse.id,
            content: result.content,
          };
          if (result.isError !== undefined) {
            toolResult.is_error = result.isError;
          }
          toolResults.push(toolResult);
        } catch (error) {
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            is_error: true,
            content: error instanceof Error ? error.message : String(error),
          });
        }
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
  private readonly client: GoogleGenAI;
  private readonly model: string;
  private readonly cwd: string;
  private readonly contents: GeminiContent[] = [];

  constructor(args: { apiKey: string; model: string; cwd: string }) {
    this.client = new GoogleGenAI({ apiKey: args.apiKey });
    this.model = args.model;
    this.cwd = args.cwd;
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
        const handler = toolHandlers[name];

        if (!handler) {
          functionResponses.push({
            functionResponse: {
              name,
              id: callId,
              response: {
                error: `Unknown tool: ${name}`,
              },
            },
          });
          continue;
        }

        try {
          const input = isRecord(functionCall.args) ? functionCall.args : {};
          const result = await handler(input, this.cwd);
          functionResponses.push({
            functionResponse: {
              name,
              id: callId,
              response: {
                content: result.content,
                isError: result.isError ?? false,
              },
            },
          });
        } catch (error) {
          functionResponses.push({
            functionResponse: {
              name,
              id: callId,
              response: {
                error: error instanceof Error ? error.message : String(error),
              },
            },
          });
        }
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

type OpenAIMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type OpenAIChatResponse = {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: OpenAIToolCall[] } }>;
};

const OPENAI_DEFAULT_TIMEOUT_MS = 120_000;

// Talks to any server that implements the OpenAI Chat Completions API: OpenAI itself, OpenRouter,
// Groq, LM Studio, vLLM, Ollama's /v1. Plain fetch, no SDK dependency.
export class OpenAIProvider implements LlmProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly cwd: string;
  private readonly baseURL: string;
  private readonly timeoutMs: number;
  private readonly extra: { reasoning_effort?: string };
  private readonly messages: OpenAIMessage[] = [];

  constructor(args: { apiKey: string; model: string; cwd: string; baseURL: string; timeoutMs?: number; reasoningEffort?: string }) {
    this.apiKey = args.apiKey;
    this.model = args.model;
    this.cwd = args.cwd;
    this.baseURL = args.baseURL.replace(/\/+$/, "");
    this.timeoutMs = args.timeoutMs ?? OPENAI_DEFAULT_TIMEOUT_MS;
    this.extra = args.reasoningEffort ? { reasoning_effort: args.reasoningEffort } : {};
  }

  clear(): void {
    this.messages.length = 0;
  }

  async check(prompt: string): Promise<AgentTurnResult> {
    const body: Record<string, unknown> = {
      model: this.model,
      temperature: 0,
      ...this.extra,
      messages: [
        { role: "system", content: CHECK_SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
    };
    let response: OpenAIChatResponse;
    try {
      response = await this.post(body);
    } catch (error) {
      // Some models (OpenAI reasoning models such as gpt-5-mini) reject any temperature other than
      // the default. Retry once without it rather than failing the check.
      if (!(error instanceof OpenAIHttpError) || error.status !== 400 || !/temperature/i.test(error.body)) {
        throw error;
      }
      delete body.temperature;
      response = await this.post(body);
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
        ...this.extra,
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
    const handler = toolHandlers[name];
    if (!handler) {
      return `Error: Unknown tool: ${name}`;
    }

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

    try {
      const result = await handler(input, this.cwd);
      return result.isError ? `Error: ${result.content}` : result.content;
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private async post(body: Record<string, unknown>): Promise<OpenAIChatResponse> {
    const url = `${this.baseURL}/chat/completions`;
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new Error(`OpenAI-compatible request to ${url} timed out after ${this.timeoutMs} ms`);
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`OpenAI-compatible request to ${url} failed: ${reason}`);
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
    return this.apiKey.length >= 4 ? text.split(this.apiKey).join("[redacted]") : text;
  }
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

