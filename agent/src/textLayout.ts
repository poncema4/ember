// Word wrapping for the terminal screens, done by Ember instead of Ink.
//
// Ink wraps with wrap-ansi and trim: false, which leaves a stray space at the start of a wrapped
// line, drops the color of nested text after a wrap, and puts continuation lines back at the left
// edge instead of under the text they continue. Every screen therefore wraps its own text to the
// width it has (see ui.tsx) and hands Ink lines that already fit, so Ink never wraps anything.
//
// Rules: break at spaces; a word longer than the line (a path, a URL) breaks after a separator
// such as / \ - _ . so it is never cut in the middle of a word when a separator is near; spaces
// at a break are dropped; a line's own indentation is kept on its continuation lines; tabs become
// spaces.

export type Seg = { text: string; color?: string | undefined; bold?: boolean | undefined };

const TAB = "    ";

/** Columns a character takes in a terminal: 0 for combining marks, 2 for wide CJK and emoji. */
export function charWidth(ch: string): number {
  const c = ch.codePointAt(0) ?? 0;
  if (c === 0) return 0;
  if ((c >= 0x0300 && c <= 0x036f) || (c >= 0xfe00 && c <= 0xfe0f) || c === 0x200d) return 0;
  if (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1f64f) ||
    (c >= 0x1f900 && c <= 0x1f9ff) ||
    (c >= 0x20000 && c <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += charWidth(ch);
  return w;
}

/** Pad with spaces to a display width (never cuts). */
export function padTo(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

type Cell = { ch: string; w: number; s: number };

const BREAK_AFTER = new Set(["/", "\\", "-", "_", ".", ",", ":", ";", "&", "?", "=", "|", ")", "]", "}"]);

// Split a word that is wider than `width` into pieces, each ending after a separator when one is
// in the second half of the piece, else cut at the width (a single long token has no better place).
function breakWord(word: Cell[], width: number): Cell[][] {
  const out: Cell[][] = [];
  let rest = word;
  while (rest.length) {
    let w = 0;
    let fit = 0;
    while (fit < rest.length && w + rest[fit]!.w <= width) w += rest[fit++]!.w;
    if (fit >= rest.length) {
      out.push(rest);
      break;
    }
    if (fit === 0) fit = 1; // a wide character in a one-column space: take it anyway
    // Best: after a folder separator in the last two thirds (keeps file names whole); next: after
    // any separator in the second half; else at the width.
    const after = (from: number, ok: (ch: string) => boolean) => {
      for (let i = fit - 1; i >= from; i--) if (ok(rest[i]!.ch)) return i + 1;
      return 0;
    };
    const cut =
      after(Math.ceil(fit / 3), (ch) => ch === "/" || ch === "\\") || after(Math.ceil(fit / 2), (ch) => BREAK_AFTER.has(ch)) || fit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return out;
}

const width = (cells: Cell[]) => cells.reduce((n, c) => n + c.w, 0);

// Wrap one source line (no \n). Keeps its leading indentation on every continuation line.
function wrapLine(cells: Cell[], max: number): Cell[][] {
  let lead = 0;
  while (lead < cells.length && cells[lead]!.ch === " ") lead++;
  // Indentation never takes more than half the line.
  const indent = cells.slice(0, Math.min(lead, Math.floor(max / 2)));
  const body = cells.slice(lead);
  if (!body.length) return [[]];
  const avail = Math.max(1, max - width(indent));

  // Words with the spaces in front of them.
  const words: { gap: Cell[]; word: Cell[] }[] = [];
  let i = 0;
  while (i < body.length) {
    const gap: Cell[] = [];
    while (i < body.length && body[i]!.ch === " ") gap.push(body[i++]!);
    const word: Cell[] = [];
    while (i < body.length && body[i]!.ch !== " ") word.push(body[i++]!);
    if (word.length) words.push({ gap, word });
  }

  const lines: Cell[][] = [];
  let line: Cell[] = [];
  let lineW = 0;
  const flush = () => {
    lines.push([...indent, ...line]);
    line = [];
    lineW = 0;
  };
  for (const { gap, word } of words) {
    const gapW = line.length ? width(gap) : 0;
    const wordW = width(word);
    if (lineW + gapW + wordW <= avail) {
      if (line.length) line.push(...gap);
      line.push(...word);
      lineW += gapW + wordW;
      continue;
    }
    if (wordW <= avail) {
      if (line.length) flush();
      line.push(...word);
      lineW = wordW;
      continue;
    }
    // Too long for any line: start it on the current line when a useful piece fits there.
    let pieces: Cell[][];
    const room = avail - lineW - gapW;
    if (line.length && room >= Math.min(12, Math.ceil(avail / 3))) {
      const [first, ...more] = breakWord(word, room);
      line.push(...gap, ...first!);
      flush();
      pieces = more.length ? breakWord(more.flat(), avail) : [];
    } else {
      if (line.length) flush();
      pieces = breakWord(word, avail);
    }
    pieces.forEach((piece, k) => {
      line.push(...piece);
      lineW = width(piece);
      if (k < pieces.length - 1) flush();
    });
  }
  if (line.length || !lines.length) flush();
  return lines;
}

function toCells(segs: Seg[]): Cell[][] {
  const lines: Cell[][] = [[]];
  segs.forEach((seg, s) => {
    for (const ch of seg.text.replace(/\r\n?/g, "\n").replace(/\t/g, TAB)) {
      if (ch === "\n") lines.push([]);
      else lines[lines.length - 1]!.push({ ch, w: charWidth(ch), s });
    }
  });
  return lines;
}

function toSegs(cells: Cell[], segs: Seg[]): Seg[] {
  const out: Seg[] = [];
  for (const c of cells) {
    const last = out[out.length - 1];
    const style = segs[c.s]!;
    if (last && (last as Seg & { s?: number }).s === c.s) last.text += c.ch;
    else out.push({ text: c.ch, color: style.color, bold: style.bold, s: c.s } as Seg & { s: number });
  }
  return out.map(({ text, color, bold }) => ({ text, color, bold }));
}

/**
 * Wrap styled text to `max` columns. Returns one array of styled runs per screen line; every line
 * is at most `max` columns wide. `\n` starts a new line; an empty source line stays empty.
 */
export function wrapSegs(segs: Seg[], max: number): Seg[][] {
  const limit = Math.max(1, Math.floor(max));
  return toCells(segs).flatMap((line) => wrapLine(line, limit).map((cells) => toSegs(cells, segs)));
}

/** Plain-text version of wrapSegs. */
export function wrapText(text: string, max: number): string[] {
  return wrapSegs([{ text }], max).map((line) => line.map((s) => s.text).join(""));
}

/**
 * Join short items with a separator, starting a new line instead of splitting an item, and never
 * leaving the separator dangling at the end of a line ("/check · /review · ..." in the header).
 */
export function joinFit(items: string[], sep: string, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const item of items) {
    const next = line ? `${line}${sep}${item}` : item;
    if (!line || displayWidth(next) <= max) line = next;
    else {
      lines.push(line);
      line = item;
    }
  }
  if (line) lines.push(line);
  return lines.flatMap((l) => (displayWidth(l) > max ? wrapText(l, max) : [l]));
}

/**
 * Fit a path on one line by dropping folders from the front ("…\Temp\ember-ws"), so the end (the
 * folder or file name) stays readable. Only when the last part alone is too long is it cut.
 */
export function fitPathStart(p: string, max: number): string {
  if (displayWidth(p) <= max) return p;
  if (max <= 1) return "…";
  const cells = [...p];
  // Smallest suffix that starts right after a separator and fits with the ellipsis.
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] !== "/" && cells[i] !== "\\") continue;
    const tail = cells.slice(i).join("");
    if (displayWidth(tail) + 1 <= max) return `…${tail}`;
  }
  let tail = "";
  for (let i = cells.length - 1; i >= 0 && displayWidth(cells[i] + tail) + 1 <= max; i--) tail = cells[i] + tail;
  return `…${tail}`;
}
