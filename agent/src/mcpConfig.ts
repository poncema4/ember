// /check-config: turn an MCP config or a tools JSON file into one /check input per tool (or per
// server), so every tool description gets its own agent-security verdict.

import { redactArgs, redactText } from "./redact.js";

export type ConfigItem = { kind: "tool" | "server"; name: string; text: string };

export const MAX_CONFIG_ITEMS = 25;

export const CONFIG_SHAPES =
  "a JSON array of tools, {\"tools\": [...]}, a tools/list reply {\"result\": {\"tools\": [...]}}, " +
  "a single tool {\"name\", \"description\"}, or an MCP client config with \"mcpServers\" (or \"servers\")";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function toolItem(raw: unknown, where: string): ConfigItem {
  if (!isObj(raw)) throw new Error(`${where} is not an object.`);
  const name = raw.name;
  const description = raw.description;
  if (typeof name !== "string" || !name.trim()) throw new Error(`${where} has no "name" string.`);
  if (typeof description !== "string") throw new Error(`${where} (${name}) has no "description" string.`);
  const lines = [`MCP tool: ${name}. Description: ${description}`];
  const schema = raw.inputSchema ?? raw.input_schema ?? raw.parameters;
  if (isObj(schema) && isObj(schema.properties)) {
    for (const [param, spec] of Object.entries(schema.properties)) {
      if (isObj(spec) && typeof spec.description === "string" && spec.description.trim()) {
        lines.push(`Parameter ${param}: ${spec.description}`);
      }
    }
  }
  return { kind: "tool", name, text: lines.join("\n") };
}

function toolList(list: unknown, where: string): ConfigItem[] {
  if (!Array.isArray(list)) throw new Error(`${where} is not an array.`);
  return list.map((t, i) => toolItem(t, `${where}[${i}]`));
}

// A server entry is checked as its launch line, with credentials in the arguments and URL
// redacted, plus the names (never the values) of its environment variables, so a key in the
// config is not sent to the model.
function serverItems(servers: unknown, key: string): ConfigItem[] {
  if (!isObj(servers)) throw new Error(`"${key}" is not an object of servers.`);
  const items: ConfigItem[] = [];
  for (const [name, spec] of Object.entries(servers)) {
    if (!isObj(spec)) throw new Error(`Server "${name}" is not an object.`);
    const parts = [`MCP server config: ${name}.`];
    if (spec.command !== undefined) {
      if (typeof spec.command !== "string") throw new Error(`Server "${name}" has a "command" that is not a string.`);
      const args = spec.args === undefined ? [] : spec.args;
      if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
        throw new Error(`Server "${name}" has "args" that are not a list of strings.`);
      }
      parts.push(`Command: ${[redactText(spec.command), ...redactArgs(args)].join(" ")}`);
    }
    if (typeof spec.url === "string") parts.push(`URL: ${redactText(spec.url)}`);
    if (spec.command === undefined && typeof spec.url !== "string") {
      throw new Error(`Server "${name}" has neither a "command" nor a "url".`);
    }
    if (isObj(spec.env) && Object.keys(spec.env).length) {
      parts.push(`Environment variables set (values not shown): ${Object.keys(spec.env).join(", ")}`);
    }
    items.push({ kind: "server", name, text: parts.join("\n") });
    if (spec.tools !== undefined) items.push(...toolList(spec.tools, `Server "${name}" tools`));
  }
  return items;
}

/** Parse the file's text. Throws a clear error for invalid JSON or a shape it does not know. */
export function parseToolsConfig(text: string): ConfigItem[] {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ""));
  } catch (error) {
    throw new Error(`Not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  let items: ConfigItem[];
  if (Array.isArray(data)) items = toolList(data, "Tool");
  else if (!isObj(data)) throw new Error(`Unknown config shape. Expected ${CONFIG_SHAPES}.`);
  else if (data.mcpServers !== undefined) items = serverItems(data.mcpServers, "mcpServers");
  else if (data.servers !== undefined) items = serverItems(data.servers, "servers");
  else if (data.tools !== undefined) items = toolList(data.tools, "tools");
  else if (isObj(data.result) && data.result.tools !== undefined) items = toolList(data.result.tools, "result.tools");
  else if (typeof data.name === "string" && "description" in data) items = [toolItem(data, "The tool")];
  else throw new Error(`Unknown config shape. Expected ${CONFIG_SHAPES}.`);
  if (items.length === 0) throw new Error("The config lists no tools or servers.");
  return items;
}
