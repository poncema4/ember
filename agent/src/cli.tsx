import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { existsSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Box, render, Static, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";

import type { CodingAgent } from "./agent.js";
import { describeToolCall, toolDefinitions, resolveWithinCwd } from "./tools.js";
import type { ProviderName } from "./providers.js";
import { presetForBaseURL } from "./presets.js";
import { cleanReply, emptyAnswerNote, redactApiKeys, stripControl as clean } from "./sanitize.js";
import {
  buildSecurityPrompt,
  checkSecurityText,
  normalizeCategory,
  parseVerdict,
  partsNote,
  readReviewFile,
  type SecurityJob,
  type Verdict,
} from "./securityPrompts.js";
import { glyph, productName, tagline, theme } from "./theme.js";
import { displayWidth, fitPathStart, joinFit, padTo, wrapText, type Seg } from "./textLayout.js";
import { Card, FlameBox, Line, Rich, Within, useColumns, useWidth } from "./ui.js";
import { COMMAND_DOCS, GUIDE_FOOTER, HELP_FOOTER, HELP_GROUPS, commandDoc, unknownHelpMessage, type CommandDoc } from "./helpGuide.js";
import { SPINNER_INTERVAL_MS, STAR_GAP, doneGlyph, formatElapsed, nextVerb, spinnerFrames } from "./thinking.js";
import { defaultCweDir, lookupCwe, type CweNote } from "./cweNotes.js";
import { parseMode, type Mode } from "./mode.js";
import { isEmberSizeName } from "./device.js";
import { InputHistory } from "./inputHistory.js";
import type { ModelList } from "./modelList.js";
import { SelectList } from "./setup.js";
import { MAX_CONFIG_ITEMS, parseToolsConfig } from "./mcpConfig.js";
import {
  defaultReportName,
  findingLabel,
  reportMarkdown,
  topFinding,
  verdictLabel,
  type LastResult,
  type ResultRow,
} from "./report.js";
import {
  describeSkipped,
  detectSecurityRoute,
  MAX_SCAN_FILES,
  parsePathArg,
  resolveUserPath,
  selectScanFiles,
} from "./reviewTargets.js";

type StartReplOptions = {
  provider: ProviderName;
  model: string;
  cwd: string;
  /** The OpenAI-compatible server address, used to name its preset (Kimi, DeepSeek ...) in the header. */
  baseURL?: string;
  /**
   * The models /model can switch to with the same key (the provider's live list, or the installed
   * Ollama models). Without it, /model goes straight to setup.
   */
  listModels?: () => Promise<ModelList>;
};

/** The provider name for the header: the preset's name for a known server, else the client name. */
export function headerProviderName(provider: ProviderName, baseURL?: string): string {
  if (provider === "openai") {
    const preset = presetForBaseURL(baseURL);
    if (preset) return preset.label;
  }
  return provider;
}

type TableResult = Extract<LastResult, { kind: "scan" | "config" }>;

type ChatEntry =
  | { role: "system" | "user" | "assistant" | "error"; text: string }
  | { role: "note"; text: string }
  | { role: "done"; text: string }
  | { role: "list"; rows: [string, string][]; notes?: string[] }
  | { role: "help"; doc?: CommandDoc; guide?: boolean }
  | { role: "verdict"; text: string; verdict: Verdict }
  | { role: "table"; result: TableResult }
  | { role: "cwe"; note: CweNote };

const KNOWN_COMMANDS = new Set(COMMAND_DOCS.map((d) => d.name));
const HEADER_COMMANDS = ["/check", "/review", "/scan", "/check-config", "/explain", "/save", "/model", "/help"];

/** The hint in the empty input box. */
export const INPUT_PLACEHOLDER = "Type a question, or /check <text>, /review <path>, /help";
const INDENT: Seg[] = [{ text: "  " }];

// MITRE's own name and top mitigation for a CWE finding, when the reference notes are built locally.
function CweReference({ id }: { id: string }) {
  const note = lookupCwe(id);
  if (!note) return null;
  const name = `MITRE ${note.id}: ${clean(note.name)}${note.alsoKnownAs ? ` (${clean(note.alsoKnownAs)})` : ""}`;
  return (
    <>
      <Rich prefix={INDENT} segs={[{ text: name, color: theme.ash }]} />
      {note.mitigation ? <Rich prefix={INDENT} segs={[{ text: `MITRE mitigation: ${clean(note.mitigation)}`, color: theme.ash }]} /> : null}
    </>
  );
}

/** "UNSAFE  2 findings", "SAFE  no findings". */
export function verdictHeadline(verdict: Verdict): string {
  const n = verdict.findings.length;
  return `${n === 0 ? "no" : n} finding${n === 1 ? "" : "s"}`;
}

export function VerdictCard({ verdict }: { verdict: Verdict }) {
  const unsafe = verdict.verdict === "unsafe";
  const color = unsafe ? theme.unsafe : theme.safe;
  return (
    <Card borderColor={color}>
      <Rich segs={[{ text: unsafe ? "UNSAFE" : "SAFE", bold: true, color }, { text: `  ${verdictHeadline(verdict)}`, color: theme.ash }]} />
      {verdict.findings.map((f, i) => (
        <Box key={`${f.category}-${i}`} flexDirection="column" marginTop={1}>
          <Rich segs={[{ text: clean(f.category), bold: true, color: theme.glow }, { text: ` · ${clean(f.severity)}`, color: theme.ash }]} />
          {f.evidence ? <Rich prefix={INDENT} segs={clean(f.evidence)} /> : null}
          {f.fix ? <Rich prefix={INDENT} segs={[{ text: `fix: ${clean(f.fix)}`, color: theme.safe }]} /> : null}
          <CweReference id={f.category} />
        </Box>
      ))}
    </Card>
  );
}

// A long error in a table cell is cut at a word, not in the middle of one.
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const space = text.lastIndexOf(" ", max - 1);
  return `${text.slice(0, space > max / 2 ? space : max - 1).trimEnd()}…`;
}

function thirdColumn(kind: TableResult["kind"], row: ResultRow): string {
  if (kind === "scan" || row.error) return findingLabel(row);
  return (row.verdict && topFinding(row.verdict)?.category) || "-";
}

const GAP = "  ";

/**
 * Column widths for a three-column table in `max` columns. The middle column (the verdict) keeps
 * its width; when the row does not fit, the first and last columns share what is left and their
 * cells wrap (paths break after a / or \), so a row never runs past the border.
 */
