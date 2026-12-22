import pc from "picocolors";

import { CodingAgent } from "./agent.js";
import { parseArgs, toolsPreApproved } from "./args.js";
import { cliHelpText } from "./cliHelp.js";
import { loadConfig } from "./config.js";
import { detectDevice, isEmberSizeName } from "./device.js";
import { resolveMode, type Mode } from "./mode.js";
import { listModelsFor } from "./modelList.js";
import { EXIT_ERROR, LIMIT_REACHED_MESSAGE, msysMangledCommand, msysMangledMessage, parseOneShot, runOneShot } from "./oneShot.js";
import { cleanReply, emptyAnswerNote, redactApiKeys, stripControl } from "./sanitize.js";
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
  process.stdout.write(cliHelpText(userKeysPath()));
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
  // Git Bash turned "/check ..." into "C:/Program Files/Git/check ...": never send that as chat,
  // where it would end without a verdict and exit 0 (which a script reads as safe).
  const mangled = prompt ? msysMangledCommand(prompt) : null;
  if (mangled) {
    process.stderr.write(`${pc.red(msysMangledMessage(mangled))}\n`);
    process.exitCode = EXIT_ERROR;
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
    const config = loadConfig(overrides);
    const agent = makeAgent(config, mode);
    // "/check ...", "/review <path>", "/scan <folder>", "/check-config <file>": the same check as in
    // the terminal, the verdict printed, and an exit code a script can test (0 safe, 1 unsafe, 2 error).
    const security = parseOneShot(prompt);
    if (security) {
      process.exitCode = await runOneShot(agent, security, cwd);
      return;
    }
    const result = await agent.runTurn(prompt);
    const answer = cleanReply(result.text);
    process.stdout.write(`${stripControl(answer || emptyAnswerNote(isEmberSizeName(agent.model)))}\n`);
    // Stopped at the tool iteration limit: no final answer, so an error for a script, never 0.
    if (result.limitReached) {
      process.stderr.write(`${pc.red(LIMIT_REACHED_MESSAGE)}\n`);
      process.exitCode = EXIT_ERROR;
    }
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
  // A one-shot security check that could not run is an error (2), never "unsafe" (1).
  process.exitCode = process.argv.slice(2).some((a) => parseOneShot(a) || msysMangledCommand(a)) ? EXIT_ERROR : 1;
});
