import pc from "picocolors";

import { CodingAgent } from "./agent.js";
import { parseArgs, toolsPreApproved } from "./args.js";
import { loadConfig } from "./config.js";
import { detectDevice } from "./device.js";
import { resolveMode } from "./mode.js";
import { listModelsFor } from "./modelList.js";
import { stripControl } from "./sanitize.js";
import {
  applySetupResult,
  decideStartup,
  defaultEnvPath,
  NOT_CONFIGURED_MESSAGE,
  SETUP_NEEDS_TERMINAL_MESSAGE,
} from "./setupLogic.js";
import { toolDefinitions } from "./tools.js";

function printHelp(): void {
  process.stdout.write(`Ember agent\n\n`);
  process.stdout.write(`Usage:\n`);
  process.stdout.write(`  npm run dev\n`);
  process.stdout.write(`  npm run dev -- "summarize this project"\n`);
  process.stdout.write(`  npm run dev -- --model qwen3.5:2b      (local Ollama, the default)\n`);
  process.stdout.write(`  npm run dev -- --provider gemini --model gemini-helium\n`);
  process.stdout.write(`  npm run dev -- --provider openai --model gpt-6.2-sol\n`);
  process.stdout.write(`  npm run dev -- --setup                 (pick a provider and model again)\n`);
  process.stdout.write(`    (any OpenAI-compatible server: set OPENAI_BASE_URL, e.g. OpenRouter, Groq, LM Studio, vLLM)\n\n`);
  process.stdout.write(`Flags:\n`);
  process.stdout.write(`  --help   Show this help text\n`);
  process.stdout.write(`  --tools  List available local tools\n`);
  process.stdout.write(`  --cwd    Set the workspace root\n`);
  process.stdout.write(`  --provider  local (default, Ollama on this machine), openai, anthropic or gemini\n`);
  process.stdout.write(`  --model  Override the model for the chosen provider\n`);
  process.stdout.write(`  --setup  Run the first-run setup again (choose a provider, key and model)\n`);
  process.stdout.write(`  --deep   Deep mode: the model thinks before answering (slower, more careful;\n`);
  process.stdout.write(`           same as EMBER_MODE=deep). Quick is the default; switch inside with /mode\n`);
  process.stdout.write(`  --allow-tools  Let a one-shot prompt write files and run commands without asking\n`);
  process.stdout.write(`                 (same as EMBER_ALLOW_TOOLS=1; without it those calls are denied)\n\n`);
  process.stdout.write(`With nothing configured, Ember asks which model to use the first time it starts.\n`);
  process.stdout.write(`In the interactive agent, every file write and shell command asks "Allow? [y/N]" first.\n`);
}

function printTools(): void {
  process.stdout.write(`Available tools:\n`);
  for (const tool of toolDefinitions) {
    process.stdout.write(`- ${tool.name}: ${tool.description}\n`);
  }
}

/** Show the setup screens, then use (and, only if the user agreed, save) the choice. */
async function runSetup(): Promise<boolean> {
  const { runSetupWizard } = await import("./setup.js");
  const envPath = defaultEnvPath();
  const result = await runSetupWizard({ env: process.env, envPath, detectDevice: () => detectDevice() });
  if (!result) {
    process.stdout.write(`${pc.yellow("Setup cancelled. Nothing was saved.")}\n`);
    return false;
  }
  const saved = applySetupResult(result, { envPath });
  if (saved.length > 0) {
    process.stdout.write(`${pc.green(`Saved ${saved.join(", ")} to ${envPath}`)}\n`);
  } else {
    process.stdout.write(`${pc.dim("Using this choice for this run only. Nothing was saved.")}\n`);
  }
  return true;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { cwd, provider, model, prompt, showHelp, showTools, forceSetup } = args;
  if (showHelp) {
    printHelp();
    return;
  }
  if (showTools) {
    printTools();
    return;
  }

  const decision = decideStartup({
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    forceSetup,
    hasProviderFlag: provider !== undefined,
    hasModelFlag: model !== undefined,
  });
  if (decision === "fail") {
    throw new Error(NOT_CONFIGURED_MESSAGE);
  }
  if (decision === "needs-terminal") {
    throw new Error(SETUP_NEEDS_TERMINAL_MESSAGE);
  }
  if (decision === "setup" && !(await runSetup())) {
    return;
  }

  // Flags apply unless setup just ran (then the user's fresh choice wins).
  let overrides: Parameters<typeof loadConfig>[0] =
    decision === "setup"
      ? {}
      : {
          ...(provider !== undefined ? { provider } : {}),
          ...(model !== undefined ? { model } : {}),
        };

  const preApproved = toolsPreApproved(args);
  let mode = resolveMode({ deepFlag: args.deep });
  for (;;) {
    const config = loadConfig(overrides);
    const agent = new CodingAgent({
      provider: config.provider,
      apiKey: config.apiKey,
      model: config.model,
      cwd,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
      // One-shot prompts and scripts have nobody to ask: write_file and run_shell are denied
      // unless --allow-tools (or EMBER_ALLOW_TOOLS=1) said yes in advance. The REPL replaces
      // this with its own y/N prompt.
      confirmTool: async () => preApproved,
      mode,
    });

    if (prompt) {
      const result = await agent.runTurn(prompt);
      process.stdout.write(`${stripControl(result.text)}\n`);
      return;
    }

    const { startRepl } = await import("./cli.js");
    const reason = await startRepl(agent, {
      provider: config.provider,
      model: config.model,
      cwd,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      // /model lists this provider's models with the same key (or the installed Ollama models).
      listModels: () => listModelsFor(config),
    });
    mode = agent.mode; // a /mode switch carries over to the next model
    // /model inside the REPL: rerun setup, then start a fresh REPL on the new choice
    // (or on the old one if setup was cancelled).
    if (reason !== "setup") {
      return;
    }
    if (await runSetup()) {
      overrides = {};
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${pc.red(`Error: ${message}`)}\n`);
  process.exitCode = 1;
});
