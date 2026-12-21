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

import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadEnv, parse as parseDotenv } from "dotenv";

import { rememberKeyValues } from "./sanitize.js";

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
 * EMBER_KEYS_FILE names another file; it exists for tests, which point it at a temporary folder.
 * The home-folder fallback (os.homedir) is used only for the real process environment: an
 * injected environment without APPDATA / USERPROFILE / XDG_CONFIG_HOME / HOME throws instead,
 * so a test can never reach the real profile by accident.
 */
export function userKeysPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env.EMBER_KEYS_FILE?.trim();
  if (override) return path.resolve(override);
  const p = platform === "win32" ? path.win32 : path.posix;
  const abs = (v: string | undefined) => {
    const t = v?.trim();
    return t && p.isAbsolute(t) ? t : "";
  };
  const home = (v: string | undefined) => {
    const h = abs(v);
    if (h) return h;
    if (env !== process.env) throw new Error("No per-user folder in this environment (set APPDATA, USERPROFILE, XDG_CONFIG_HOME or HOME).");
    return os.homedir();
  };
  if (platform === "win32") {
    const base = abs(env.APPDATA) || p.join(home(env.USERPROFILE), "AppData", "Roaming");
    return p.join(base, "ember", "keys.env");
  }
  const base = abs(env.XDG_CONFIG_HOME) || p.join(home(env.HOME), ".config");
  return p.join(base, "ember", "keys.env");
}

/** How the keys file is named on screen when no real path is known (an injected environment). */
export function keysPathLabel(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "%APPDATA%\\ember\\keys.env" :"~/.config/ember/keys.env";
}

/** The real path (8.3 names, junctions and symbolic links resolved) of the nearest existing folder. */
function realPath(p: string): string {
  let probe = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(probe), ...rest);
    } catch {
      const up = path.dirname(probe);
      if (up === probe) return path.join(probe, ...rest);
      rest.unshift(path.basename(probe));
      probe = up;
    }
  }
}

/**
 * True when a path is inside the repository folder (where a key must never be saved). Both sides
 * are compared by their real paths, so a junction, symbolic link or short (8.3) name that leads
 * into the repository counts as inside.
 */
export function isInsideRepo(file: string, repoDir: string = REPO_DIR): boolean {
  const inside = (a: string, b: string) => {
    const rel = path.relative(a, b);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const caseless = process.platform === "win32";
  const norm = (x: string) => (caseless ? x.toLowerCase() : x);
  return (
    inside(norm(path.resolve(repoDir)), norm(path.resolve(file))) || inside(norm(realPath(repoDir)), norm(realPath(file)))
  );
}

/** A Windows system program by its full path (%SystemRoot%\System32\<exe>), never found through PATH. */
export function system32Exe(exe: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || "C:\\Windows";
  return path.win32.join(root, "System32", exe);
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
  let keysPath = "";
  try {
    keysPath = userKeysPath(env);
  } catch {
    keysPath = "";
  }
  const userKeys = keysPath ? keysInFile(keysPath) : {};
  const file = defaultEnvPath(env);
  // Every saved key is redacted, even one the environment overrides (an older key in agent/.env
  // or the keys file would otherwise reach the model unredacted through a read of that file).
  rememberKeyValues([...Object.values(userKeys), ...Object.values(keysInFile(file))]);
  for (const [k, v] of Object.entries(userKeys)) {
    if (env[k] === undefined) env[k] = v;
  }
  loadEnv({ quiet: true, path: file, processEnv: env as Record<string, string> });
  return file;
}