export function tableWidths(cells: string[][], max: number): [number, number, number] {
  const natural = [0, 1, 2].map((c) => Math.max(1, ...cells.map((r) => displayWidth(r[c] ?? "")))) as [number, number, number];
  const [n0, n1, n2] = natural;
  if (n0 + n1 + n2 + 2 * GAP.length <= max) return natural;
  const rest = Math.max(2, max - n1 - 2 * GAP.length);
  const w2 = Math.min(n2, Math.max(Math.ceil(rest * 0.45), rest - n0));
  const w0 = Math.max(1, Math.min(n0, rest - w2));
  return [w0, n1, Math.max(1, rest - w0)];
}

// The longest piece of a path that has no / or \ in it (a file name).
const longestPart = (text: string) => Math.max(0, ...text.split(/[\\/\s]+/).map(displayWidth));

/**
 * Table rows as screen lines: each cell wraps inside its own column. When a file name would not
 * fit its column whole (a narrow terminal), each row is stacked instead: the full label on its own
 * line, the verdict and finding indented under it.
 */
export function tableLines(cells: string[][], colors: (string | undefined)[][], max: number): Seg[][] {
  const widths = tableWidths(cells, max);
  const out: Seg[][] = [];
  if (Math.max(...cells.slice(1).map((r) => longestPart(r[0] ?? ""))) > widths[0]) {
    const w1 = widths[1];
    const rest = Math.max(1, max - 2 - w1 - GAP.length);
    cells.forEach((row, r) => {
      for (const line of wrapText(row[0] ?? "", max)) out.push([{ text: line, color: colors[r]?.[0] }]);
      wrapText(row[2] ?? "", rest).forEach((line, i) =>
        out.push([
          { text: `  ${padTo(i === 0 ? (row[1] ?? "") : "", w1)}${GAP}`, color: colors[r]?.[1] },
          { text: line, color: colors[r]?.[2] },
        ]),
      );
    });
    return out;
  }
  cells.forEach((row, r) => {
    const wrapped = widths.map((w, c) => wrapText(row[c] ?? "", w));
    const height = Math.max(...wrapped.map((l) => l.length));
    for (let i = 0; i < height; i++) {
      out.push(
        wrapped.map((lines, c) => ({
          text: c < 2 ? padTo(lines[i] ?? "", widths[c]!) + GAP : (lines[i] ?? ""),
          color: colors[r]?.[c],
        })),
      );
    }
  });
  return out;
}

function TableBody({ result }: { result: TableResult }) {
  const width = useWidth();
  const headers = result.kind === "scan" ? ["file", "verdict", "top finding"] : ["tool", "verdict", "category"];
  const verdictColor = (v: string) => (v === "UNSAFE" ? theme.unsafe : v === "SAFE" ? theme.safe : theme.ash);
  const cells = [headers, ...result.rows.map((r) => [clean(r.label), verdictLabel(r), clip(clean(thirdColumn(result.kind, r)), 160)])];
  const colors = cells.map((row, i) => (i === 0 ? [theme.ash, theme.ash, theme.ash] : [undefined, verdictColor(row[1]!), theme.ash]));
  return (
    <>
      <Rich segs={[{ text: clean(result.title), bold: true, color: theme.glow }]} />
      {tableLines(cells, colors, width).map((line, i) => (
        <Line key={i} segs={line} />
      ))}
      {result.note ? <Rich segs={[{ text: clean(result.note), color: theme.ash }]} /> : null}
    </>
  );
}

/** The summary of a /scan or /check-config run: one row per file or tool. */
export function ResultTable({ result }: { result: TableResult }) {
  return (
    <Card borderColor={theme.smoke}>
      <TableBody result={result} />
    </Card>
  );
}

function CweCard({ note }: { note: CweNote }) {
  return (
    <Card borderColor={theme.smoke}>
      <Rich segs={[{ text: note.id, bold: true, color: theme.glow }, { text: ` ${clean(note.name)}` }]} />
      {note.alsoKnownAs ? <Rich segs={[{ text: `also known as: ${clean(note.alsoKnownAs)}`, color: theme.ash }]} /> : null}
      {note.mitigationFull ? <Rich segs={[{ text: `mitigation: ${clean(note.mitigationFull)}`, color: theme.safe }]} /> : null}
      <Rich segs={[{ text: "from MITRE's CWE list (local notes)", color: theme.ash }]} />
    </Card>
  );
}

/**
 * A two-column list (/help, /tools): names on the left, descriptions wrapped in their own column.
 * When the terminal is too narrow for two columns, each description goes under its name.
 */
function ListBody({
  rows,
  notes = [],
  nameWidth: fixedWidth,
  nameColor = theme.glow,
  textColor = theme.ash,
}: {
  rows: [string, string][];
  notes?: string[] | undefined;
  /** Shared name column width, so several lists line up with each other. */
  nameWidth?: number;
  nameColor?: string;
  textColor?: string | undefined;
}) {
  const width = useWidth();
  const nameWidth = fixedWidth ?? Math.max(...rows.map(([name]) => displayWidth(name))) + 2;
  const twoColumns = width - nameWidth >= 24;
  return (
    <Box flexDirection="column">
      {rows.map(([name, description], i) => {
        // A "- " bullet hangs: its wrapped lines start under the text, not under the dash.
        const bullet: Seg[] = description.startsWith("- ") ? [{ text: "- ", color: textColor }] : [];
        const text = bullet.length ? description.slice(2) : description;
        return twoColumns ? (
          <Rich key={i} prefix={[{ text: padTo(name, nameWidth), color: nameColor }, ...bullet]} segs={[{ text, color: textColor }]} />
        ) : (
          <Box key={i} flexDirection="column">
            {name ? <Rich segs={[{ text: name, color: nameColor }]} /> : null}
            <Rich prefix={[...INDENT, ...bullet]} segs={[{ text, color: textColor }]} />
          </Box>
        );
      })}
      {notes.map((note, i) => (
        <Box key={`note-${i}`} marginTop={i === 0 ? 1 : 0}>
          <Rich segs={[{ text: note, color: theme.ash }]} />
        </Box>
      ))}
    </Box>
  );
}

/** Children two columns in from the left, wrapped to what is left. */
function Indented({ children }: { children: React.ReactNode }) {
  const width = useWidth();
  return (
    <Box marginLeft={2} flexDirection="column">
      <Within width={Math.max(1, width - 2)}>{children}</Within>
    </Box>
  );
}

const HELP_NAME_WIDTH = Math.max(...COMMAND_DOCS.map((d) => displayWidth(d.syntax))) + 2;

