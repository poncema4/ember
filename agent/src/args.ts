// Command-line flags for `npm run dev -- ...`. Kept apart from index.ts so they can be tested.

import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { PROVIDERS } from "./config.js";

export type ParsedArgs = {
  cwd: string;
  provider?: (typeof PROVIDERS)[number];
  model?: string;
  prompt?: string;
  showHelp: boolean;
  showTools: boolean;
  forceSetup: boolean;
  /** --allow-tools: let a one-shot prompt or a script run write_file / run_shell without asking. */
  allowTools: boolean;
  /** --deep: start in Deep mode (thinking on, slower, more careful). */
  deep: boolean;
  /** --move-keys: move API keys an older version saved in agent/.env to the per-user keys file. */
  moveKeys: boolean;
};

/** The value after a flag. A missing value, or another flag in its place, is an error. */
function valueOf(argv: string[], i: number, flag: string): string {
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("--") || next.trim() === "") {
    throw new Error(`${flag} needs a value`);
  }
  return next;
}

export function parseArgs(argv: string[], defaultCwd = process.cwd()): ParsedArgs {
  let cwd = defaultCwd;
  let provider: (typeof PROVIDERS)[number] | undefined;
  let model: string | undefined;
  const promptParts: string[] = [];
  let showHelp = false;
  let showTools = false;
  let forceSetup = false;
  let allowTools = false;
  let deep = false;
  let moveKeys = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--help") {
      showHelp = true;
      continue;
    }
    if (arg === "--setup") {
      forceSetup = true;
      continue;
    }
    if (arg === "--tools") {
      showTools = true;
      continue;
    }
    if (arg === "--move-keys") {
      moveKeys = true;
      continue;
    }
    if (arg === "--deep") {
      deep = true;
      continue;
    }
    if (arg === "--allow-tools") {
      allowTools = true;
      continue;
    }
    if (arg === "--cwd") {
      cwd = path.resolve(valueOf(argv, i, "--cwd"));
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        throw new Error(`--cwd folder does not exist: ${cwd}`);
      }
      i += 1;
      continue;
    }
    if (arg === "--provider") {
      const next = valueOf(argv, i, "--provider");
      const match = PROVIDERS.find((p) => p === next);
      if (match === undefined) {
        throw new Error(`--provider must be one of ${PROVIDERS.join(", ")} (got ${JSON.stringify(next)})`);
      }
      provider = match;
      i += 1;
      continue;
    }
    if (arg === "--model") {
      model = valueOf(argv, i, "--model");
      i += 1;
      continue;
    }
    promptParts.push(arg);
  }

  const parsed: ParsedArgs = { cwd, showHelp, showTools, forceSetup, allowTools, deep, moveKeys };
  if (provider !== undefined) {
    parsed.provider = provider;
  }
  if (model !== undefined) {
    parsed.model = model;
  }
  if (promptParts.length > 0) {
    parsed.prompt = promptParts.join(" ");
  }
  return parsed;
}

/** --allow-tools on the command line, or EMBER_ALLOW_TOOLS=1 in the environment. */
export function toolsPreApproved(args: Pick<ParsedArgs, "allowTools">, env: NodeJS.ProcessEnv = process.env): boolean {
  return args.allowTools || env.EMBER_ALLOW_TOOLS?.trim() === "1";
}
