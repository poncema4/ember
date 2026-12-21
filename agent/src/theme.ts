// Ember's own look: warm coals on a dark terminal. One place for every color and glyph,
// so the brand stays consistent across the REPL, banners and proxies.

export const theme = {
  ember: "#e4572e", // primary: the coal
  glow: "#ffb547", // highlight: the glow above it
  ash: "#8b8680", // secondary text
  smoke: "#5c5752", // borders and quiet UI
  safe: "#7fb069", // verdict: safe
  unsafe: "#e4572e", // verdict: unsafe (same as the brand coal)
  user: "#ffb547",
  assistant: "#f2e9e4",
} as const;

export const glyph = {
  user: "›",
  assistant: "◆",
  system: "·",
  prompt: "› ",
} as const;

// A small flame, drawn with plain ASCII so it renders in every Windows terminal.
export const flame = ["   )  ", "  ) \\ ", " / ) (", " \\(_)/"].join("\n");

export const productName = "Ember";
export const tagline = "local security checks for AI agents and code";