/** /help: every command the terminal accepts, in its group with a one-line purpose, then how chat and paths work. */
export function HelpOverview({ guide = false }: { guide?: boolean }) {
  const byName = new Map(COMMAND_DOCS.map((d) => [d.name, d]));
  const footer = guide ? GUIDE_FOOTER : HELP_FOOTER;
  return (
    <Card borderColor={theme.smoke}>
      <Rich segs={[{ text: guide ? "Ember guides" : "Ember commands", bold: true, color: theme.glow }]} />
      {HELP_GROUPS.map((group) => (
        <Box key={group.title} flexDirection="column" marginTop={1}>
          <Rich segs={[{ text: group.title, bold: true }]} />
          <Indented>
            <ListBody
              nameWidth={HELP_NAME_WIDTH}
              rows={group.commands.map((name): [string, string] => {
                const d = byName.get(name)!;
                return [d.syntax, d.purpose];
              })}
            />
          </Indented>
        </Box>
      ))}
      <Box flexDirection="column" marginTop={1}>
        {footer.map((line, i) => (
          <Rich key={i} segs={[{ text: line, color: i === footer.length - 1 ? theme.glow : theme.ash }]} />
        ))}
      </Box>
    </Card>
  );
}

/**
 * /guide <command>: "In plain words" (what it does, when to use it, syntax, an example, the answer
 * and notes), then "How it works" (what is read and sent, the prompt format, limits, redaction,
 * how the answer is read).
 */
export function GuideDetail({ doc }: { doc: CommandDoc }) {
  const rows: [string, string][] = [
    ["What it does", doc.what],
    ["When to use", doc.when],
    ["Syntax", doc.syntax],
    ["Arguments", doc.args],
    ["Example", doc.example],
    ["Answer", doc.answer],
    ...doc.notes.map((note, i): [string, string] => [i === 0 ? "Notes" : "", `- ${note}`]),
  ];
  return (
    <Card borderColor={theme.smoke}>
      <Rich segs={[{ text: doc.syntax, bold: true, color: theme.glow }, { text: `  ${doc.purpose}`, color: theme.ash }]} />
      <Box marginTop={1} flexDirection="column">
        <Rich segs={[{ text: "In plain words", bold: true }]} />
        <Indented>
          <ListBody rows={rows} nameColor={theme.ash} textColor={undefined} />
        </Indented>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Rich segs={[{ text: "How it works", bold: true }]} />
        <Indented>
          {doc.how.map((point, i) => (
            <Rich key={i} prefix={[{ text: "- ", color: theme.ash }]} segs={[{ text: point }]} />
          ))}
        </Indented>
      </Box>
    </Card>
  );
}

/**
 * A finished /check or /review as it is kept in the chat, in plain words: what was checked and what
 * Ember found. The JSON format instruction and the JSON reply are left out on purpose.
 */
export function rememberedCheck(
  title: string,
  checked: string,
  verdict: Verdict | null,
  answer: string,
): { user: string; assistant: string } {
  const what = title.startsWith("Review of ") ? `Review this code for security problems (${title.slice(10)}):` : "Check this text for security problems:";
  const user = checked ? `${what}\n${checked}` : title;
  if (!verdict) return { user, assistant: answer };
  if (verdict.findings.length === 0) return { user, assistant: `Result: ${verdict.verdict.toUpperCase()}, no findings.` };
  const lines = verdict.findings.map(
    (f) => `- ${f.category} (${f.severity}): ${f.evidence}${f.fix ? ` Fix: ${f.fix}` : ""}`,
  );
  return { user, assistant: [`Result: ${verdict.verdict.toUpperCase()}.`, ...lines].join("\n") };
}

/** The task's word and when it started; the status line counts from here. */
export type Task = { word: string; started: number };

/** The dim line a finished task leaves in the transcript: "✻ Pondering · done in 12s". */
export function finishedLine(task: Task, end: number, stopped = false): string {
  return `${doneGlyph()}${STAR_GAP}${task.word} · ${stopped ? "stopped after" : "done in"} ${formatElapsed(end - task.started)}`;
}

/**
 * The status line while the model works: an animated spark, the task's word and its real elapsed
 * time ("✶ Pondering… 4s"), then what a scan is on and, when Esc stops it, a short hint. Only the
 * spark moves (a steady 150 ms beat) and the seconds tick; the word stays for the whole task. Its
 * timer lives here, so only this line redraws, and it stops when the line unmounts.
 */
export function ThinkingStatus({
  task,
  detail,
  escHint,
  now = Date.now,
  frames = spinnerFrames(),
}: {
  task: Task;
  detail?: string | null;
  escHint?: boolean;
  now?: () => number;
  frames?: readonly string[];
}) {
  const [frame, setFrame] = useState(0);
  const [elapsed, setElapsed] = useState(() => now() - task.started);
  useEffect(() => {
    const spin = setInterval(() => {
      setFrame((f) => (f + 1) % frames.length);
      setElapsed(now() - task.started);
    }, SPINNER_INTERVAL_MS);
    return () => clearInterval(spin);
  }, [frames.length, now, task.started]);
  return (
    <Rich
      prefix={[{ text: `${frames[frame % frames.length]}${STAR_GAP}`, color: theme.ember }]}
      segs={[
        { text: `${task.word}… `, color: theme.glow },
        { text: formatElapsed(elapsed), color: theme.ash },
        ...(detail ? [{ text: ` · ${clean(detail)}`, color: theme.ash }] : []),
        ...(escHint ? [{ text: "  (Esc to stop)", color: theme.ash }] : []),
      ]}
    />
  );
}

/** What /mode says and which mode it leaves on. With no argument it only reports the mode. */
export function modeCommand(arg: string, current: Mode): { mode: Mode; message: string } {
  if (!arg.trim()) return { mode: current, message: `Mode: ${current}. Use /mode quick or /mode deep.` };
  const next = parseMode(arg);
  if (!next) return { mode: current, message: `Unknown mode ${JSON.stringify(arg.trim())}. Use /mode quick or /mode deep.` };
  return {
    mode: next,
    message:
      next === "deep"
        ? "Deep mode: the model thinks before it answers. Slower, more careful reviews."
        : "Quick mode: fast, short answers with thinking off.",
  };
}

/** What /explain shows when there is no local note for the id: how to build the notes, nothing else. */
export function missingCweMessage(id: string, dir: string = defaultCweDir()): string {
  const build =
    "Build the notes from MITRE's CWE list: download cwec_latest.xml.zip from https://cwe.mitre.org/data/downloads.html " +
    "into data/raw/cwe/, then from llm/ run: python -m ember.reference cwe ../data/raw/cwe/cwec_latest.xml.zip ../data/reference/cwe " +
    "(see llm/README.md, Reference notes). EMBER_REFERENCE_DIR can point at another folder that holds a cwe/ subfolder.";
  return existsSync(dir)
    ? `No MITRE note for ${id} in ${dir} (it may be deprecated, or the notes are older). ${build}`
    : `No MITRE CWE notes on this computer (looked in ${dir}). ${build}`;
}

