// Ember's first-run setup: pick a provider and model, give a key or download a local model.
// The screens live here; the logic (checks, downloads, .env writes) is in setupLogic.ts.
// Nothing is downloaded or saved without an explicit yes.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, render, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";

import { deviceSummary, freeRamGB, isEmberSizeName, recommendSize, type DeviceInfo, type EmberModel } from "./device.js";
import type { ProviderName } from "./providers.js";
import {
  findPublishedEmber,
  installEmberRelease,
  readInstalledRecord,
  type EmberRelease,
  type PublishedEmber,
  type ReleaseProgress,
} from "./releases.js";
import {
  DEFAULT_BASE_URLS,
  EMBER_NOT_PUBLISHED_MESSAGE,
  OLLAMA_DOWNLOAD_URL,
  PROVIDER_CHOICES,
  checkOllama,
  choiceById,
  choiceOf,
  emberListNotes,
  emberModelOf,
  isLocalUrl,
  isModelInstalled,
  keyCheckHost,
  keyVarOf,
  keysPathLabel,
  userKeysPath,
  whereKeyLives,
  normalizeModelName,
  knownModelSize,
  listOllamaModels,
  localModelOptions,
  localOptionNote,
  planEmberSizes,
  pullFailureMessage,
  releaseFailureMessage,
  releaseSize,
  maskKey,
  progressBar,
  pullOllamaModel,
  pullPercent,
  presetForBaseURL,
  formatBytes,
  baseUrlProblem,
  reusableSavedKey,
  validateApiKey,
  type ChoiceId,
  type FetchLike,
  type InstalledTags,
  type LocalModelOption,
  type PullProgress,
  type SetupResult,
} from "./setupLogic.js";
import { listProviderModels, type ModelList } from "./modelList.js";
import { stripControl as clean } from "./sanitize.js";
import { glyph, productName, theme } from "./theme.js";
import { joinFit } from "./textLayout.js";
import { Card, FlameBox, Rich, Within, useColumns, useWidth } from "./ui.js";

type Hosted = Exclude<ChoiceId, "local">;

export type SetupOptions = {
  env: NodeJS.ProcessEnv;
  /** The settings file (agent/.env). Holds provider, model and server, never a new API key. */
  envPath: string;
  /** The per-user keys file outside the repository. Defaults to userKeysPath(env). */
  keysPath?: string;
  fetchImpl?: FetchLike;
  /** Terminal streams; tests pass fakes. Defaults to the process's own. */
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  /**
   * Looks at this computer (RAM, GPU) so the local list can put the right Ember size first.
   * The app passes detectDevice from device.ts; tests pass a fake. Left out, no size is recommended.
   */
  detectDevice?: () => Promise<DeviceInfo>;
  /**
   * Where Ember sizes come from: GitHub Releases of this repository (releases.ts). Tests pass a
   * fake. Only asked when there is a device recommendation, the only list that offers Ember sizes.
   */
  emberReleases?: EmberReleaseSource;
};

export type EmberReleaseSource = {
  /** Which sizes are published. Must not throw; failure means none published (with a problem). */
  find: () => Promise<PublishedEmber>;
  install: (release: EmberRelease, opts: { signal: AbortSignal; onProgress: (p: ReleaseProgress) => void }) => Promise<unknown>;
  /**
   * Which release of each size this app installed (installed.json), so a newer one can be offered
   * as an update. Must not throw. Left out, nothing is recorded and installed sizes show "installed".
   */
  installed?: () => Promise<InstalledTags>;
};

type DeviceAdvice = { model: EmberModel; summary: string; hint?: string };

/** The recommendation and the line shown above the local model list. */
export function deviceAdvice(device: DeviceInfo): DeviceAdvice {
  const rec = recommendSize(device);
  const free = freeRamGB(device);
  const advice: DeviceAdvice = { model: rec.model, summary: `This computer: ${deviceSummary(device, rec)}. ${rec.reason}.` };
  if (free > 0 && free < 2) advice.hint = `Only ${free} GB of RAM is free right now; closing other apps helps.`;
  return advice;
}

