// Shared screen pieces for the REPL and setup: the width each piece may use, wrapped text that
// never relies on Ink's own wrapping (see textLayout.ts), and the rounded card every box uses.

import React, { createContext, useContext, useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";

import { displayWidth, wrapSegs, type Seg } from "./textLayout.js";
import { FLAME_WIDTH, flame, theme } from "./theme.js";

export type { Seg } from "./textLayout.js";

/** The terminal's width, kept current when the window is resized. */
export function useColumns(): number {
  const { stdout } = useStdout();
  const [columns, setColumns] = useState(stdout?.columns || 80);
  useEffect(() => {
    if (!stdout) return undefined;
    const onResize = () => setColumns(stdout.columns || 80);
    onResize();
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);
  return columns;
}

const WidthContext = createContext<number | null>(null);

/**
 * The columns the current piece may draw in: set by <Within> or a <Card>, else the whole terminal.
 * Only the screen roots (the REPL, setup) follow resizes with useColumns and pass the width down,
 * so the many pieces inside them do not each listen to the terminal.
 */
export function useWidth(): number {
  const set = useContext(WidthContext);
  const { stdout } = useStdout();
  return Math.max(1, set ?? (stdout?.columns || 80));
}

/** Give the children `width` columns (they wrap to it). */
export function Within({ width, children }: { width: number; children: React.ReactNode }) {
  return <WidthContext.Provider value={Math.max(1, width)}>{children}</WidthContext.Provider>;
}

const runs = (line: Seg[]) =>
  line.length === 0 ? (
    " "
  ) : (
    line.map((r, i) => (
      <Text key={i} {...(r.color ? { color: r.color } : {})} bold={Boolean(r.bold)}>
        {r.text}
      </Text>
    ))
  );

/**
 * Styled text wrapped to the width it has. `prefix` (a glyph, an indent, a list number) sits on
 * the first line and every continuation line starts under the text, not under the prefix.
 */
export function Rich({ segs, prefix = [], width }: { segs: Seg[] | string; prefix?: Seg[]; width?: number }) {
  const available = useWidth();
  const max = width ?? available;
  const body: Seg[] = typeof segs === "string" ? [{ text: segs }] : segs;
  const prefixWidth = prefix.reduce((n, s) => n + displayWidth(s.text), 0);
  const lines = wrapSegs(body, Math.max(1, max - prefixWidth));
  const pad: Seg = { text: " ".repeat(prefixWidth) };
  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, i) => (
        <Text key={i}>{runs(prefixWidth ? [...(i === 0 ? prefix : [pad]), ...line] : line)}</Text>
      ))}
    </Box>
  );
}

/** One line of styled runs that is known to fit (table rows, already measured). */
export function Line({ segs }: { segs: Seg[] }) {
  return <Text>{runs(segs)}</Text>;
}

/** The flame beside the text in the REPL header and the setup banner. The flame never shrinks. */
export function FlameBox({ children }: { children: React.ReactNode }) {
  const width = useWidth();
  const textWidth = Math.max(1, width - FLAME_WIDTH - 2);
  return (
    <Box>
      <Box width={FLAME_WIDTH} marginRight={2} flexShrink={0}>
        <Text color={theme.ember}>{flame}</Text>
      </Box>
      <Box flexDirection="column" width={textWidth} flexShrink={0}>
        <Within width={textWidth}>{children}</Within>
      </Box>
    </Box>
  );
}

/**
 * A rounded box the full width it is given, with one column of padding inside the border. Its
 * children get the inner width, so every card's right edge lines up with the input box.
 */
export function Card({
  borderColor,
  children,
  marginBottom = 0,
  marginTop = 0,
}: {
  borderColor: string;
  children: React.ReactNode;
  marginBottom?: number;
  marginTop?: number;
}) {
  const width = useWidth();
  return (
    <Box
      borderStyle="round"
      borderColor={borderColor}
      flexDirection="column"
      paddingX={1}
      width={width}
      flexShrink={0}
      marginBottom={marginBottom}
      marginTop={marginTop}
    >
      <Within width={width - 4}>{children}</Within>
    </Box>
  );
}