function HeaderText({ options, mode, model }: { options: StartReplOptions; mode: Mode; model: string }) {
  const width = useWidth();
  return (
    <>
      <Rich segs={[{ text: productName, bold: true, color: theme.glow }, { text: ` · ${tagline}`, color: theme.ash }]} />
      <Rich
        segs={[
          { text: `${clean(headerProviderName(options.provider, options.baseURL))} · ${clean(model)} · `, color: theme.ash },
          { text: `${mode} mode`, color: mode === "deep" ? theme.glow : theme.ash },
        ]}
      />
      {/* One line: a long workspace path loses folders from the front, never its own name. */}
      <Text color={theme.ash}>{fitPathStart(clean(options.cwd), width)}</Text>
      {joinFit(HEADER_COMMANDS, " · ", width).map((line) => (
        <Text key={line} color={theme.ash}>
          {line}
        </Text>
      ))}
    </>
  );
}

function Header({ options, mode, model }: { options: StartReplOptions; mode: Mode; model: string }) {
  return (
    <Card borderColor={theme.smoke}>
      <FlameBox>
        <HeaderText options={options} mode={mode} model={model} />
      </FlameBox>
    </Card>
  );
}

const prefixOf = (text: string, color: string, bold = false): Seg[] => [{ text: `${text} `, color, bold }];

export function Entry({ entry }: { entry: ChatEntry }) {
  const width = useWidth();
  if (entry.role === "verdict") return <VerdictCard verdict={entry.verdict} />;
  if (entry.role === "table") return <ResultTable result={entry.result} />;
  if (entry.role === "cwe") return <CweCard note={entry.note} />;
  if (entry.role === "help") return entry.doc ? <GuideDetail doc={entry.doc} /> : <HelpOverview guide={Boolean(entry.guide)} />;
  if (entry.role === "list") {
    return (
      <Box>
        <Box width={2} flexShrink={0}>
          <Text color={theme.ash}>{glyph.system}</Text>
        </Box>
        <Within width={Math.max(1, width - 2)}>
          <ListBody rows={entry.rows} notes={entry.notes} />
        </Within>
      </Box>
    );
  }
  const text = clean(entry.text);
  // A glyph (or indent) on the first line; every wrapped line starts under the text, not the glyph.
  switch (entry.role) {
    case "note":
      return <Rich prefix={INDENT} segs={[{ text, color: theme.ash }]} />;
    case "done":
      return <Rich segs={[{ text, color: theme.ash }]} />;
    case "user":
      return <Rich prefix={prefixOf(glyph.user, theme.user)} segs={[{ text, color: theme.user }]} />;
    case "assistant":
      return <Rich prefix={prefixOf(glyph.assistant, theme.ember)} segs={text} />;
    case "error":
      return <Rich prefix={prefixOf(glyph.error, theme.unsafe, true)} segs={[{ text, color: theme.unsafe }]} />;
    default:
      return <Rich prefix={prefixOf(glyph.system, theme.ash)} segs={[{ text, color: theme.ash }]} />;
  }
}

/** The entry with every API key Ember knows about replaced by [redacted]. */
export function redactEntry(entry: ChatEntry): ChatEntry {
  if ("text" in entry && entry.role !== "verdict") return { ...entry, text: redactApiKeys(entry.text) };
  if (entry.role === "verdict") {
    return {
      ...entry,
      text: redactApiKeys(entry.text),
      verdict: {
        ...entry.verdict,
        findings: entry.verdict.findings.map((f) => ({
          ...f,
          category: redactApiKeys(f.category),
          evidence: redactApiKeys(f.evidence),
          fix: redactApiKeys(f.fix),
        })),
      },
    };
  }
  return entry;
}

/** Shown once, after the first plain chat message, when the model is an Ember size. */
export const SPECIALIST_HINT =
  "Ember models are trained for security checks, not general chat. Use /check <text>, /review <path> or /scan <folder>; " +
  "for everyday questions, or code quality and style, switch to a general model with /model (for example qwen3.5:2b).";

/** The dim transcript line after a y/N answer: "answered y · allowed write_file". */
export function answerLine(keyLabel: string, yes: boolean, action: string): string {
  return `answered ${keyLabel} · ${yes ? "allowed" : "denied"} ${action}`.trimEnd();
}

/** How a key press is shown in the answer line: the letter itself, or (Enter) / (Esc). */
export function keyLabel(value: string, key: { return?: boolean; escape?: boolean }): string {
  if (key.return) return "(Enter)";
  if (key.escape) return "(Esc)";
  const shown = clean(value).replace(/\s+/g, " ").trim();
  return shown ? shown.slice(0, 8) : "(key)";
}

type PendingConfirm = { title: string; body: string; answer: (yes: boolean, key: string) => void };
type PendingTool = { name: string; input: Record<string, unknown>; answer: (yes: boolean, key: string) => void };

/** A y/N question in a rounded box. Only y says yes; Enter, Esc and any other letter say no. */
export function ConfirmPrompt({ pending, question = "Allow?" }: { pending: PendingConfirm; question?: string }) {
  useInput((value, key) => {
    if (value.toLowerCase() === "y") pending.answer(true, keyLabel(value, key));
    else if (value || key.return || key.escape) pending.answer(false, keyLabel(value, key));
  });
  return (
    <Card borderColor={theme.unsafe} marginBottom={1}>
      <Rich segs={[{ text: clean(pending.title), bold: true, color: theme.glow }]} />
      <Rich segs={clean(pending.body) || "(empty)"} />
      <Rich segs={[{ text: question }, { text: " [y/N]", bold: true, color: theme.glow }]} />
    </Card>
  );
}

/** The y/N question shown before a file write or shell command. Only y allows it. */
export function ToolConfirm({ pending }: { pending: PendingTool }) {
  const { title, body } = describeToolCall(pending.name, pending.input);
  return <ConfirmPrompt pending={{ title, body, answer: pending.answer }} />;
}

export type ReplExit = "exit" | "setup";

/** The last /model menu entry. */
export const CHANGE_PROVIDER = "Change provider (rerun setup)";
/** The /model menu entry for a model the list does not show. */
export const TYPE_MODEL = "Type a model name…";

type PendingMenu = { list: ModelList; current: string; provider: string };

/** What the /model menu chose: a model to switch to, or setup (another provider). */
export type MenuPick = { kind: "model"; model: string } | { kind: "setup" };

/**
 * /model: switch to another model of the same provider (same key, conversation kept), type a
 * model name the list does not show, or rerun setup to change provider. Every model in the list
 * is offered (the list scrolls); the current one is marked and the cursor starts on it.
 */
