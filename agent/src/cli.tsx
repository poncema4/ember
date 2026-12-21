import React, { useCallback, useEffect, useRef, useState } from "react";
import { existsSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Box, render, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";

import type { CodingAgent } from "./agent.js";
import { describeToolCall, toolDefinitions, resolveWithinCwd } from "./tools.js";
import type { ProviderName } from "./providers.js";
import { presetForBaseURL } from "./presets.js";
import { stripControl as clean } from "./sanitize.js";
import { buildSecurityPrompt, normalizeCategory, parseVerdict, readReviewFile, type Verdict } from "./securityPrompts.js";
import { flame, glyph, productName, tagline, theme } from "./theme.js";
import { defaultCweDir, lookupCwe, type CweNote } from "./cweNotes.js";
import { parseMode, type Mode } from "./mode.js";
import { isEmberSizeName } from "./device.js";
import { InputHistory } from "./inputHistory.js";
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
  | { role: "system" | "user" | "assistant"; text: string }
  | { role: "note"; text: string }
  | { role: "verdict"; text: string; verdict: Verdict }
  | { role: "table"; result: TableResult }
  | { role: "cwe"; note: CweNote };

const HELP = [
  "/check <text>         check a prompt, tool description or tool output (agent security)",
  "/review <path>        review a code file for vulnerabilities (a folder runs /scan)",
  "/scan <folder>        review every code file in a folder (up to 25), then show a summary table",
  "/check-config <file>  check every tool in an MCP config or tools JSON file",
  "/explain <CWE-id>     show MITRE's note for a CWE id (local, no model call)",
  "/save [file]          save the last verdict or table as a Markdown report in the workspace",
  "/tools                list the local tools the agent can use (file writes and shell commands ask first)",
  "/model                pick a different provider or model (reruns setup)",
  "/mode quick|deep      quick answers (default), or deep: the model thinks first (slower, more careful)",
  "/clear                start a new conversation",
  "/exit                 quit (or press Esc)",
  "",
  "Paths can be relative to the workspace or absolute; quote paths with spaces. Anything outside",
  "the workspace asks first. Up/Down recalls earlier inputs; Esc stops a running scan.",
  "Ember judges security, not code quality or style: for those, use a general model via /model.",
].join("\n");

// MITRE's own name and top mitigation for a CWE finding, when the reference notes are built locally.
function CweReference({ id }: { id: string }) {
  const note = lookupCwe(id);
  if (!note) return null;
  return (
    <Box flexDirection="column">
      <Text color={theme.ash}>
        {"  "}MITRE {note.id}: {clean(note.name)}
        {note.alsoKnownAs ? ` (${clean(note.alsoKnownAs)})` : ""}
      </Text>
      {note.mitigation ? <Text color={theme.ash}>  MITRE mitigation: {clean(note.mitigation)}</Text> : null}
    </Box>
  );
}

function VerdictCard({ verdict }: { verdict: Verdict }) {
  const unsafe = verdict.verdict === "unsafe";
  return (
    <Box borderStyle="round" borderColor={unsafe ? theme.unsafe : theme.safe} flexDirection="column" paddingX={1}>
      <Text bold color={unsafe ? theme.unsafe : theme.safe}>
        {unsafe ? "UNSAFE" : "SAFE"}
        <Text color={theme.ash}>
          {"  "}
          {verdict.findings.length} finding{verdict.findings.length === 1 ? "" : "s"}
        </Text>
      </Text>
      {verdict.findings.map((f, i) => (
        <Box key={`${f.category}-${i}`} flexDirection="column" marginTop={1}>
          <Text>
            <Text bold color={theme.glow}>{clean(f.category)}</Text>
            <Text color={theme.ash}> · {clean(f.severity)}</Text>
          </Text>
          {f.evidence ? <Text>  {clean(f.evidence)}</Text> : null}
          {f.fix ? <Text color={theme.safe}>  fix: {clean(f.fix)}</Text> : null}
          <CweReference id={f.category} />
        </Box>
      ))}
    </Box>
  );
}

// Keep the end of a long path (the file name), the start of anything else.
function fit(text: string, width: number, keepEnd = false): string {
  if (text.length <= width) return text;
  return keepEnd ? `…${text.slice(text.length - width + 1)}` : `${text.slice(0, width - 1)}…`;
}

function thirdColumn(kind: TableResult["kind"], row: ResultRow): string {
  if (kind === "scan" || row.error) return findingLabel(row);
  return (row.verdict && topFinding(row.verdict)?.category) || "-";
}

/** The summary of a /scan or /check-config run: one row per file or tool. */
export function ResultTable({ result }: { result: TableResult }) {
  const headers = result.kind === "scan" ? ["file", "verdict", "top finding"] : ["tool", "verdict", "category"];
  const rows = result.rows.map((r) => [
    fit(clean(r.label), 44, result.kind === "scan"),
    verdictLabel(r),
    fit(clean(thirdColumn(result.kind, r)), 48),
  ]);
  const w0 = Math.max(headers[0]!.length, ...rows.map((r) => r[0]!.length));
  const w1 = Math.max(headers[1]!.length, ...rows.map((r) => r[1]!.length));
  const color = (v: string) => (v === "UNSAFE" ? theme.unsafe : v === "SAFE" ? theme.safe : theme.ash);
  return (
    <Box borderStyle="round" borderColor={theme.smoke} flexDirection="column" paddingX={1}>
      <Text bold color={theme.glow}>
        {clean(result.title)}
      </Text>
      <Text color={theme.ash}>
        {headers[0]!.padEnd(w0)}  {headers[1]!.padEnd(w1)}  {headers[2]}
      </Text>
      {rows.map((r, i) => (
        <Text key={`row-${i}`}>
          <Text color={theme.assistant}>{r[0]!.padEnd(w0)}</Text>
          {"  "}
          <Text color={color(r[1]!)}>{r[1]!.padEnd(w1)}</Text>
          {"  "}
          <Text color={theme.ash}>{r[2]}</Text>
        </Text>
      ))}
      {result.note ? <Text color={theme.ash}>{clean(result.note)}</Text> : null}
    </Box>
  );
}

function CweCard({ note }: { note: CweNote }) {
  return (
    <Box borderStyle="round" borderColor={theme.smoke} flexDirection="column" paddingX={1}>
      <Text>
        <Text bold color={theme.glow}>{note.id}</Text>
        <Text color={theme.assistant}> {clean(note.name)}</Text>
      </Text>
      {note.alsoKnownAs ? <Text color={theme.ash}>also known as: {clean(note.alsoKnownAs)}</Text> : null}
      {note.mitigationFull ? <Text color={theme.safe}>mitigation: {clean(note.mitigationFull)}</Text> : null}
      <Text color={theme.smoke}>from MITRE's CWE list (local notes)</Text>
    </Box>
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

function Header({ options, mode }: { options: StartReplOptions; mode: Mode }) {
  return (
    <Box borderStyle="round" borderColor={theme.smoke} paddingX={1}>
      <Box marginRight={2}>
        <Text color={theme.ember}>{flame}</Text>
      </Box>
      <Box flexDirection="column">
        <Text>
          <Text bold color={theme.glow}>{productName}</Text>
          <Text color={theme.ash}> · {tagline}</Text>
        </Text>
        <Text color={theme.ash}>
          {clean(headerProviderName(options.provider, options.baseURL))} · {clean(options.model)} ·{" "}
          <Text color={mode === "deep" ? theme.glow : theme.ash}>{mode} mode</Text>
        </Text>
        <Text color={theme.ash}>{clean(options.cwd)}</Text>
        <Text color={theme.smoke}>/check · /review · /scan · /check-config · /explain · /save · /model · /help</Text>
      </Box>
    </Box>
  );
}

export function Entry({ entry }: { entry: ChatEntry }) {
  if (entry.role === "verdict") return <VerdictCard verdict={entry.verdict} />;
  if (entry.role === "table") return <ResultTable result={entry.result} />;
  if (entry.role === "cwe") return <CweCard note={entry.note} />;
  if (entry.role === "note") {
    return (
      <Text color={theme.ash} dimColor>
        {"  "}
        {clean(entry.text)}
      </Text>
    );
  }
  if (entry.role === "user") {
    return (
      <Text color={theme.user}>
        {glyph.user} {clean(entry.text)}
      </Text>
    );
  }
  if (entry.role === "assistant") {
    return (
      <Box>
        <Text color={theme.ember}>{glyph.assistant} </Text>
        <Text color={theme.assistant}>{clean(entry.text)}</Text>
      </Box>
    );
  }
  // Glyph and text in separate boxes, so every line of a multi-line message (/help, /tools)
  // lines up under the first one instead of starting at the left edge.
  return (
    <Box>
      <Text color={theme.ash}>{glyph.system} </Text>
      <Text color={theme.ash}>{clean(entry.text)}</Text>
    </Box>
  );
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
    <Box borderStyle="round" borderColor={theme.unsafe} flexDirection="column" paddingX={1}>
      <Text bold color={theme.glow}>
        {clean(pending.title)}
      </Text>
      <Text color={theme.assistant}>{clean(pending.body) || "(empty)"}</Text>
      <Text>
        <Text color={theme.assistant}>{question}</Text>
        <Text color={theme.glow}> [y/N]</Text>
      </Text>
    </Box>
  );
}

/** The y/N question shown before a file write or shell command. Only y allows it. */
export function ToolConfirm({ pending }: { pending: PendingTool }) {
  const { title, body } = describeToolCall(pending.name, pending.input);
  return <ConfirmPrompt pending={{ title, body, answer: pending.answer }} />;
}

export type ReplExit = "exit" | "setup";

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
    { role: "system", text: "Ready. Ask anything, or try /check and /review. /help lists commands." },
  ]);
  const [input, setInput] = useState("");
  const [inputKey, setInputKey] = useState(0);
  const [isBusy, setIsBusy] = useState(false);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(agent.mode);
  const [hinted, setHinted] = useState(false);
  const lastResult = useRef<LastResult | null>(null);
  const history = useRef(new InputHistory());
  // Set while a /scan or /check-config runs; calling it stops the run.
  const cancelBatch = useRef<(() => void) | null>(null);

  const push = useCallback((...more: ChatEntry[]) => setEntries((current) => [...current, ...more]), []);
  const say = useCallback((text: string) => push({ role: "system", text }), [push]);

  useInput((value, key) => {
    if (key.ctrl && value === "c") {
      exit();
      return;
    }
    if (confirm) return; // the y/N box owns the keys (Esc there means "no", not "quit")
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
    async (prompt: string, security: boolean, title = "") => {
      setIsBusy(true);
      try {
        const result = security ? await agent.check(prompt) : await agent.runTurn(prompt);
        const verdict = security ? parseVerdict(result.text) : null;
        if (verdict) lastResult.current = { kind: "verdict", title, verdict };
        push(
          verdict
            ? { role: "verdict", text: result.text, verdict }
            : { role: "assistant", text: result.text || "(empty response)" },
        );
      } catch (error) {
        say(error instanceof Error ? error.message : String(error));
      } finally {
        setIsBusy(false);
      }
    },
    [agent, push, say],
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
    return control;
  }, []);

  const endBatch = useCallback(() => {
    cancelBatch.current = null;
    setProgress(null);
    setIsBusy(false);
  }, []);

  // Run one tools-free check per item, one at a time, then show one summary table. Esc stops it.
  const runBatch = useCallback(
    async (control: BatchControl, kind: TableResult["kind"], title: string, items: BatchItem[], note: string) => {
      const rows: ResultRow[] = [];
      try {
        for (const [i, item] of items.entries()) {
          if (control.cancelled) break;
          setProgress(`${item.progress} ${i + 1}/${items.length} ${item.label}`);
          try {
            const prompt = buildSecurityPrompt(item.job, await item.load());
            const reply = await Promise.race([agent.check(prompt), control.stopped.then(() => null)]);
            if (control.cancelled || !reply) break;
            const verdict = parseVerdict(reply.text);
            rows.push(verdict ? { label: item.label, verdict } : { label: item.label, verdict: null, error: "no verdict in the reply" });
          } catch (error) {
            rows.push({ label: item.label, verdict: null, error: error instanceof Error ? error.message : String(error) });
          }
        }
      } finally {
        endBatch();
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
        endBatch();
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
      await ask(buildSecurityPrompt("code", text), true, `Review of ${target.fullPath}`);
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
      await writeFile(fullPath, reportMarkdown(result), { encoding: "utf8", flag: exists ? "w" : "wx" });
      say(`Saved the report to ${fullPath}.`);
    },
    [askConfirm, options.cwd, say],
  );

  const submit = useCallback(
    async (value: string) => {
      const line = value.trim();
      if (!line || isBusy || confirm) return;
      setInput("");
      history.current.push(line);
      const [command = ""] = line.split(/\s+/);
      const arg = line.slice(command.length).trim();
      const fail = (error: unknown) => say(error instanceof Error ? error.message : String(error));

      switch (command) {
        case "/exit":
          exit();
          return;
        case "/model":
          onExit("setup");
          exit();
          return;
        case "/mode": {
          const r = modeCommand(arg, agent.mode);
          agent.setMode(r.mode);
          setMode(r.mode);
          push({ role: "user", text: line }, { role: "system", text: r.message });
          return;
        }
        case "/clear":
          agent.clear();
          setEntries([{ role: "system", text: "Conversation cleared." }]);
          return;
        case "/help":
          push({ role: "user", text: line }, { role: "system", text: HELP });
          return;
        case "/tools":
          push(
            { role: "user", text: line },
            { role: "system", text: toolDefinitions.map((t) => `${t.name}: ${t.description}`).join("\n") },
          );
          return;
        case "/check":
          push({ role: "user", text: line });
          try {
            await ask(buildSecurityPrompt("agent", arg), true, `Check of: ${arg.slice(0, 80)}`);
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
          if (!hinted && isEmberSizeName(options.model)) {
            setHinted(true);
            say(SPECIALIST_HINT);
          }
        }
      }
    },
    [agent, ask, checkConfig, confirm, exit, hinted, isBusy, onExit, options.cwd, options.model, push, reachable, reviewPath, save, say, scanFolder],
  );

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header options={options} mode={mode} />
      <Box flexDirection="column" marginTop={1}>
        {entries.slice(-12).map((entry, index) => (
          <Box key={`${entry.role}-${index}`} marginBottom={1}>
            <Entry entry={entry} />
          </Box>
        ))}
      </Box>
      {confirm ? <ConfirmPrompt pending={confirm} /> : null}
      {isBusy && !confirm ? (
        <Text color={theme.glow}>
          {glyph.assistant} {progress ? clean(progress) : "working…"}
          {progress ? <Text color={theme.smoke}>  (Esc to stop)</Text> : null}
        </Text>
      ) : null}
      <Box borderStyle="round" borderColor={isBusy ? theme.smoke : theme.ember} paddingX={1}>
        <Text color={theme.ember}>{glyph.prompt}</Text>
        <TextInput
          key={inputKey}
          value={input}
          onChange={setInput}
          onSubmit={submit}
          focus={!confirm}
          placeholder="ask, /check <text>, /review <path>, /scan <folder>"
        />
      </Box>
      <Text color={theme.smoke}>Esc to quit · Up/Down for earlier inputs</Text>
    </Box>
  );
}

/** Run the REPL. Resolves "setup" when the user asked for /model, else "exit". */
export async function startRepl(agent: CodingAgent, options: StartReplOptions): Promise<ReplExit> {
  let reason: ReplExit = "exit";
  const instance = render(<Repl agent={agent} options={options} onExit={(r) => (reason = r)} />);
  await instance.waitUntilExit();
  // Ink leaves the cursor at the end of its last frame ("Esc to quit"). Without a line break the
  // next screen (setup after /model, or the shell prompt) starts drawing on that same line.
  process.stdout.write("\n");
  return reason;
}
