// The environment for a test that starts the app as a child process: every per-user location
// (APPDATA, LOCALAPPDATA, USERPROFILE, HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME) points inside a
// temporary folder, and no API key variable is inherited. A keys file or settings saved on the
// real machine can never reach a test, and a test can never write to the real profile.

import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** `base` with every per-user folder moved into `dir` (a new temporary folder when left out). */
export function sandboxedEnv(base = process.env, dir = mkdtempSync(path.join(os.tmpdir(), "ember-home-"))) {
  const home = path.join(dir, "home");
  const env = {
    ...base,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
  };
  for (const k of Object.keys(env)) if (/_API_KEY$/.test(k)) delete env[k];
  delete env.EMBER_KEYS_FILE; // the child works out its own keys file inside the sandbox
  return env;
}
