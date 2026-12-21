// Where Ember's settings and saved API keys live.
//
// Settings (provider, model, server address): agent/.env, or the file named by EMBER_ENV_FILE.
// Never a .env in the folder Ember was started from, so opening a terminal in an untrusted
// project cannot change Ember's provider, server address or keys.
//
// API keys: only in a per-user file outside the repository, and only after an explicit yes:
//   Windows        %APPDATA%\ember\keys.env (or %USERPROFILE%\AppData\Roaming\ember\keys.env)
//   macOS / Linux  $XDG_CONFIG_HOME/ember/keys.env (or ~/.config/ember/keys.env)
// A key saved in agent/.env by an older version is still read, but new keys are never written there.

import { readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadEnv, parse as parseDotenv } from "dotenv";

export const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The clone of the repository (the folder above agent/). Keys are never saved inside it. */
export const REPO_DIR = path.resolve(AGENT_DIR, "..");

/** agent/.env, or the file named by EMBER_ENV_FILE (used by tests and unusual setups). */
export function defaultEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.EMBER_ENV_FILE?.trim();
  return override ? path.resolve(override) : path.join(AGENT_DIR, ".env");
}

/** True for a variable that holds an API key (OPENAI_API_KEY, MOONSHOT_API_KEY ...). */
export function isKeyVar(name: string): boolean {
  return /^[A-Z][A-Z0-9_]*_API_KEY$/.test(name);
}

/**
 * The per-user file saved API keys go in, outside the repository:
 * Windows %APPDATA%\ember\keys.env (fallback %USERPROFILE%\AppData\Roaming\ember\keys.env),
 * elsewhere $XDG_CONFIG_HOME/ember/keys.env (fallback ~/.config/ember/keys.env).
 */
export function userKeysPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const abs = (v: string | undefined) => {
    const t = v?.trim();
    return t && p.isAbsolute(t) ? t : "";
  };
  if (platform === "win32") {
    const base = abs(env.APPDATA) || p.join(abs(env.USERPROFILE) || os.homedir(), "AppData", "Roaming");
    return p.join(base, "ember", "keys.env");
  }
  const base = abs(env.XDG_CONFIG_HOME) || p.join(abs(env.HOME) || os.homedir(), ".config");
  return p.join(base, "ember", "keys.env");
}

/** True when a path is inside the repository folder (where a key must never be saved). */
export function isInsideRepo(file: string, repoDir: string = REPO_DIR): boolean {
  const rel = path.relative(path.resolve(repoDir), path.resolve(file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readEnvText(file: string): Record<string, string> {
  try {
    return existsSync(file) ? parseDotenv(readFileSync(file, "utf8")) : {};
  } catch {
    return {};
  }
}

/** The API keys in a file (only *_API_KEY lines with a value). Missing or unreadable: none. */
export function keysInFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(readEnvText(file))) {
    // A placeholder copied from .env.example ("your_openai_api_key_here") is not a key.
    if (isKeyVar(k) && v.trim() && !/^your_.*_here$/i.test(v.trim())) out[k] = v;
  }
  return out;
}

/**
 * Load saved settings into `env`. Values already in the environment win; then the per-user keys
 * file (API keys only, nothing else is read from it); then agent/.env (or EMBER_ENV_FILE).
 * Returns the settings file's path.
 */
export function loadAgentEnv(env: NodeJS.ProcessEnv = process.env): string {
  for (const [k, v] of Object.entries(keysInFile(userKeysPath(env)))) {
    if (env[k] === undefined) env[k] = v;
  }
  const file = defaultEnvPath(env);
  loadEnv({ quiet: true, path: file, processEnv: env as Record<string, string> });
  return file;
}
