import pc from "picocolors";

import { CodingAgent } from "./agent.js";
import { parseArgs, toolsPreApproved } from "./args.js";
import { loadConfig } from "./config.js";
import { detectDevice } from "./device.js";
import { resolveMode, type Mode } from "./mode.js";
import { listModelsFor } from "./modelList.js";
import { redactApiKeys, stripControl } from "./sanitize.js";
import { runReplSession } from "./session.js";
import {
  decideStartup,
  defaultEnvPath,
  legacyKeysNotice,
  moveLegacyKeys,
  NOT_CONFIGURED_MESSAGE,
  saveSetupResult,
  SETUP_NEEDS_TERMINAL_MESSAGE,
  userKeysPath,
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
  process.stdout.write(`  --move-keys  Move API keys an older version saved in agent/.env to the per-user keys file\n`);
  process.stdout.write(`  --deep   Deep mode: the model thinks before answering (slower, more careful;\n`);
  process.stdout.write(`           same as EMBER_MODE=deep). Quick is the default; switch inside with /mode\n`);
  process.stdout.write(`  --allow-tools  Let a one-shot prompt write files and run commands without asking\n`);
  process.stdout.write(`                 (same as EMBER_ALLOW_TOOLS=1; without it those calls are denied)\n\n`);
  process.stdout.write(`With nothing configured, Ember asks which model to use the first time it starts.\n`);
  process.stdout.write(`In the interactive agent, every file write and shell command asks "Allow? [y/N]" first.\n`);
  process.stdout.write(`A key you choose to save goes in ${userKeysPath()} on this device, never in the repository.\n`);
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
  const keysPath = userKeysPath();
  const result = await runSetupWizard({ env: process.env, envPath, keysPath, detectDevice: () => detectDevice() });
  if (!result) {
    process.stdout.write(`${pc.yellow("Setup cancelled. Nothing was saved.")}\n`);
    return false;
  }
  const saved = saveSetupResult(result, { envPath, keysPath });
  if (saved.settings.length > 0) {
    process.stdout.write(`${pc.green(`Saved ${saved.settings.join(", ")} to ${envPath}`)}\n`);
  }
  if (saved.keys.length > 0) {
    process.stdout.write(`${pc.green(`Saved ${saved.keys.join(", ")} to ${keysPath} (on this device only, not in the repository)`)}\n`);
  }
  if (saved.settings.length + saved.keys.length === 0) {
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
  if (args.moveKeys) {
    const { moved, alreadySaved } = moveLegacyKeys(defaultEnvPath(), userKeysPath());
    if (moved.length > 0) {
      process.stdout.write(`${pc.green(`Moved ${moved.join(", ")} from ${defaultEnvPath()} to ${userKeysPath()} (on this device only, not in the repository).`)}\n`);
    }
    if (alreadySaved.length > 0) {
      process.stdout.write(`${pc.green(`Removed ${alreadySaved.join(", ")} from ${defaultEnvPath()} (the keys file already had one, which is the key in use).`)}\n`);
    }
    if (moved.length + alreadySaved.length === 0) process.stdout.write(`No API keys are saved in ${defaultEnvPath()}; nothing to move.\n`);
    return;
  }
  // A key an older version saved inside the repository still works; say once how to move it out.
  const notice = legacyKeysNotice(defaultEnvPath(), userKeysPath());
  if (notice) process.stderr.write(`${pc.dim(notice)}\n`);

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
  const overrides: Parameters<typeof loadConfig>[0] =
    decision === "setup"
      ? {}
      : {
          ...(provider !== undefined ? { provider } : {}),
          ...(model !== undefined ? { model } : {}),
        };

  const preApproved = toolsPreApproved(args);
  const makeAgent = (config: ReturnType<typeof loadConfig>, mode: Mode) =>
    new CodingAgent({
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
  const mode = resolveMode({ deepFlag: args.deep });

  if (prompt) {
    const result = await makeAgent(loadConfig(overrides), mode).runTurn(prompt);
    process.stdout.write(`${stripControl(result.text)}\n`);
    return;
  }

  const { startRepl } = await import("./cli.js");
  // /model "Change provider (rerun setup)": run setup, then start a fresh REPL on the new choice
  // (or on the old one if setup was cancelled).
  await runReplSession(
    { loadConfig, makeAgent, startRepl, runSetup, listModels: (config) => listModelsFor(config) },
    { overrides, mode, cwd },
  );
}

main().catch((error) => {
  // A crash message can quote a request, key included: never printed.
  const message = redactApiKeys(error instanceof Error ? error.message : String(error));
  process.stderr.write(`${pc.red(`Error: ${message}`)}\n`);
  process.exitCode = 1;
});
