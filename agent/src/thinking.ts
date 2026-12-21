// The "thinking" status shown while the model works: a small animated spark, one verb picked for
// the whole task ("Kindling… 4s") and, for a scan, what it is on ("reviewing 3/12 app.py").
// Pure data and helpers here; the line itself is drawn by ThinkingStatus in cli.tsx.

import os from "node:os";

/** Verbs for the status line: Ember's fire and security theme, plus general ones. */
export const THINKING_VERBS: readonly string[] = [
  // fire and forge
  "Kindling", "Smouldering", "Stoking", "Fanning the coals", "Banking the fire", "Glowing", "Flickering",
  "Sparking", "Tending the embers", "Warming up", "Forging", "Tempering", "Smelting", "Annealing", "Assaying",
  "Igniting", "Catching light", "Building the fire", "Feeding the flame", "Raking the coals", "Blowing on the embers",
  "Heating the iron", "Hammering it out", "Quenching", "Casting", "Refining", "Firing the kiln", "Lighting the lamp",
  "Striking a match", "Coaxing a flame", "Holding it to the light", "Burning off the dross", "Reading the ashes",
  "Keeping the fire in", "Watching the sparks", "Tending the forge", "Working the bellows", "Glowing red",
  "Glowing white", "Simmering", "Slow-burning", "Charring", "Toasting", "Roasting", "Searing", "Melting it down",
  "Firing up", "Fuelling", "Sparking up", "Kindling a thought",
  // security
  "Inspecting", "Tracing", "Sniffing out", "Scanning", "Probing", "Dissecting", "Cross-checking", "Auditing",
  "Vetting", "Fingerprinting", "Triaging", "Threat-modelling", "Hunting", "Following the data", "Checking the inputs",
  "Testing the edges", "Reading between the lines", "Looking for leaks", "Sanitizing", "Hardening", "Unmasking",
  "Sweeping", "Patrolling", "Profiling", "Interrogating", "Checking the locks", "Rattling the doors",
  "Testing the walls", "Watching the gates", "Following the trail", "Tracking the taint", "Tracing the call path",
  "Checking the boundaries", "Looking for injections", "Looking for backdoors", "Checking for secrets",
  "Spotting the bait", "Sniffing for SSRF", "Untrusting the input", "Escaping the strings", "Weighing the risk",
  "Rating the severity", "Mapping the attack surface", "Reading the stack", "Following the pointers",
  "Checking the permissions", "Questioning the source", "Validating", "Verifying", "Reverse-engineering",
  "Decompiling the logic", "Picking the lock", "Casing the joint", "Shining a torch", "Dusting for prints",
  "Cross-examining", "Reading the fine print", "Checking the seals", "Counting the exits", "Guarding the gate",
  "Spotting the trap", "Defusing", "Quarantining", "Sandboxing", "Isolating", "Containing", "Shielding",
  "Locking down", "Fencing in", "Standing watch", "Keeping watch", "On patrol", "Running the checklist",
  "Checking the CWE list", "Looking for weak spots", "Testing assumptions", "Poking holes", "Stress-testing",
  "Fuzzing the edges", "Red-teaming", "Blue-teaming", "Reviewing the code", "Reading the diff",
  "Following the money", "Checking the headers", "Unwrapping the payload", "Decoding", "Deobfuscating",
  "Reading the logs", "Correlating", "Hunting for anomalies", "Spotting patterns", "Sorting signal from noise",
  // general
  "Pondering", "Weighing", "Untangling", "Sifting", "Mulling", "Combing through", "Considering", "Reasoning",
  "Deliberating", "Examining", "Investigating", "Puzzling", "Piecing together", "Connecting the dots",
  "Working it out", "Digging in", "Thinking", "Musing", "Ruminating", "Scrutinizing", "Evaluating", "Analyzing",
  "Parsing", "Distilling", "Mapping", "Reflecting", "Contemplating", "Calculating", "Computing", "Figuring",
  "Sorting", "Organizing", "Cataloguing", "Comparing", "Contrasting", "Measuring", "Estimating", "Assessing",
  "Reviewing", "Studying", "Reading closely", "Skimming", "Re-reading", "Summarizing", "Drafting", "Composing",
  "Shaping an answer", "Choosing words", "Checking the facts", "Double-checking", "Triple-checking", "Tidying up",
  "Polishing", "Sharpening", "Focusing", "Zooming in", "Stepping back", "Taking stock", "Gathering thoughts",
  "Collecting clues", "Following a hunch", "Testing a theory", "Ruling things out", "Narrowing it down",
  "Getting to the root", "Peeling the layers", "Turning it over", "Looking twice", "Squinting at it",
  "Making sense of it", "Joining the pieces", "Weaving it together", "Laying it out", "Lining it up",
  "Filling the gaps", "Thinking it through", "Chewing on it", "Sleeping on it (briefly)", "Brewing",
];