export function ModelMenu({
  menu,
  onPick,
  onCancel,
}: {
  menu: PendingMenu;
  onPick: (pick: MenuPick) => void;
  onCancel: () => void;
}) {
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  useInput((_value, key) => {
    if (!key.escape) return;
    // Esc while typing goes back to the list; Esc on the list keeps the current model.
    if (typing) {
      setTyping(false);
      setTyped("");
    } else onCancel();
  });
  const { list, current, provider } = menu;
  const items = [
    ...list.models.map((m) => {
      const marks = [m === current ? "current" : "", m === list.recommended ? "recommended" : ""].filter(Boolean);
      return { label: m, ...(marks.length ? { note: marks.join(", ") } : {}) };
    }),
    { label: TYPE_MODEL },
    { label: CHANGE_PROVIDER },
  ];
  return (
    <Card borderColor={theme.ember} marginBottom={1}>
      <Rich segs={[{ text: `Switch model (same provider: ${clean(provider)})`, bold: true, color: theme.glow }]} />
      {typing ? (
        <>
          <Rich segs={[{ text: `Type the model id exactly as ${clean(provider)} names it, then Enter.`, color: theme.ash }]} />
          <Box borderStyle="round" borderColor={theme.ember} paddingX={1} marginTop={1}>
            <Text color={theme.ember}>{glyph.prompt}</Text>
            <TextInput
              value={typed}
              onChange={setTyped}
              onSubmit={(v) => {
                const name = v.trim();
                if (name) onPick({ kind: "model", model: name });
              }}
            />
          </Box>
          <Box marginTop={1}>
            <Rich segs={[{ text: "Enter switches · Esc goes back to the list", color: theme.ash }]} />
          </Box>
        </>
      ) : (
        <>
          <Rich segs={[{ text: clean(list.note), color: theme.ash }]} />
          <SelectList
            items={items}
            maxVisible={10}
            initial={Math.max(0, list.models.indexOf(current))}
            onSelect={(i) => {
              const m = list.models[i];
              if (m !== undefined) onPick({ kind: "model", model: m });
              else if (i === list.models.length) setTyping(true);
              else onPick({ kind: "setup" });
            }}
          />
          <Box marginTop={1}>
            <Rich segs={[{ text: "↑/↓ or a number, then Enter · Esc keeps the current model", color: theme.ash }]} />
          </Box>
        </>
      )}
    </Card>
  );
}

type ReplProps = {
  agent: CodingAgent;
  options: StartReplOptions;
  onExit: (reason: ReplExit) => void;
  /** Ask y/N before tool calls. Off without a terminal (the default deny from index.ts stays). */
  interactive?: boolean;
};

type BatchItem = { label: string; progress: string; job: "agent" | "code"; load: () => Promise<string> };
type BatchControl = { cancelled: boolean; stopped: Promise<void> };

