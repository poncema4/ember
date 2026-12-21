// Ember's own look: warm coals. One place for every color and glyph, so the brand stays
// consistent across the REPL, banners and proxies.
//
// The terminal's background is unknown (Windows Terminal, VS Code and others can be dark or light),
// so every color here reads on both: each text color has a contrast of at least 3.8:1 on a black
// (#0c0c0c) and on a white (#ffffff) background, and borders at least 3:1 (WCAG 1.4.11). Main text
// (answers, file contents, the selected list entry) has no color at all: it uses the terminal's own
// foreground, which always fits its background. tests/theme.test.mjs checks these numbers.

export const theme = {
  ember: "#d5481d", // primary: the coal (4.4:1 on black and on white)
  glow: "#b5730f", // highlight: titles, the typed input (5.1:1 black, 3.9:1 white)
  ash: "#7d7771", // secondary text and hints (4.4:1 on both)
  smoke: "#6b665f", // borders only, never text (3.4:1 black, 5.7:1 white)
  safe: "#4e8532", // verdict: safe (4.4:1 on both)
  unsafe: "#d5481d", // verdict: unsafe (same as the brand coal)
  user: "#b5730f",
} as const;

export const glyph = {
  user: "›",
  assistant: "◆",
  system: "·",
  error: "!",
  prompt: "› ",
} as const;

// A small flame, drawn with plain ASCII so it renders in every Windows terminal.
export const flame = ["   )  ", "  ) \\ ", " / ) (", " \\(_)/"].join("\n");
export const FLAME_WIDTH = 6;

export const productName = "Ember";
export const tagline = "local security checks for AI agents and code";
