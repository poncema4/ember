// The interactive session loop: start the REPL on the configured provider, and when /model picks
// "Change provider (rerun setup)", run setup and start a fresh REPL on the new choice (or on the
// old one when setup was cancelled). Kept apart from index.ts so tests can drive it with fakes.

import type { AppConfig } from "./config.js";
import type { ReplExit } from "./cli.js";
import type { Mode } from "./mode.js";
import type { ModelList } from "./modelList.js";

type Overrides = Partial<Pick<AppConfig, "provider" | "model">>;

/** The part of the agent the loop needs: its mode carries over to the next provider. */
export type SessionAgent = { mode: Mode };

export type ReplStartOptions = {
  provider: AppConfig["provider"];
  model: string;
  cwd: string;
  baseURL?: string;
  listModels: () => Promise<ModelList>;
};

export type SessionDeps<A extends SessionAgent> = {
  loadConfig: (overrides: Overrides) => AppConfig;
  makeAgent: (config: AppConfig, mode: Mode) => A;
  startRepl: (agent: A, options: ReplStartOptions) => Promise<ReplExit>;
  /** Shows setup; true when a new choice is in place (in the environment), false when cancelled. */
  runSetup: () => Promise<boolean>;
  listModels: (config: AppConfig) => Promise<ModelList>;
};

/**
 * Run REPLs until the user quits. Returns the configs each REPL ran with, in order (for tests and
 * logging). Flags (overrides) apply until setup succeeds; then the fresh choice wins.
 */
export async function runReplSession<A extends SessionAgent>(
  deps: SessionDeps<A>,
  start: { overrides: Overrides; mode: Mode; cwd: string },
): Promise<AppConfig[]> {
  let { overrides, mode } = start;
  const ran: AppConfig[] = [];
  for (;;) {
    const config = deps.loadConfig(overrides);
    ran.push(config);
    const agent = deps.makeAgent(config, mode);
    const reason = await deps.startRepl(agent, {
      provider: config.provider,
      model: config.model,
      cwd: start.cwd,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      // /model lists this provider's models with the same key (or the installed Ollama models).
      listModels: () => deps.listModels(config),
    });
    mode = agent.mode; // a /mode switch carries over to the next provider
    if (reason !== "setup") return ran;
    if (await deps.runSetup()) overrides = {};
  }
}
