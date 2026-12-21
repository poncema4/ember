import React, { useCallback, useEffect, useState } from "react";
import { Box, render, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";

import type { CodingAgent } from "./agent.js";
import { describeToolCall, toolDefinitions, resolveWithinCwd } from "./tools.js";
import type { ProviderName } from "./providers.js";
import { stripControl as clean } from "./sanitize.js";
import { buildSecurityPrompt, parseVerdict, readReviewFile, type Verdict } from "./securityPrompts.js";
import { flame, glyph, productName, tagline, theme } from "./theme.js";
import { lookupCwe } from "./cweNotes.js";
import { parseMode, type Mode } from "./mode.js";
import { isEmberSizeName } from "./device.js";

type StartReplOptions = {
  provider: ProviderName;
  model: string;
  cwd: string;
};

type ChatEntry =
  | { role: "system" | "user" | "assistant"; text: string }
  | { role: "verdict"; text: string; verdict: Verdict };

const HELP = [
  "/check <text>    check a prompt, tool description or tool output (agent security)",
  "/review <file>   review a code file for vulnerabilities (secure code review)",
  "/tools           list the local tools the agent can use (file writes and shell commands ask first)",
  "/model           pick a different provider or model (reruns setup)",
  "/mode quick|deep quick answers (default), or deep: the model thinks first (slower, more careful)",
  "/clear           start a new conversation",
  "/exit            quit (or press Esc)",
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
          {options.provider} · {clean(options.model)} ·{" "}
          <Text color={mode === "deep" ? theme.glow : theme.ash}>{mode} mode</Text>
        </Text>
        <Text color={theme.ash}>{clean(options.cwd)}</Text>
        <Text color={theme.smoke}>/check · /review · /mode · /model · /help</Text>
      </Box>
    </Box>
  );
}

export function Entry({ entry }: { entry: ChatEntry }) {
  if (entry.role === "verdict") return <VerdictCard verdict={entry.verdict} />;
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
  "Ember models are trained for security checks, not general chat. Use /check <text> or /review <file>; " +
  "for everyday questions switch to a general model with /model (for example qwen3.5:2b).";

type PendingTool = { name: string; input: Record<string, unknown>; answer: (yes: boolean) => void };

/** The y/N question shown before a file write or shell command. Only y allows it. */
export function ToolConfirm({ pending }: { pending: PendingTool }) {
  const { title, body } = describeToolCall(pending.name, pending.input);
  useInput((value, key) => {
    if (value.toLowerCase() === "y") pending.answer(true);
    else if (value || key.return || key.escape) pending.answer(false);
  });
  return (
    <Box borderStyle="round" borderColor={theme.unsafe} flexDirection="column" paddingX={1}>
      <Text bold color={theme.glow}>
        {clean(title)}
      </Text>
      <Text color={theme.assistant}>{clean(body) || "(empty)"}</Text>
      <Text>
        <Text color={theme.assistant}>Allow?</Text>
        <Text color={theme.glow}> [y/N]</Text>
      </Text>
    </Box>
  );
}

export type ReplExit = "exit" | "setup";

function App({
  agent,
  options,
  onExit,
}: {
  agent: CodingAgent;
  options: StartReplOptions;
  onExit: (reason: ReplExit) => void;
}) {
  const { exit } = useApp();
  const [entries, setEntries] = useState<ChatEntry[]>([
    { role: "system", text: "Ready. Ask anything, or try /check and /review. /help lists commands." },
  ]);
  const [input, setInput] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [pending, setPending] = useState<PendingTool | null>(null);
  const [mode, setMode] = useState<Mode>(agent.mode);
  const [hinted, setHinted] = useState(false);

  useInput((value, key) => {
    if ((key.escape && !isBusy) || (key.ctrl && value === "c")) exit();
  });

  const push = (...more: ChatEntry[]) => setEntries((current) => [...current, ...more]);

  // Every write_file / run_shell call waits here for a y/N answer from the user. Without a
  // terminal there is nobody to ask, so the default set in index.ts (deny unless --allow-tools) stays.
  useEffect(() => {
    if (!process.stdin.isTTY) return undefined;
    agent.setConfirmTool(
      (name, toolInput) =>
        new Promise<boolean>((resolve) => {
          let settled = false;
          setPending({
            name,
            input: toolInput,
            answer: (yes) => {
              if (settled) return;
              settled = true;
              setPending(null);
              push({ role: "system", text: `${yes ? "Allowed" : "Denied"} ${name}.` });
              resolve(yes);
            },
          });
        }),
    );
    return () => agent.setConfirmTool(undefined);
  }, [agent]);

  const ask = useCallback(
    async (prompt: string, security: boolean) => {
      setIsBusy(true);
      try {
        const result = security ? await agent.check(prompt) : await agent.runTurn(prompt);
        const verdict = security ? parseVerdict(result.text) : null;
        push(
          verdict
            ? { role: "verdict", text: result.text, verdict }
            : { role: "assistant", text: result.text || "(empty response)" },
        );
      } catch (error) {
        push({ role: "system", text: error instanceof Error ? error.message : String(error) });
      } finally {
        setIsBusy(false);
      }
    },
    [agent],
  );

  const submit = useCallback(
    async (value: string) => {
      const line = value.trim();
      if (!line || isBusy) return;
      setInput("");
      const [command = "", ...rest] = line.split(/\s+/);
      const arg = line.slice(command.length).trim();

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
        case "/review": {
          push({ role: "user", text: line });
          try {
            let text = arg;
            if (command === "/review") {
              if (!arg || rest.length === 0) throw new Error("Usage: /review <file>");
              text = await readReviewFile(resolveWithinCwd(options.cwd, arg));
            }
            await ask(buildSecurityPrompt(command === "/review" ? "code" : "agent", text), true);
          } catch (error) {
            push({ role: "system", text: error instanceof Error ? error.message : String(error) });
          }
          return;
        }
        default:
          push({ role: "user", text: line });
          await ask(line, false);
          if (!hinted && isEmberSizeName(options.model)) {
            setHinted(true);
            push({ role: "system", text: SPECIALIST_HINT });
          }
      }
    },
    [agent, ask, exit, hinted, isBusy, onExit, options.cwd, options.model],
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
      {pending ? <ToolConfirm pending={pending} /> : null}
      {isBusy && !pending ? <Text color={theme.glow}>{glyph.assistant} working…</Text> : null}
      <Box borderStyle="round" borderColor={isBusy ? theme.smoke : theme.ember} paddingX={1}>
        <Text color={theme.ember}>{glyph.prompt}</Text>
        <TextInput
          value={input}
          onChange={setInput}
          onSubmit={submit}
          focus={!pending}
          placeholder="ask, /check <text>, /review <file>"
        />
      </Box>
      <Text color={theme.smoke}>Esc to quit</Text>
    </Box>
  );
}

/** Run the REPL. Resolves "setup" when the user asked for /model, else "exit". */
export async function startRepl(agent: CodingAgent, options: StartReplOptions): Promise<ReplExit> {
  let reason: ReplExit = "exit";
  const instance = render(<App agent={agent} options={options} onExit={(r) => (reason = r)} />);
  await instance.waitUntilExit();
  // Ink leaves the cursor at the end of its last frame ("Esc to quit"). Without a line break the
  // next screen (setup after /model, or the shell prompt) starts drawing on that same line.
  process.stdout.write("\n");
  return reason;
}