type Screen =
  | { name: "provider" }
  | { name: "baseURL"; error?: string }
  // choice: the entry picked on the first screen; baseURL: the address typed for "Other".
  | { name: "key"; choice: Hosted; baseURL?: string; error?: string }
  | { name: "checkingKey"; choice: Hosted; baseURL?: string; key: string; typed: boolean }
  // list: the provider's own model list (or Ember's suggestions when it could not be loaded).
  | { name: "hostedModel"; choice: Hosted; baseURL?: string; key: string; typed: boolean; list?: ModelList }
  | { name: "typeModel"; next: (model: string) => void; back: Screen; prompt: string }
  | { name: "saveKey"; result: SetupResult }
  | { name: "saveChoice"; result: SetupResult }
  | { name: "ollamaCheck" }
  | { name: "ollamaDown"; message: string }
  | { name: "localModels"; options: LocalModelOption[]; notice?: string; error?: string }
  // update: an installed Ember size with a newer release; no keeps the installed one.
  | { name: "confirmDownload"; model: string; options: LocalModelOption[]; update?: EmberRelease }
  | { name: "pulling"; model: string; options: LocalModelOption[] };

// --- small building blocks -----------------------------------------------------------------

function Banner() {
  return (
    <Card borderColor={theme.smoke} marginBottom={1}>
      <FlameBox>
        <Rich segs={[{ text: `${productName} setup`, bold: true, color: theme.glow }]} />
        <Rich segs={[{ text: "Pick the model Ember runs on. You can change it later with --setup or /model.", color: theme.ash }]} />
      </FlameBox>
    </Card>
  );
}

// Every line of text on these screens wraps itself to the width it has (see ui.tsx), so a long
// path, URL or model note never runs past the edge or loses its color on the second line.
function Title({ text }: { text: string }) {
  return <Rich segs={[{ text, bold: true, color: theme.glow }]} />;
}

function Say({ text, color = theme.ash }: { text: string; color?: string }) {
  return <Rich segs={[{ text, color }]} />;
}

function Hint({ text }: { text: string }) {
  const width = useWidth();
  // Footers like "Esc goes back · Ctrl+C quits setup" break between their parts, never inside one.
  return (
    <>
      {joinFit(text.split(" · "), " · ", width).map((line) => (
        <Text key={line} color={theme.ash}>
          {line}
        </Text>
      ))}
    </>
  );
}

function ErrorLine({ text }: { text?: string | undefined }) {
  return text ? <Rich prefix={[{ text: `${glyph.error} `, color: theme.unsafe, bold: true }]} segs={[{ text: clean(text), color: theme.unsafe }]} /> : null;
}

type Item = { label: string; note?: string };

export function SelectList({
  items,
  onSelect,
  initial = 0,
  maxVisible,
}: {
  items: Item[];
  onSelect: (i: number) => void;
  initial?: number;
  /** Show at most this many entries at a time; the window follows the cursor. */
  maxVisible?: number;
}) {
  const [index, setIndex] = useState(initial);
  // A number only moves the cursor; Enter picks. ("A number, then Enter", as the footer says: a
  // number that picked at once left the Enter that followed it to answer the next question.)
  useInput((value, key) => {
    if (key.upArrow) setIndex((i) => (i - 1 + items.length) % items.length);
    else if (key.downArrow) setIndex((i) => (i + 1) % items.length);
    else if (key.return) onSelect(index);
    else if (/^[1-9]$/.test(value) && Number(value) <= items.length) setIndex(Number(value) - 1);
    else if (value === "0" && items.length >= 10) setIndex(9);
  });
  const width = String(items.length).length;
  const { start, end } = listWindow(items.length, index, maxVisible);
  return (
    <Box flexDirection="column" marginTop={1}>
      {start > 0 ? <Say text={`  ↑ ${start} more`} /> : null}
      {items.slice(start, end).map((item, k) => {
        const i = start + k;
        const on = i === index;
        // The cursor and number are a prefix: a wrapped note lines up under the label, not the number.
        return (
          <Rich
            key={`${item.label}-${i}`}
            prefix={[
              { text: on ? glyph.prompt : "  ", color: theme.ember, bold: on },
              { text: `${String(i + 1).padStart(width)}. `, color: on ? undefined : theme.ash, bold: on },
            ]}
            segs={[
              // The selected entry uses the terminal's own text color, readable on any background.
              { text: clean(item.label), color: on ? undefined : theme.ash, bold: on },
              ...(item.note ? [{ text: ` · ${clean(item.note)}`, color: theme.ash }] : []),
            ]}
          />
        );
      })}
      {end < items.length ? <Say text={`  ↓ ${items.length - end} more`} /> : null}
    </Box>
  );
}

