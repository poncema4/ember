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
  keyVarOf,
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
import { stripControl as clean } from "./sanitize.js";
import { flame, glyph, productName, theme } from "./theme.js";

type Hosted = Exclude<ChoiceId, "local">;

export type SetupOptions = {
  env: NodeJS.ProcessEnv;
  envPath: string;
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
  | { name: "hostedModel"; choice: Hosted; baseURL?: string; key: string; typed: boolean }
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
    <Box borderStyle="round" borderColor={theme.smoke} paddingX={1} marginBottom={1}>
      <Box marginRight={2}>
        <Text color={theme.ember}>{flame}</Text>
      </Box>
      <Box flexDirection="column" justifyContent="center">
        <Text bold color={theme.glow}>
          {productName} setup
        </Text>
        <Text color={theme.ash}>Pick the model Ember runs on. You can change it later with --setup or /model.</Text>
      </Box>
    </Box>
  );
}

function Title({ children }: { children: React.ReactNode }) {
  return (
    <Text bold color={theme.glow}>
      {children}
    </Text>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return <Text color={theme.smoke}>{children}</Text>;
}

function ErrorLine({ text }: { text?: string | undefined }) {
  return text ? <Text color={theme.unsafe}>{clean(text)}</Text> : null;
}

type Item = { label: string; note?: string };

function SelectList({ items, onSelect, initial = 0 }: { items: Item[]; onSelect: (i: number) => void; initial?: number }) {
  const [index, setIndex] = useState(initial);
  useInput((value, key) => {
    if (key.upArrow) setIndex((i) => (i - 1 + items.length) % items.length);
    else if (key.downArrow) setIndex((i) => (i + 1) % items.length);
    else if (key.return) onSelect(index);
    else if (/^[1-9]$/.test(value) && Number(value) <= items.length) onSelect(Number(value) - 1);
    else if (value === "0" && items.length >= 10) onSelect(9);
  });
  const width = String(items.length).length;
  return (
    <Box flexDirection="column" marginTop={1}>
      {items.map((item, i) => (
        <Text key={`${item.label}-${i}`}>
          <Text color={i === index ? theme.ember : theme.smoke}>{i === index ? glyph.prompt : "  "}</Text>
          <Text color={i === index ? theme.assistant : theme.ash} bold={i === index}>
            {String(i + 1).padStart(width)}. {clean(item.label)}
          </Text>
          {item.note ? <Text color={theme.ash}> · {clean(item.note)}</Text> : null}
        </Text>
      ))}
    </Box>
  );
}

/**
 * A y/N question that works like a one-letter input: the letter typed shows after the question,
 * Backspace clears it, Enter confirms. Only y (or Y) answers yes; Enter alone, n or anything else
 * answers no.
 */
export function yesNoAnswer(typed: string): boolean {
  return typed.trim().toLowerCase() === "y";
}

function YesNo({ question, onAnswer }: { question: string; onAnswer: (yes: boolean) => void }) {
  const [typed, setTyped] = useState("");
  useInput((value, key) => {
    if (key.escape || (key.ctrl && value === "c")) return; // handled by the wizard (back / quit)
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
      <Text>
        <Text color={theme.assistant}>{question}</Text>
        <Text color={theme.glow}> [y/N]</Text>
        {typed ? <Text color={theme.ember}> {clean(typed)}</Text> : null}
        <Text color={theme.ember}>▌</Text>
      </Text>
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
  const pullAbort = useRef<AbortController | null>(null);
  const advice = useRef<DeviceAdvice | null>(null);
  const published = useRef<PublishedEmber | null>(null);
  const installedTags = useRef<InstalledTags>(new Map());
  const listNotes = useRef<string[]>([]);
  const ollamaBase = (options.env.OLLAMA_BASE_URL?.trim() || DEFAULT_BASE_URLS.local).replace(/\/+$/, "");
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
      void validateApiKey(c.provider as Exclude<ProviderName, "local">, key, { ...fetchOpt, ...(server ? { baseURL: server } : {}) }).then((r) => {
        if (cancelled) return;
        if (r.ok) go({ name: "hostedModel", choice, key, typed: screen.typed, ...(baseURL ? { baseURL } : {}) });
        else go({ name: "key", choice, error: r.message, ...(baseURL ? { baseURL } : {}) });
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
          <Title>Which model do you want Ember to use?</Title>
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
          <Title>Which server?</Title>
          <Text color={theme.ash}>Type the address of the OpenAI-compatible server, for example {example} (LM Studio).</Text>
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
          <Title>{c.id === "custom" ? `Paste the API key for ${clean(server ?? "")}` : `Paste your ${c.label} API key`}</Title>
          {c.keyHelpUrl && !keyOptional ? <Text color={theme.ash}>Get one at {c.keyHelpUrl}</Text> : null}
          {keyVar && !keyOptional ? <Text color={theme.ash}>Ember reads it from {keyVar}.</Text> : null}
          {saved ? <Text color={theme.ash}>Press Enter to use the key already saved ({maskKey(saved)}).</Text> : null}
          {keyOptional ? <Text color={theme.ash}>This server is on your computer, so a key is optional. Press Enter to skip.</Text> : null}
          <Text color={theme.ash}>The key is hidden while you type and is not saved unless you say so.</Text>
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
          {glyph.assistant} Checking the key{screen.key ? ` (${maskKey(screen.key)})` : ""}…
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
      const suggestions = [...c.models];
      if (current && !suggestions.includes(current)) suggestions.unshift(current);
      const s = screen;
      body = (
        <>
          <Text color={theme.safe}>{screen.key ? "Key accepted." : "No key needed for a local server."}</Text>
          <Title>Which model?</Title>
          <SelectList
            items={[
              ...suggestions.map((m) => ({ label: m, ...(m === c.defaultModel ? { note: "default" } : {}) })),
              { label: "Type a different model name" },
            ]}
            initial={Math.max(0, suggestions.indexOf(current || c.defaultModel))}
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
          <Title>{s.prompt}</Title>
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
          <Title>Save your key for next time?</Title>
          <Text color={theme.ash}>
            It would go in {options.envPath} as {keyVar} ({maskKey(r.apiKey ?? "")}). That file stays on this
            computer and is never committed to git. Say no to be asked again next time.
          </Text>
          {ask("Save the key?", (yes) => go({ name: "saveChoice", result: { ...r, saveKey: yes } }))}
        </>
      );
      break;
    }

    case "saveChoice": {
      const r = screen.result;
      body = (
        <>
          <Title>
            Ready: {choiceOf(r).id === "custom" ? clean(r.baseURL ?? "") : choiceOf(r).label} · {clean(r.model)}
          </Title>
          <Text color={theme.ash}>
            Remember this choice in {options.envPath} so Ember starts with it next time? Say no to use it for this run only.
          </Text>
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
          <Title>Ollama is not running on this computer</Title>
          <Text color={theme.ash}>Local models run through Ollama, a free app. To get it going:</Text>
          <Text color={theme.assistant}>  1. Install it from {OLLAMA_DOWNLOAD_URL}</Text>
          <Text color={theme.assistant}>  2. Start it (open the Ollama app, or run `ollama serve`)</Text>
          <Text color={theme.assistant}>  3. Come back here and press r</Text>
          <Hint>
            Tried {clean(ollamaBase)} ({clean(screen.message)}). Set OLLAMA_BASE_URL in agent/.env if Ollama runs elsewhere.
          </Hint>
          <RetryKey onRetry={() => go({ name: "ollamaCheck" })} />
        </>
      );
      break;

    case "localModels": {
      const s = screen;
      body = (
        <>
          <Title>Which local model?</Title>
          {advice.current ? <Text color={theme.glow}>{clean(advice.current.summary)}</Text> : null}
          {advice.current?.hint ? <Text color={theme.ash}>{clean(advice.current.hint)}</Text> : null}
          {listNotes.current.map((line) => (
            <Text key={line} color={theme.ash}>
              {clean(line)}
            </Text>
          ))}
          <Text color={theme.ash}>Installed models start right away. Others need a download first (you will be asked).</Text>
          {s.notice ? <Text color={theme.glow}>{clean(s.notice)}</Text> : null}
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
            <Title>A newer {clean(s.model)} is available</Title>
            <Text color={theme.ash}>Say no to keep using the installed one.</Text>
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
          <Title>{clean(s.model)} is not on this computer yet</Title>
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
          <Title>Downloading {clean(screen.model)}</Title>
          <Text color={theme.ash}>{clean(progress?.status ?? "") || "starting…"}</Text>
          {pct !== null && progress ? (
            <Text>
              <Text color={theme.ember}>{progressBar(pct)}</Text>
              <Text color={theme.glow}> {pct}%</Text>
              <Text color={theme.ash}>
                {"  "}
                {formatBytes(progress.completed ?? 0)} / {formatBytes(progress.total ?? 0)}
              </Text>
            </Text>
          ) : null}
        </>
      );
      break;
    }
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      <Banner />
      {answered ? (
        <Box marginBottom={1}>
          <Hint>{clean(answered)}</Hint>
        </Box>
      ) : null}
      {body}
      {footer ? (
        <Box marginTop={1}>
          <Hint>{footer}</Hint>
        </Box>
      ) : null}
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