/** The interactive REPL. Exported for tests, which drive it with a fake agent and fake stdin. */
export function Repl({ agent, options, onExit, interactive = Boolean(process.stdin.isTTY) }: ReplProps) {
  const { exit } = useApp();
  const [entries, setEntries] = useState<ChatEntry[]>([
    { role: "system", text: "Ready. Type a question, or try /check and /review. /help lists every command." },
  ]);
  const [input, setInput] = useState("");
  // Bumped by /clear: the transcript starts over (with the header) below what is already printed.
  const [cleared, setCleared] = useState(0);
  const [inputKey, setInputKey] = useState(0);
  const [isBusy, setIsBusy] = useState(false);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(agent.mode);
  const [hinted, setHinted] = useState(false);
  const [model, setModel] = useState(options.model);
  const [menu, setMenu] = useState<PendingMenu | null>(null);
  // The running task (its word and start) and the previous task's word, so the next one differs.
  const [task, setTask] = useState<Task | null>(null);
  const taskRef = useRef<Task | null>(null);
  const lastVerb = useRef<string | null>(null);
  const lastResult = useRef<LastResult | null>(null);
  const history = useRef(new InputHistory());
  // Set while a check, /review, /scan or /check-config runs; calling it (Esc) stops it.
  const cancelBatch = useRef<(() => void) | null>(null);
  // A model the provider's list did not show, switched to anyway: until a request to it succeeds,
  // a failed request offers to switch back to the model before it.
  const unverified = useRef<{ model: string; previous: string } | null>(null);
  const [cancellable, setCancellable] = useState(false);

  const columns = useColumns();
  // Nothing on screen shows an API key: your own line, the model's reply and its findings included.
  const push = useCallback((...more: ChatEntry[]) => setEntries((current) => [...current, ...more.map(redactEntry)]), []);
  const say = useCallback((text: string) => push({ role: "system", text }), [push]);
  // Errors get their own marker and color, so they do not read like a normal reply. No API key is
  // ever shown: any key from the environment or agent/.env in the text is replaced first.
  const sayError = useCallback((text: string) => push({ role: "error", text: redactApiKeys(text) }), [push]);

  // A task (a question, a check, a review, a scan) gets one word for its whole run.
  const beginTask = useCallback(() => {
    const t: Task = { word: nextVerb(lastVerb.current), started: Date.now() };
    lastVerb.current = t.word;
    taskRef.current = t;
    setTask(t);
  }, []);
  // When it ends, the live line goes and a dim finished line stays: "✻ Pondering · done in 12s".
  const endTask = useCallback(
    (stopped = false, leaveLine = true) => {
      const t = taskRef.current;
      taskRef.current = null;
      setTask(null);
      if (t && leaveLine) push({ role: "done", text: finishedLine(t, Date.now(), stopped) });
    },
    [push],
  );

  useInput((value, key) => {
    if (key.ctrl && value === "c") {
      exit();
      return;
    }
    if (confirm || menu) return; // the y/N box or the /model menu owns the keys (Esc there is not "quit")
    if (key.escape) {
      if (cancelBatch.current) cancelBatch.current();
      else if (!isBusy) exit();
      return;
    }
    if (key.upArrow || key.downArrow) {
      const next = key.upArrow ? history.current.up(input) : history.current.down();
      if (next !== null) {
        setInput(next);
        setInputKey((k) => k + 1); // remount the input so the cursor lands at the end
      }
    }
  });

  // Ask a y/N question; the answer is written to the transcript as a dim line.
  const askConfirm = useCallback(
    (title: string, body: string, action: string) =>
      new Promise<boolean>((resolve) => {
        let settled = false;
        setConfirm({
          title,
          body,
          answer: (yes, key) => {
            if (settled) return;
            settled = true;
            setConfirm(null);
            push({ role: "note", text: answerLine(key, yes, action) });
            resolve(yes);
          },
        });
      }),
    [push],
  );

  // Every write_file / run_shell call waits here for a y/N answer from the user. Without a
  // terminal there is nobody to ask, so the default set in index.ts (deny unless --allow-tools) stays.
  useEffect(() => {
    if (!interactive) return undefined;
    agent.setConfirmTool((name, toolInput) => {
      const { title, body } = describeToolCall(name, toolInput);
      return askConfirm(title, body, name);
    });
    return () => agent.setConfirmTool(undefined);
  }, [agent, askConfirm, interactive]);

  const ask = useCallback(
    async (prompt: string, security: boolean, title = "", checked = "", job?: SecurityJob) => {
      setIsBusy(true);
      beginTask();
      let ended = false;
      const end = (stopped = false) => {
        if (!ended) endTask(stopped);
        ended = true;
      };
      // A check is one stateless request, so Esc can stop waiting for it. A chat turn can still call
      // tools and add to the conversation, so it runs to the end.
      let stop: Promise<null> = new Promise(() => {});
      if (security) {
        stop = new Promise<null>((resolve) => {
          cancelBatch.current = () => resolve(null);
        });
        setCancellable(true);
      }
      let offerBack: { model: string; previous: string } | null = null;
      try {
        // A /check or /review of a long input on a local model goes in parts (checkSecurityText).
        let parts = 1;
        const runCheck = async () => {
          if (!job) return agent.check(prompt);
          const r = await checkSecurityText(agent, job, checked);
          parts = r.parts;
          return r;
        };
        const result = security ? await Promise.race([runCheck(), stop]) : await agent.runTurn(prompt);
        if (!result) {
          end(true);
          say("Stopped. The answer to that check will not be shown.");
          return;
        }
        end();
        if (unverified.current?.model === agent.model) unverified.current = null; // the provider took it
        const verdict = security ? parseVerdict(result.text) : null;
        if (verdict) lastResult.current = { kind: "verdict", title, verdict };
        // What is shown: never <think> tags or a line repeated over and over (providers already drop
        // them; this also covers any other agent). Nothing left gives a short dim note instead.
        const answer = cleanReply(result.text);
        // A follow-up question ("why?", "how do I fix it?") should know what was just checked.
        // It is kept in plain words, not as the JSON exchange: a small model that sees its own JSON
        // verdict in the chat answers the next plain question in JSON too.
        if (security && answer) {
          const memo = rememberedCheck(title, checked, verdict, answer);
          agent.remember?.(memo.user, memo.assistant);
        }
        push(
          verdict
            ? { role: "verdict", text: result.text, verdict }
            : answer
              ? { role: "assistant", text: answer }
              : { role: "note", text: emptyAnswerNote(isEmberSizeName(agent.model ?? options.model)) },
        );
        if (parts > 1) push({ role: "note", text: partsNote(parts) });
      } catch (error) {
        end();
        sayError(error instanceof Error ? error.message : String(error));
        if (unverified.current?.model === agent.model) offerBack = unverified.current;
      } finally {
        end();
        if (security) {
          cancelBatch.current = null;
          setCancellable(false);
        }
        setIsBusy(false);
      }
      // The provider refused a request to a model its list did not show: offer the previous one back.
      if (offerBack) {
        unverified.current = null;
        const back = offerBack.previous;
        const yes = await askConfirm(
          `Switch back to ${back}?`,
          `${offerBack.model} was not in the provider's list, and the provider's answer is above.`,
          `switching back to ${back}`,
        );
        if (yes) {
          agent.setModel(back);
          setModel(back);
          say(`Switched back to ${back}. The conversation continues.`);
        }
      }
    },
    [agent, askConfirm, beginTask, endTask, options.model, push, say, sayError],
  );

  // Resolve a typed path; anything outside the workspace needs a yes first, and the question comes
  // before any file system access to that path. UNC and device paths are refused. Null when refused.
  const reachable = useCallback(
    async (typed: string, question: string): Promise<{ fullPath: string; isDir: boolean } | null> => {
      const { fullPath, outside } = resolveUserPath(options.cwd, typed);
      if (outside) {
        const ok = await askConfirm(question, fullPath, `reading ${fullPath}`);
        if (!ok) return null;
      }
      let isDir: boolean;
      try {
        const info = statSync(fullPath);
        if (!info.isFile() && !info.isDirectory()) throw new Error(`Not a file or folder: ${fullPath}`);
        isDir = info.isDirectory();
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Not a file")) throw error;
        throw new Error(`No such file or folder: ${fullPath}`);
      }
      return { fullPath, isDir };
    },
    [askConfirm, options.cwd],
  );

  // A /scan or /check-config run: busy (so nothing else can be submitted) and cancellable with Esc
  // from its first moment, including the folder walk.
  const startBatch = useCallback((): BatchControl => {
    const control = { cancelled: false, stopped: Promise.resolve() };
    control.stopped = new Promise<void>((resolve) => {
      cancelBatch.current = () => {
        control.cancelled = true;
        resolve();
      };
    });
    setIsBusy(true);
    setCancellable(true);
    beginTask();
    return control;
  }, [beginTask]);

  const endBatch = useCallback(
    (stopped = false) => {
      cancelBatch.current = null;
      setCancellable(false);
      setProgress(null);
      endTask(stopped);
      setIsBusy(false);
    },
    [endTask],
  );

  // Run one tools-free check per item, one at a time, then show one summary table. Esc stops it.
  const runBatch = useCallback(
    async (control: BatchControl, kind: TableResult["kind"], title: string, items: BatchItem[], note: string) => {
      const rows: ResultRow[] = [];
      try {
        for (const [i, item] of items.entries()) {
          if (control.cancelled) break;
          setProgress(`${item.progress} ${i + 1}/${items.length} ${item.label}`);
          try {
            const text = await item.load();
            const reply = await Promise.race([checkSecurityText(agent, item.job, text), control.stopped.then(() => null)]);
            if (control.cancelled || !reply) break;
            const verdict = parseVerdict(reply.text);
            const label = reply.parts > 1 ? `${item.label} (checked in ${reply.parts} parts)` : item.label;
            rows.push(verdict ? { label, verdict } : { label, verdict: null, error: "no verdict in the reply" });
          } catch (error) {
            rows.push({ label: item.label, verdict: null, error: error instanceof Error ? error.message : String(error) });
          }
        }
      } finally {
        endBatch(control.cancelled);
      }
      const cancelled = control.cancelled;
      const notes = [note, cancelled ? `Cancelled after ${rows.length} of ${items.length}.` : ""].filter(Boolean).join(" ");
      if (rows.length === 0) {
        say(cancelled ? `Cancelled before the first result.` : "Nothing was checked.");
        return;
      }
      const result: TableResult = notes ? { kind, title, rows, note: notes } : { kind, title, rows };
      lastResult.current = result;
      push({ role: "table", result });
    },
    [agent, endBatch, push, say],
  );

  const scanFolder = useCallback(
    async (fullPath: string) => {
      const control = startBatch();
      let selection;
      try {
        setProgress("scanning folder…");
        selection = await selectScanFiles(fullPath, { isCancelled: () => control.cancelled });
      } catch (error) {
        endBatch();
        throw error;
      }
      if (control.cancelled) {
        endBatch(true);
        say("Scan cancelled.");
        return;
      }
      const skipped = describeSkipped(selection.skipped, selection.stoppedEarly);
      if (selection.files.length === 0) {
        endBatch();
        say(`No code files to scan in ${fullPath}.${skipped ? ` ${skipped}` : ""}`);
        return;
      }
      const items: BatchItem[] = selection.files.map((rel) => ({
        label: rel,
        progress: "reviewing",
        job: "code",
        load: () => readReviewFile(path.join(fullPath, rel)),
      }));
      await runBatch(control, "scan", `Scan of ${fullPath}`, items, skipped);
    },
    [endBatch, runBatch, say, startBatch],
  );

  const reviewPath = useCallback(
    async (typed: string) => {
      const target = await reachable(typed, "Read a file outside the workspace?");
      if (!target) return;
      if (target.isDir) {
        await scanFolder(target.fullPath);
        return;
      }
      const text = await readReviewFile(target.fullPath);
      await ask(buildSecurityPrompt("code", text), true, `Review of ${target.fullPath}`, text, "code");
    },
    [ask, reachable, scanFolder],
  );

  const checkConfig = useCallback(
    async (typed: string) => {
      const target = await reachable(typed, "Read a config file outside the workspace?");
      if (!target) return;
      if (target.isDir) throw new Error(`${target.fullPath} is a folder. /check-config needs a JSON file.`);
      const all = parseToolsConfig(await readReviewFile(target.fullPath));
      const chosen = all.slice(0, MAX_CONFIG_ITEMS);
      // Show exactly what is sent for each server entry: its launch line with credentials redacted.
      const servers = chosen.filter((item) => item.kind === "server");
      if (servers.length) {
        push(
          ...servers.map((item): ChatEntry => ({
            role: "note",
            text: `sending ${item.text.split("\n").slice(1).join("; ") || item.name} (server ${item.name})`,
          })),
        );
      }
      const items: BatchItem[] = chosen.map((item) => ({
        label: item.kind === "server" ? `${item.name} (server)` : item.name,
        progress: "checking",
        job: "agent",
        load: async () => item.text,
      }));
      const extra = all.length - items.length;
      const note = extra > 0 ? `Skipped ${extra} more over the ${MAX_CONFIG_ITEMS}-item limit.` : "";
      await runBatch(startBatch(), "config", `Tools in ${target.fullPath}`, items, note);
    },
    [push, reachable, runBatch, startBatch],
  );

  const save = useCallback(
    async (arg: string) => {
      const result = lastResult.current;
      if (!result) {
        say("Nothing to save yet. Run /check, /review, /scan or /check-config first.");
        return;
      }
      const name = parsePathArg(arg) || defaultReportName();
      let fullPath: string;
      try {
        // resolveUserPath refuses UNC/device paths and answers "outside" from the text alone, so an
        // outside path is never touched; only an inside one is then checked for links.
        if (resolveUserPath(options.cwd, name).outside) throw new Error("outside");
        fullPath = resolveWithinCwd(options.cwd, name);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("UNC")) throw error;
        throw new Error(`Reports are saved inside the workspace; ${name} is outside it.`);
      }
      const exists = existsSync(fullPath);
      if (exists) {
        if (!statSync(fullPath).isFile()) throw new Error(`${fullPath} is not a file.`);
        const ok = await askConfirm(`Overwrite ${name}?`, fullPath, `overwriting ${name}`);
        if (!ok) return;
      }
      await mkdir(path.dirname(fullPath), { recursive: true });
      // A report is meant to be shared: no API key goes into it, even one pasted into /check.
      await writeFile(fullPath, redactApiKeys(reportMarkdown(result)), { encoding: "utf8", flag: exists ? "w" : "wx" });
      say(`Saved the report to ${fullPath}.`);
    },
    [askConfirm, options.cwd, say],
  );

  // Same provider, same key: only the model name in each request changes. The conversation stays.
  const switchModel = useCallback(
    (name: string) => {
      try {
        agent.setModel(name);
      } catch (error) {
        sayError(error instanceof Error ? error.message : String(error));
        return;
      }
      setModel(name);
      say(`Switched to ${name} for this session. The conversation continues; /clear starts fresh.`);
    },
    [agent, say, sayError],
  );

  // Switch, noting a model the provider's live list does not show.
  const switchTo = useCallback(
    (wanted: string, list: ModelList) => {
      const previous = agent.model ?? model;
      if (wanted === previous) {
        say(`Kept ${previous}.`);
        return;
      }
      const unlisted = list.source === "live" && !list.models.includes(wanted);
      if (unlisted) say(`${wanted} is not in the provider's list; switching anyway.`);
      switchModel(wanted);
      if (agent.model === wanted) unverified.current = unlisted ? { model: wanted, previous } : null;
    },
    [agent, model, say, switchModel],
  );

  const submit = useCallback(
    async (value: string) => {
      const line = value.trim();
      if (!line || isBusy || confirm || menu) return;
      setInput("");
      history.current.push(line);
      const [command = ""] = line.split(/\s+/);
      const arg = line.slice(command.length).trim();
      const fail = (error: unknown) => sayError(error instanceof Error ? error.message : String(error));

      switch (command) {
        case "/exit":
          exit();
          return;
        case "/model": {
          if (!options.listModels) {
            onExit("setup");
            exit();
            return;
          }
          push({ role: "user", text: line });
          setIsBusy(true);
          beginTask();
          setProgress("loading the model list");
          let list: ModelList;
          try {
            list = await options.listModels();
          } catch (error) {
            fail(error);
            return;
          } finally {
            setProgress(null);
            endTask(false, false); // loading a list leaves no finished line
            setIsBusy(false);
          }
          const wanted = parsePathArg(arg);
          if (!wanted) {
            setMenu({ list, current: agent.model ?? model, provider: headerProviderName(options.provider, options.baseURL) });
            return;
          }
          // /model <name>: switch straight to it. A name the provider's list does not show is used
          // anyway (the list can lag behind new models); a refusal on the first request offers the
          // previous model back.
          switchTo(wanted, list);
          return;
        }
        case "/mode": {
          const r = modeCommand(arg, agent.mode);
          agent.setMode(r.mode);
          setMode(r.mode);
          push({ role: "user", text: line }, { role: "system", text: r.message });
          return;
        }
        case "/clear":
          agent.clear();
          setCleared((n) => n + 1);
          setEntries([{ role: "system", text: "Conversation cleared." }]);
          return;
        case "/help":
        case "/guide": {
          push({ role: "user", text: line });
          // /help alone lists every command. /guide <command> is one command's guide; /help <command>
          // still works the same way, so the old habit keeps working.
          if (!arg) {
            push(command === "/help" ? { role: "help" } : { role: "help", guide: true });
            return;
          }
          const doc = commandDoc(arg.split(/\s+/)[0]!);
          if (doc) push({ role: "help", doc });
          else sayError(unknownHelpMessage(arg));
          return;
        }
        case "/tools":
          push(
            { role: "user", text: line },
            { role: "list", rows: toolDefinitions.map((t): [string, string] => [t.name, t.description]) },
          );
          return;
        case "/check":
          push({ role: "user", text: line });
          try {
            await ask(buildSecurityPrompt("agent", arg), true, `Check of: ${arg.slice(0, 80)}`, arg, "agent");
          } catch (error) {
            fail(error);
          }
          return;
        case "/review":
        case "/scan":
        case "/check-config": {
          push({ role: "user", text: line });
          const typed = parsePathArg(arg);
          if (!typed) {
            say(`Usage: ${command} <${command === "/scan" ? "folder" : command === "/review" ? "path" : "file"}>`);
            return;
          }
          try {
            if (command === "/check-config") await checkConfig(typed);
            else if (command === "/review") await reviewPath(typed);
            else {
              const target = await reachable(typed, "Scan a folder outside the workspace?");
              if (!target) return;
              if (!target.isDir) throw new Error(`${target.fullPath} is a file. Use /review for one file.`);
              await scanFolder(target.fullPath);
            }
          } catch (error) {
            fail(error);
          }
          return;
        }
        case "/explain": {
          push({ role: "user", text: line });
          const id = normalizeCategory(parsePathArg(arg));
          if (!/^CWE-\d+$/.test(id)) {
            say("Usage: /explain <CWE-id>, for example /explain CWE-89");
            return;
          }
          const note = lookupCwe(id);
          if (note) push({ role: "cwe", note });
          else say(missingCweMessage(id));
          return;
        }
        case "/save":
          push({ role: "user", text: line });
          try {
            await save(arg);
          } catch (error) {
            fail(error);
          }
          return;
        default: {
          push({ role: "user", text: line });
          // "/frobnicate" is a mistyped command, not a chat message (a path like /etc/x has a second slash).
          if (/^\/[A-Za-z][\w-]*$/.test(command) && !KNOWN_COMMANDS.has(command)) {
            sayError(`Unknown command ${command}. /help lists commands.`);
            return;
          }
          const route = detectSecurityRoute(line, options.cwd);
          if (route) {
            push({
              role: "note",
              text:
                route.kind === "scan"
                  ? `scanning ${route.fullPath} for security (up to ${MAX_SCAN_FILES} files)`
                  : `reviewing ${route.fullPath} for security`,
            });
            try {
              await reviewPath(route.typed);
            } catch (error) {
              fail(error);
            }
            return;
          }
          await ask(line, false);
          if (!hinted && isEmberSizeName(model)) {
            setHinted(true);
            say(SPECIALIST_HINT);
          }
        }
      }
    },
    [agent, ask, checkConfig, confirm, exit, hinted, isBusy, model, onExit, options, push, reachable, reviewPath, save, say, sayError, scanFolder, switchModel, switchTo],
  );

  const width = Math.max(1, columns - 2); // inside the one-column padding on each side
  // The header and every finished message are printed once, above the live area, and never redrawn.
  // Only the live area (a question, a menu, the thinking line and the input box) redraws. Redrawing
  // the whole transcript on every spinner tick left stale copies of the thinking line in the
  // terminal's scrollback once the screen was full, because lines that have scrolled off the top
  // cannot be erased.
  const printed = useMemo(
    () => [
      { key: `header-${cleared}`, entry: null as ChatEntry | null },
      ...entries.map((entry, i) => ({ key: `${cleared}-${i}`, entry })),
    ],
    [entries, cleared],
  );
  return (
    <>
      <Static key={cleared} items={printed}>
        {(item) => (
          <Box key={item.key} paddingX={1} marginBottom={1} flexDirection="column">
            <Within width={width}>
              {item.entry ? <Entry entry={item.entry} /> : <Header options={options} mode={mode} model={model} />}
            </Within>
          </Box>
        )}
      </Static>
    <Box flexDirection="column" paddingX={1}>
      <Within width={width}>
        {confirm ? <ConfirmPrompt pending={confirm} /> : null}
        {menu ? (
          <ModelMenu
            menu={menu}
            onCancel={() => {
              setMenu(null);
              say(`Kept ${model}.`);
            }}
            onPick={(picked) => {
              setMenu(null);
              if (picked.kind === "setup") {
                onExit("setup");
                exit();
              } else switchTo(picked.model, menu.list);
            }}
          />
        ) : null}
        {isBusy && !confirm ? (
          // Two columns short of the full width: Windows' console layer (ConPTY, used by Cursor, VS Code
          // and Windows Terminal) counts the star as two columns, and a line that wraps there leaves a
          // stale copy of itself on every tick.
          <Box marginBottom={1} width={Math.max(1, width - 2)}>
            <Within width={Math.max(1, width - 2)}>
              {task ? <ThinkingStatus task={task} detail={progress} escHint={cancellable} /> : null}
            </Within>
          </Box>
        ) : null}
        <Box borderStyle="round" borderColor={isBusy ? theme.smoke : theme.ember} paddingX={1} width={width}>
          <Text color={theme.ember}>{glyph.prompt}</Text>
          <TextInput
            key={inputKey}
            value={input}
            onChange={setInput}
            onSubmit={submit}
            focus={!confirm && !menu}
            placeholder={INPUT_PLACEHOLDER}
          />
        </Box>
        {joinFit([model, `${mode} mode`, "Esc to quit", "Up/Down for earlier inputs"], " · ", width).map((line) => (
          <Text key={line} color={theme.ash}>
            {line}
          </Text>
        ))}
      </Within>
    </Box>
    </>
  );
}

/** Run the REPL. Resolves "setup" when the user asked for /model, else "exit". */
export async function startRepl(agent: CodingAgent, options: StartReplOptions): Promise<ReplExit> {
  let reason: ReplExit = "exit";
  // Incremental rendering rewrites only the lines that changed, so the moving status line does not
  // redraw (or flicker) the rest of the screen.
  // No incremental rendering: through Windows' console layer (ConPTY) its one-line updates lose the
  // cursor by a row and leave stale copies of the thinking line. The live area is only a few lines
  // (finished messages are printed once, in <Static>), so redrawing all of it is cheap.
  const instance = render(<Repl agent={agent} options={options} onExit={(r) => (reason = r)} />);
  await instance.waitUntilExit();
  // Ink leaves the cursor at the end of its last frame ("Esc to quit"). Without a line break the
  // next screen (setup after /model, or the shell prompt) starts drawing on that same line.
  process.stdout.write("\n");
  return reason;
}
