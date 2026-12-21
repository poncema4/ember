// Shared test setup: import it FIRST in a test file that loads src/config.ts (or anything that
// reads saved keys at import). The per-user folders and the keys file point at a temporary folder,
// so a key saved on this machine is never loaded into a test.

import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const home = mkdtempSync(path.join(os.tmpdir(), "ember-test-home-"));
process.env.EMBER_KEYS_FILE = path.join(home, "keys.env");
process.env.APPDATA = path.join(home, "AppData", "Roaming");
process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
process.env.HOME = home;

export const TEST_HOME = home;