/**
 * Spinner frames: a star that grows from four light spokes to eight heavy ones and back.
 * All five come from the same symbol font: Consolas and Cascadia Mono (the Cursor, VS Code and
 * Windows Terminal defaults) have none of them, so the terminal draws every frame from one
 * fallback font where they share the same width and centre, and the star never shifts sideways.
 * "·" and "✶" are left out because those fonts have their own narrower versions, which sat in a
 * different place. U+2733 is left out because some terminals draw it as an emoji.
 */
export const STAR_FRAMES: readonly string[] = ["✢", "✣", "✻", "✽", "❋", "✽", "✻", "✣"];

/** The gap between the star and the word: two columns, since the fallback star is wider than one cell. */
export const STAR_GAP = "  ";

/** The same spark in plain ASCII, for the old Windows console whose fonts lack the star glyphs. */
export const ASCII_FRAMES: readonly string[] = ["·", "+", "*", "+"];

/** Windows 11 22H2: from this build on, Windows Terminal is the default terminal. */
export const WINDOWS_TERMINAL_DEFAULT_BUILD = 22621;

/** The build number of a Windows os.release() such as "10.0.26100", or 0 when there is none. */
export function windowsBuild(release: string): number {
  const build = Number(release.split(".")[2]);
  return Number.isFinite(build) ? build : 0;
}

/**
 * Whether this terminal can draw the stars.
 * - EMBER_SPINNER=stars or ascii decides, on every system.
 * - TERM=linux (the bare Linux console, whose font has no dingbats) and TERM=dumb get ASCII.
 * - macOS and Linux otherwise get the stars (every graphical terminal has a font with them).
 * - Windows gets the stars when WT_SESSION, TERM_PROGRAM or TERM is set (Windows Terminal, VS Code,
 *   Cursor, Git Bash), or on Windows 11 22H2 (build 22621) and later even without them: a
 *   double-clicked script is handed to Windows Terminal there, and those sessions set none of the
 *   three. Older builds without them are the classic console (conhost), whose fonts lack the stars.
 */
export function canDrawStars(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  release: string = os.release(),
): boolean {
  const forced = env.EMBER_SPINNER?.trim().toLowerCase();
  if (forced === "stars") return true;
  if (forced === "ascii") return false;
  const term = env.TERM?.trim().toLowerCase();
  if (term === "linux" || term === "dumb") return false;
  if (platform !== "win32") return true;
  if (env.WT_SESSION || env.TERM_PROGRAM || term) return true;
  return windowsBuild(release) >= WINDOWS_TERMINAL_DEFAULT_BUILD;
}

/** The frames this terminal can draw (see canDrawStars). */
export function spinnerFrames(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  release: string = os.release(),
): readonly string[] {
  return canDrawStars(env, platform, release) ? STAR_FRAMES : ASCII_FRAMES;
}

/** The glyph on the finished line: the fullest star of the animation, or "*" with the ASCII frames. */
export function doneGlyph(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  release: string = os.release(),
): string {
  return canDrawStars(env, platform, release) ? "✻" : "*";
}

/** How often the spark moves, in milliseconds: a steady, unhurried beat (a full grow-and-shrink takes 1.2 s). */
export const SPINNER_INTERVAL_MS = 150;

/** A random verb from the list for a new task, never the same as the previous task's. */
export function nextVerb(previous: string | null, random: () => number = Math.random, verbs: readonly string[] = THINKING_VERBS): string {
  if (verbs.length === 0) return "Working";
  const i = Math.min(verbs.length - 1, Math.max(0, Math.floor(random() * verbs.length)));
  // Landing on the same verb moves one along, so the word always changes.
  return verbs[i] === previous ? verbs[(i + 1) % verbs.length]! : verbs[i]!;
}

/** The real elapsed time, ticking each second: "0s" ... "59s", "1m 0s", "1m 1s" ... "59m 59s", "1h 0m", "1h 2m". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