/** Which entries of a long list to show: `max` of them around the cursor (all when max is unset). */
export function listWindow(count: number, cursor: number, max?: number): { start: number; end: number } {
  if (!max || count <= max) return { start: 0, end: count };
  const start = Math.max(0, Math.min(cursor - Math.floor(max / 2), count - max));
  return { start, end: start + max };
}

/**
 * A y/N question that works like a one-letter input: the letter typed shows after the question,
 * Backspace clears it, Enter confirms. Only y (or Y) answers yes; Enter alone, n or anything else
 * answers no.
 */
export function yesNoAnswer(typed: string): boolean {
  return typed.trim().toLowerCase() === "y";
}

/**
 * A bare Enter this soon after a y/N question appears is ignored: it was pressed for the screen
 * before (a double Enter, or keys typed ahead), not as an answer to a question not yet read.
 */
export const YES_NO_GUARD_MS = 250;

function YesNo({ question, onAnswer }: { question: string; onAnswer: (yes: boolean) => void }) {
  const [typed, setTyped] = useState("");
  const [shownAt] = useState(() => Date.now());
  useInput((value, key) => {
    if (key.escape || (key.ctrl && value === "c")) return; // handled by the wizard (back / quit)
    if (key.return && !typed && Date.now() - shownAt < YES_NO_GUARD_MS) return;
    if (key.return) onAnswer(yesNoAnswer(typed));
    else if (key.backspace || key.delete) setTyped("");
    else {
      // Keep one visible letter: the last printable character typed.
      const ch = value.replace(/[^\x21-\x7e]/g, "").slice(-1);
      if (ch) setTyped(ch);
    }
  });
  return (
    <Box marginTop={1}>
      <Rich
        segs={[
          { text: question },
          { text: " [y/N] ", bold: true, color: theme.glow },
          ...(typed ? [{ text: clean(typed), bold: true, color: theme.ember }] : []),
          { text: "▌", color: theme.ember },
        ]}
      />
    </Box>
  );
}

function Prompt({
  value,
  onChange,
  onSubmit,
  mask,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (v: string) => void;
  mask?: string;
  placeholder?: string;
}) {
  return (
    <Box borderStyle="round" borderColor={theme.ember} paddingX={1} marginTop={1}>
      <Text color={theme.ember}>{glyph.prompt}</Text>
      <TextInput
        value={value}
        onChange={onChange}
        onSubmit={onSubmit}
        {...(mask ? { mask } : {})}
        {...(placeholder ? { placeholder } : {})}
      />
    </Box>
  );
}

// --- the wizard ------------------------------------------------------------------------------

