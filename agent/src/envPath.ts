// Where Ember's settings file lives. Only ever agent/.env (next to this source folder) or the
// file named by EMBER_ENV_FILE: never a .env in the folder Ember was started from, so opening a
// terminal in an untrusted project cannot change Ember's provider, server address or keys.

import path from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadEnv } from "dotenv";

export const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** agent/.env, or the file named by EMBER_ENV_FILE (used by tests and unusual setups). */
export function defaultEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.EMBER_ENV_FILE?.trim();
  return override ? path.resolve(override) : path.join(AGENT_DIR, ".env");
}

/** Load the settings file into process.env. Values already in the environment win. */
export function loadAgentEnv(env: NodeJS.ProcessEnv = process.env): string {
  const file = defaultEnvPath(env);
  loadEnv({ quiet: true, path: file, processEnv: env as Record<string, string> });
  return file;
}