function Wizard({ options, onDone }: { options: SetupOptions; onDone: (r: SetupResult | null) => void }) {
  const { exit } = useApp();
  const [screen, setScreen] = useState<Screen>({ name: "provider" });
  const [text, setText] = useState("");
  const [progress, setProgress] = useState<PullProgress | null>(null);
  // The last y/N answer, shown dimmed on the screen that follows it ("Save the key? answered y").
  const [answered, setAnswered] = useState<string | null>(null);
  const columns = useColumns();
  const pullAbort = useRef<AbortController | null>(null);
  const advice = useRef<DeviceAdvice | null>(null);
  const published = useRef<PublishedEmber | null>(null);
  const installedTags = useRef<InstalledTags>(new Map());
  const listNotes = useRef<string[]>([]);
  const ollamaBase = (options.env.OLLAMA_BASE_URL?.trim() || DEFAULT_BASE_URLS.local).replace(/\/+$/, "");
  // An injected environment without a home folder (tests) shows the generic name, never the real profile.
  const keysPath = (() => {
    if (options.keysPath) return options.keysPath;
    try {
      return userKeysPath(options.env);
    } catch {
      return keysPathLabel();
    }
  })();
  const fetchOpt = options.fetchImpl ? { fetchImpl: options.fetchImpl } : {};
  const releases: EmberReleaseSource = options.emberReleases ?? {
    find: () => findPublishedEmber(fetchOpt),
    installed: () => readInstalledRecord(),
    install: (release, o) =>
      installEmberRelease(release, { ...fetchOpt, ...o, ...(options.env.OLLAMA_BASE_URL?.trim() ? { ollamaHost: ollamaBase } : {}) }),
  };
  const publishedSizes = () => published.current?.sizes ?? new Map();
  const modelOptions = (installed: Parameters<typeof localModelOptions>[0]) => {
    const rec = advice.current?.model;
    listNotes.current = rec ? emberListNotes(planEmberSizes(rec, installed, publishedSizes()), published.current?.problem) : [];
    return localModelOptions(installed, rec, publishedSizes(), installedTags.current);
  };
  const releaseFor = (model: string): EmberRelease | undefined => {
    const m = emberModelOf(model);
    return m ? publishedSizes().get(m) : undefined;
  };

  const finish = useCallback(
    (r: SetupResult | null) => {
      onDone(r);
      exit();
    },
    [exit, onDone],
  );

  const go = (s: Screen) => {
    setText("");
    setAnswered(null);
    setScreen(s);
  };

  // A y/N question whose answer stays visible on the next screen.
  const ask = (question: string, onAnswer: (yes: boolean) => void) => (
    <YesNo
      key={`${screen.name}:${question}`}
      question={question}
      onAnswer={(yes) => {
        onAnswer(yes);
        setAnswered(`${question} answered ${yes ? "y" : "n"}`);
      }}
    />
  );

  useInput((value, key) => {
    if (key.ctrl && value === "c") {
      if (screen.name === "pulling") {
        pullAbort.current?.abort();
        return;
      }
      finish(null);
      return;
    }
    if (!key.escape) return;
    if (screen.name === "pulling") pullAbort.current?.abort();
    else if (screen.name === "provider") finish(null);
    else if (screen.name === "typeModel") go(screen.back);
    else go({ name: "provider" });
  });

  // Side effects for screens that do work rather than ask.
  useEffect(() => {
    let cancelled = false;
    if (screen.name === "checkingKey") {
      const { choice, key, baseURL } = screen;
      const c = choiceById(choice);
      const server = baseURL ?? c.baseURL;
      const provider = c.provider as Exclude<ProviderName, "local">;
      const opts = { ...fetchOpt, ...(server ? { baseURL: server } : {}) };
      void validateApiKey(provider, key, opts).then(async (r) => {
        if (cancelled) return;
        if (!r.ok) {
          go({ name: "key", choice, error: r.message, ...(baseURL ? { baseURL } : {}) });
          return;
        }
        // The key works: ask the provider for its full model list with it (never throws).
        const list = await listProviderModels(provider, key, { ...opts, choice: c });
        if (!cancelled) go({ name: "hostedModel", choice, key, typed: screen.typed, list, ...(baseURL ? { baseURL } : {}) });
      });
    }
    if (screen.name === "ollamaCheck") {
      void (async () => {
        const detecting =
          options.detectDevice && !advice.current
            ? options
                .detectDevice()
                .then((d) => {
                  advice.current = deviceAdvice(d);
                })
                .catch(() => {})
            : Promise.resolve();
        // Asked alongside the Ollama check; find() has its own short timeout and never throws.
        const finding =
          options.detectDevice && !published.current
            ? releases
                .find()
                .then((p) => {
                  published.current = p;
                })
                .catch(() => {})
            : Promise.resolve();
        const recorded =
          options.detectDevice && releases.installed
            ? releases
                .installed()
                .then((t) => {
                  installedTags.current = t;
                })
                .catch(() => {})
            : Promise.resolve();
        const status = await checkOllama(ollamaBase, fetchOpt);
        await Promise.all([detecting, finding, recorded]);
        if (cancelled) return;
        if (!status.ok) {
          go({ name: "ollamaDown", message: status.message });
          return;
        }
        try {
          const installed = await listOllamaModels(ollamaBase, fetchOpt);
          if (!cancelled) go({ name: "localModels", options: modelOptions(installed) });
        } catch (error) {
          if (!cancelled) go({ name: "ollamaDown", message: error instanceof Error ? error.message : String(error) });
        }
      })();
    }
    if (screen.name === "pulling") {
      const controller = new AbortController();
      pullAbort.current = controller;
      setProgress(null);
      const { model } = screen;
      const release = releaseFor(model);
      const onProgress = (p: PullProgress) => !cancelled && setProgress(p);
      // Ember sizes come from GitHub Releases; everything else from the Ollama registry.
      const download = release
        ? releases.install(release, { signal: controller.signal, onProgress })
        : pullOllamaModel(ollamaBase, model, onProgress, { ...fetchOpt, signal: controller.signal });
      void download
        .then(() => {
          if (!cancelled) chooseLocal(model);
        })
        .catch(async (error) => {
          if (cancelled) return;
          const aborted = controller.signal.aborted;
          const installed = await listOllamaModels(ollamaBase, fetchOpt).catch(() => null);
          const opts = installed ? modelOptions(installed) : screen.options;
          go(
            aborted
              ? { name: "localModels", options: opts, notice: `Download of ${model} cancelled.` }
              : {
                  name: "localModels",
                  options: opts,
                  error: release ? releaseFailureMessage(model, error) : pullFailureMessage(model, error),
                },
          );
        })
        .finally(() => {
          pullAbort.current = null;
        });
    }
    return () => {
      cancelled = true;
    };
  }, [screen]);

  function chooseLocal(model: string) {
    const result: SetupResult = { provider: "local", model, saveChoice: false, saveKey: false };
    go({ name: "saveChoice", result });
  }

  function pickLocal(model: string, opts: LocalModelOption[]) {
    const m = model.trim();
    if (!m) return;
    const installed = opts.filter((o) => o.installed).map((o) => ({ name: o.name }));
    const update = opts.find((o) => o.update && normalizeModelName(o.name) === normalizeModelName(m))?.update;
    if (update) go({ name: "confirmDownload", model: m, options: opts, update });
    else if (isModelInstalled(m, installed)) chooseLocal(m);
    // An Ember size is never pulled from the Ollama registry (Ember does not own those names there):
    // it downloads from GitHub Releases when published, otherwise it is not available yet.
    else if (isEmberSizeName(m) && !releaseFor(m)) go({ name: "localModels", options: opts, error: EMBER_NOT_PUBLISHED_MESSAGE });
    else go({ name: "confirmDownload", model: m, options: opts });
  }

  function pickHosted(s: Extract<Screen, { name: "hostedModel" }>, model: string) {
    const m = model.trim();
    if (!m) return;
    const c = choiceById(s.choice);
    const result: SetupResult = { provider: c.provider, model: m, saveChoice: false, saveKey: false };
    if (s.key) result.apiKey = s.key;
    // OpenAI-compatible choices carry their server and which preset it is.
    const server = s.baseURL ?? c.baseURL;
    if (c.provider === "openai" && server) result.baseURL = server;
    if (c.provider === "openai") result.preset = s.choice;
    // Ask about saving the key only when one was just typed (not when reusing a saved key).
    go(s.typed && s.key ? { name: "saveKey", result } : { name: "saveChoice", result });
  }

  // --- screens -------------------------------------------------------------------------------

  let body: React.ReactNode = null;
  let footer = "Esc goes back · Ctrl+C quits setup";

  switch (screen.name) {
    case "provider":
      footer = `↑/↓ or a number${PROVIDER_CHOICES.length >= 10 ? " (0 picks 10)" : ""}, then Enter · Esc quits`;
      body = (
        <>
          <Title text="Which model do you want Ember to use?" />
          <SelectList
            items={PROVIDER_CHOICES.map((c, i) => ({ label: c.label, note: i === 0 ? `${c.hint} (default)` : c.hint }))}
            onSelect={(i) => {
              const id = PROVIDER_CHOICES[i]?.id ?? "local";
              if (id === "local") go({ name: "ollamaCheck" });
              else if (id === "custom") go({ name: "baseURL" });
              else go({ name: "key", choice: id });
            }}
          />
        </>
      );
      break;

    case "baseURL": {
      const example = "http://localhost:1234/v1";
      body = (
        <>
          <Title text="Which server?" />
          <Say text={`Type the address of the OpenAI-compatible server, for example ${example} (LM Studio).`} />
          <ErrorLine text={screen.error} />
          <Prompt
            value={text}
            onChange={setText}
            placeholder={example}
            onSubmit={(v) => {
              const url = v.trim();
              if (!url) return;
              const problem = baseUrlProblem(url);
              if (problem) {
                go({ name: "baseURL", error: problem });
                return;
              }
              const base = url.replace(/\/+$/, "");
              // An address that belongs to a preset uses that preset (its own key variable).
              const preset = presetForBaseURL(base);
              go(
                preset && preset.id !== "custom"
                  ? { name: "key", choice: preset.id as Hosted, baseURL: base }
                  : { name: "key", choice: "custom", baseURL: base },
              );
            }}
          />
        </>
      );
      break;
    }

    case "key": {
      const c = choiceById(screen.choice);
      const provider = c.provider as Exclude<ProviderName, "local">;
      const server = screen.baseURL ?? c.baseURL;
      // A saved key is offered only for the server it belongs to, never for an unknown typed address.
      const saved = reusableSavedKey(options.env, provider, provider === "openai" ? (server ?? "") : screen.baseURL);
      const keyOptional = provider === "openai" && isLocalUrl(server ?? "");
      const keyVar = keyVarOf({ provider, preset: screen.choice, ...(server ? { baseURL: server } : {}) });
      body = (
        <>
          <Title text={c.id === "custom" ? `Paste the API key for ${clean(server ?? "")}` : `Paste your ${c.label} API key`} />
          {c.keyHelpUrl && !keyOptional ? <Say text={`Get one at ${c.keyHelpUrl}`} /> : null}
          {keyVar && !keyOptional ? <Say text={`Ember reads it from ${keyVar}.`} /> : null}
          {saved && keyVar ? (
            <Say
              text={
                {
                  user: `Press Enter to use the key saved in ${keysPath} (${maskKey(saved)}).`,
                  legacy: `Press Enter to use the key saved in ${options.envPath} (${maskKey(saved)}). That file is inside the Ember folder; \`npm run dev -- --move-keys\` moves the key to ${keysPath}, outside the repository.`,
                  environment: `Press Enter to use the key from the environment variable ${keyVar} (${maskKey(saved)}). Nothing is written to disk.`,
                }[whereKeyLives(keyVar, saved, { keysPath, envPath: options.envPath })]
              }
            />
          ) : null}
          {keyOptional ? <Say text="This server is on your computer, so a key is optional. Press Enter to skip." /> : null}
          <Say
            text={`The key is hidden while you type and checked with the provider. It is saved only if you say y, and only on this device in ${keysPath}, never in the repository.`}
          />
          {keyVar && !keyOptional && !saved ? (
            <Say text={`Safer: set ${keyVar} as an environment variable before you start Ember; then no key is written to disk.`} />
          ) : null}
          <ErrorLine text={screen.error} />
          <Prompt
            value={text}
            onChange={setText}
            mask="•"
            onSubmit={(v) => {
              const typed = v.trim();
              const key = typed || saved;
              if (!key && !keyOptional) return;
              go({
                name: "checkingKey",
                choice: screen.choice,
                key,
                typed: Boolean(typed),
                ...(screen.baseURL ? { baseURL: screen.baseURL } : {}),
              });
            }}
          />
        </>
      );
      break;
    }

    case "checkingKey":
      footer = "";
      body = (
        <Text color={theme.glow}>
          {glyph.assistant} Checking the key{screen.key ? ` (${maskKey(screen.key)})` : ""} and loading the model list…
        </Text>
      );
      break;

    case "hostedModel": {
      const c = choiceById(screen.choice);
      const server = screen.baseURL ?? c.baseURL;
      // The model already set is offered only when it was set for this same server.
      const sameServer =
        c.provider !== "openai" ||
        (options.env.OPENAI_BASE_URL?.trim() || DEFAULT_BASE_URLS.openai).replace(/\/+$/, "") === server;
      const current = sameServer ? options.env[c.modelVar]?.trim() : undefined;
      const suggestions = [...(screen.list?.models ?? c.models)];
      if (current && !suggestions.includes(current)) suggestions.unshift(current);
      const recommended = screen.list?.recommended ?? c.defaultModel;
      const s = screen;
      body = (
        <>
          <Say
            color={theme.safe}
            text={
              screen.key
                ? `Key accepted by ${keyCheckHost(c.provider as Exclude<ProviderName, "local">, server)}.`
                : "No key needed for a local server."
            }
          />
          <Title text="Which model?" />
          {screen.list ? <Say text={clean(screen.list.note)} /> : null}
          <SelectList
            maxVisible={12}
            items={[
              ...suggestions.map((m) => ({
                label: m,
                ...(m === recommended ? { note: "recommended" } : m === current ? { note: "current" } : {}),
              })),
              { label: "Type a different model name" },
            ]}
            initial={Math.max(0, suggestions.indexOf(current || recommended))}
            onSelect={(i) => {
              const m = suggestions[i];
              if (m) pickHosted(s, m);
              else
                go({
                  name: "typeModel",
                  prompt: `Type the ${c.label} model name`,
                  back: s,
                  next: (model) => pickHosted(s, model),
                });
            }}
          />
        </>
      );
      break;
    }

    case "typeModel": {
      const s = screen;
      body = (
        <>
          <Title text={s.prompt} />
          <Prompt value={text} onChange={setText} onSubmit={(v) => v.trim() && s.next(v.trim())} />
        </>
      );
      break;
    }

    case "saveKey": {
      const r = screen.result;
      const keyVar = keyVarOf(r);
      body = (
        <>
          <Title text="Save your key for next time?" />
          <Say
            text={`It would go in ${keysPath} as ${keyVar} (${maskKey(r.apiKey ?? "")}). That file is on this device only, outside the repository, and limited to your user account. To remove the key later, delete the ${keyVar} line or the whole file.`}
          />
          <Say text={`Say no to use the key for this run only. To skip this question for good, set ${keyVar} as an environment variable instead.`} />
          {ask("Save the key?", (yes) => go({ name: "saveChoice", result: { ...r, saveKey: yes } }))}
        </>
      );
      break;
    }

    case "saveChoice": {
      const r = screen.result;
      body = (
        <>
          <Title text={`Ready: ${choiceOf(r).id === "custom" ? clean(r.baseURL ?? "") : choiceOf(r).label} · ${clean(r.model)}`} />
          <Say text={`Remember this choice in ${options.envPath} so Ember starts with it next time? Say no to use it for this run only.`} />
          {ask("Remember this choice?", (yes) => finish({ ...r, saveChoice: yes }))}
        </>
      );
      break;
    }

    case "ollamaCheck":
      footer = "";
      body = (
        <Text color={theme.glow}>
          {glyph.assistant} Looking for Ollama at {ollamaBase}…
        </Text>
      );
      break;

    case "ollamaDown":
      footer = "r retries · Esc goes back · Ctrl+C quits setup";
      body = (
        <>
          <Title text="Ollama is not running on this computer" />
          <Say text="Local models run through Ollama, a free app. To get it going:" />
          <Rich prefix={[{ text: "  1. " }]} segs={`Install it from ${OLLAMA_DOWNLOAD_URL}`} />
          <Rich prefix={[{ text: "  2. " }]} segs="Start it (open the Ollama app, or run `ollama serve`)" />
          <Rich prefix={[{ text: "  3. " }]} segs="Come back here and press r" />
          <Say text={`Tried ${clean(ollamaBase)} (${clean(screen.message)}). Set OLLAMA_BASE_URL in agent/.env if Ollama runs elsewhere.`} />
          <RetryKey onRetry={() => go({ name: "ollamaCheck" })} />
        </>
      );
      break;

    case "localModels": {
      const s = screen;
      body = (
        <>
          <Title text="Which local model?" />
          {advice.current ? <Say color={theme.glow} text={clean(advice.current.summary)} /> : null}
          {advice.current?.hint ? <Say text={clean(advice.current.hint)} /> : null}
          {listNotes.current.map((line) => (
            <Say key={line} text={clean(line)} />
          ))}
          <Say text="Installed models start right away. Others need a download first (you will be asked)." />
          {s.notice ? <Say color={theme.glow} text={clean(s.notice)} /> : null}
          <ErrorLine text={s.error} />
          <SelectList
            initial={Math.max(0, s.options.findIndex((o) => o.recommended))}
            items={[
              ...s.options.map((o) => ({
                label: o.name,
                note: localOptionNote(o),
              })),
              { label: "Type another model name (for example qwen3:4b)" },
            ]}
            onSelect={(i) => {
              const o = s.options[i];
              if (o) pickLocal(o.name, s.options);
              else
                go({
                  name: "typeModel",
                  prompt: "Type an Ollama model name (see https://ollama.com/library)",
                  back: s,
                  next: (model) => pickLocal(model, s.options),
                });
            }}
          />
        </>
      );
      break;
    }

    case "confirmDownload": {
      const s = screen;
      if (s.update) {
        const question = `Download ${clean(s.update.tag)} (${releaseSize(s.model, s.update)}) from GitHub and replace the installed ${clean(s.model)}?`;
        body = (
          <>
            <Title text={`A newer ${clean(s.model)} is available`} />
            <Say text="Say no to keep using the installed one." />
            {ask(question, (yes) => (yes ? go({ name: "pulling", model: s.model, options: s.options }) : chooseLocal(s.model)))}
          </>
        );
        break;
      }
      const release = releaseFor(s.model);
      const question = release
        ? `Download ${clean(s.model)} (${releaseSize(s.model, release)}) from GitHub?`
        : `Download ${clean(s.model)} (${knownModelSize(s.model)})?`;
      body = (
        <>
          <Title text={`${clean(s.model)} is not on this computer yet`} />
          {ask(question, (yes) =>
            yes
              ? go({ name: "pulling", model: s.model, options: s.options })
              : go({ name: "localModels", options: s.options, notice: `Not downloaded. Pick another model.` }),
          )}
        </>
      );
      break;
    }

    case "pulling": {
      footer = "Ctrl+C or Esc cancels the download";
      const pct = progress ? pullPercent(progress) : null;
      body = (
        <>
          <Title text={`Downloading ${clean(screen.model)}`} />
          <Say text={clean(progress?.status ?? "") || "starting…"} />
          {pct !== null && progress ? (
            <Rich
              segs={[
                { text: progressBar(pct), color: theme.ember },
                { text: ` ${pct}%`, bold: true, color: theme.glow },
                { text: `  ${formatBytes(progress.completed ?? 0)} / ${formatBytes(progress.total ?? 0)}`, color: theme.ash },
              ]}
            />
          ) : null}
        </>
      );
      break;
    }
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      <Within width={Math.max(1, columns - 2)}>
        <Banner />
        {answered ? (
          <Box marginBottom={1}>
            <Say text={clean(answered)} />
          </Box>
        ) : null}
        {body}
        {footer ? (
          <Box marginTop={1} flexDirection="column">
            <Hint text={footer} />
          </Box>
        ) : null}
      </Within>
    </Box>
  );
}

function RetryKey({ onRetry }: { onRetry: () => void }) {
  useInput((value) => {
    if (value.toLowerCase() === "r") onRetry();
  });
  return null;
}

/** Show the setup screens. Resolves with the choice, or null when the user quits. */
export async function runSetupWizard(options: SetupOptions): Promise<SetupResult | null> {
  let result: SetupResult | null = null;
  const instance = render(<Wizard options={options} onDone={(r) => (result = r)} />, {
    exitOnCtrlC: false,
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.stdout ? { stdout: options.stdout } : {}),
  });
  await instance.waitUntilExit();
  return result;
}
