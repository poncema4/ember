// Ember sizes come from this repository's GitHub Releases, not from the Ollama registry: pulling
// `ember` from Ollama would fetch registry.ollama.ai/library/ember, a name Ember does not control.
// This mirrors llm/ember/fetch_release.py: find the newest ember-<size>-YYYYMMDD release, download
// manifest.json, every .gguf part and the Modelfile, check sizes and SHA-256, join the parts and
// run `ollama create`. Downloads are untrusted: allow-listed HTTPS hosts only (also after every
// redirect), plain file names only, and the Modelfile must point at the downloaded .gguf.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { EMBER_SIZES, type EmberModel } from "./device.js";

export type FetchLike = typeof fetch;

export const RELEASE_REPO = "poncema4/ember";
export const RELEASE_API = "https://api.github.com";
/** The same hosts fetch_release.py allows. Release files redirect from github.com to the asset hosts. */
export const RELEASE_HOSTS: ReadonlySet<string> = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
/** GitHub release files are under 2 GiB each; anything larger is not a part we made. */
export const MAX_PART_BYTES = 2_200_000_000;
const MAX_SMALL_FILE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
export const RELEASE_LIST_TIMEOUT_MS = 5_000;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const USER_AGENT = "ember-agent";

export type ReleaseAsset = { name: string; size: number; url: string; digest?: string };

/** A published Ember size: the newest release for that model, and its .gguf download size. */
export type EmberRelease = { model: EmberModel; tag: string; publishedAt: string; bytes: number; assets: ReleaseAsset[] };

export type PublishedEmber = {
  sizes: ReadonlyMap<EmberModel, EmberRelease>;
  /** Set when GitHub could not be asked (offline, timeout, rate limit). Then nothing counts as published. */
  problem?: string;
};

// ---------------------------------------------------------------------------------------------
// Finding releases
// ---------------------------------------------------------------------------------------------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** <name>-YYYYMMDD, optionally -N. `ember` never matches `ember-mini-...` or `ember-pro-...`. */
export function tagPattern(name: string): RegExp {
  return new RegExp(`^${escapeRegExp(name)}-\\d{8}(?:-\\d+)?$`);
}

type GhRelease = { tag_name?: unknown; draft?: unknown; published_at?: unknown; assets?: unknown };

/** The newest non-draft release whose tag is <name>-YYYYMMDD (as pick_release), or null. */
export function pickRelease<T extends GhRelease>(releases: readonly T[], name: string): T | null {
  const pat = tagPattern(name);
  const hits = releases.filter((r) => typeof r.tag_name === "string" && pat.test(r.tag_name) && !r.draft);
  if (hits.length === 0) return null;
  const key = (r: T) => [typeof r.published_at === "string" ? r.published_at : "", String(r.tag_name)] as const;
  return hits.reduce((best, r) => {
    const [a, b] = [key(r), key(best)];
    return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]) ? r : best;
  });
}

function parseAssets(raw: unknown): ReleaseAsset[] {
  if (!Array.isArray(raw)) return [];
  const out: ReleaseAsset[] = [];
  for (const a of raw as Array<Record<string, unknown>>) {
    if (typeof a?.name !== "string" || typeof a.browser_download_url !== "string") continue;
    const asset: ReleaseAsset = { name: a.name, size: typeof a.size === "number" ? a.size : 0, url: a.browser_download_url };
    if (typeof a.digest === "string") asset.digest = a.digest;
    out.push(asset);
  }
  return out;
}

/** The .gguf download size from the release's own file list (the whole .gguf, or its parts). */
export function ggufBytes(assets: readonly ReleaseAsset[]): number {
  return assets.filter((a) => /\.gguf(\.part\d+)?$/.test(a.name)).reduce((n, a) => n + a.size, 0);
}

/** Which Ember sizes have a published release, from a GitHub "list releases" answer. */
export function publishedFromReleases(releases: readonly GhRelease[]): Map<EmberModel, EmberRelease> {
  const out = new Map<EmberModel, EmberRelease>();
  for (const s of EMBER_SIZES) {
    const r = pickRelease(releases, s.model);
    if (!r) continue;
    const assets = parseAssets(r.assets);
    // A release without a manifest cannot be checked, so it does not count as published.
    if (!assets.some((a) => a.name === "manifest.json")) continue;
    out.set(s.model, {
      model: s.model,
      tag: String(r.tag_name),
      publishedAt: typeof r.published_at === "string" ? r.published_at : "",
      bytes: ggufBytes(assets),
      assets,
    });
  }
  return out;
}

/** Throws unless the URL is https on an allowed host. */
export function checkHost(raw: string, allowed: ReadonlySet<string> = RELEASE_HOSTS): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`refusing a download address that isn't a URL: ${raw}`);
  }
  if (u.protocol !== "https:" || !allowed.has(u.hostname)) {
    throw new Error(`refusing a download from outside the allowed GitHub hosts: ${u.protocol}//${u.host}`);
  }
  return u;
}

/** fetch that follows redirects itself, so every hop is checked against the allowed hosts. */
async function fetchAllowed(url: string, init: { fetchImpl: FetchLike; signal?: AbortSignal; accept?: string }): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    checkHost(current);
    const headers: Record<string, string> = { "user-agent": USER_AGENT };
    if (init.accept) headers.accept = init.accept;
    const res = await init.fetchImpl(current, { redirect: "manual", headers, ...(init.signal ? { signal: init.signal } : {}) });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`${new URL(current).host} answered a redirect without an address`);
      current = new URL(loc, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("too many redirects while downloading");
}

/** All releases of the repository (newest 100). Throws on network errors and non-200 answers. */
export async function listReleases(opts: { fetchImpl?: FetchLike; signal?: AbortSignal; repo?: string } = {}): Promise<GhRelease[]> {
  const url = `${RELEASE_API}/repos/${opts.repo ?? RELEASE_REPO}/releases?per_page=100`;
  const res = await fetchAllowed(url, {
    fetchImpl: opts.fetchImpl ?? fetch,
    accept: "application/vnd.github+json",
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    const limited = (res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0";
    throw new Error(limited ? "GitHub's rate limit for this network is used up; try again later" : `GitHub answered HTTP ${res.status}`);
  }
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) throw new Error("GitHub's release list was not a list");
  return body as GhRelease[];
}

/**
 * Which Ember sizes can be downloaded. Never throws: offline, a timeout or a rate limit give no
 * published sizes plus a `problem` to show, so setup never offers a download it cannot do.
 */
export async function findPublishedEmber(
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number; repo?: string } = {},
): Promise<PublishedEmber> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? RELEASE_LIST_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    const releases = await listReleases({ ...opts, signal });
    return { sizes: publishedFromReleases(releases) };
  } catch (error) {
    const e = error as { name?: string; message?: string };
    const why = e.name === "TimeoutError" || timeout.aborted ? "timed out" : (e.message ?? String(error));
    return { sizes: new Map(), problem: `Could not check GitHub for Ember downloads (${why}).` };
  }
}

// ---------------------------------------------------------------------------------------------
// Checking what was downloaded
// ---------------------------------------------------------------------------------------------

export type ManifestPart = { file: string; bytes: number; sha256: string };
export type Manifest = { name: EmberModel; gguf: string; bytes: number; sha256: string; parts: ManifestPart[]; modelfile: string };

function safeFile(f: unknown): f is string {
  return typeof f === "string" && SAFE_FILE.test(f) && !f.includes("..");
}

/** As check_manifest, plus the model must be the one asked for and every number and hash well formed. */
export function checkManifest(raw: unknown, expectedName: EmberModel): Manifest {
  const m = (raw ?? {}) as Record<string, unknown>;
  if (!EMBER_SIZES.some((s) => s.model === m.name)) throw new Error(`unexpected model name in manifest: ${JSON.stringify(m.name)}`);
  if (m.name !== expectedName) throw new Error(`the release holds ${String(m.name)}, not ${expectedName}`);
  const parts = Array.isArray(m.parts) ? (m.parts as Array<Record<string, unknown>>) : [];
  for (const f of [m.gguf, m.modelfile, ...parts.map((p) => p?.file)]) {
    if (!safeFile(f)) throw new Error(`unsafe file name in manifest: ${JSON.stringify(f)}`);
  }
  if (!String(m.gguf).endsWith(".gguf") || parts.length === 0) throw new Error("manifest has no .gguf parts");
  const sizeOk = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  const hashOk = (h: unknown): h is string => typeof h === "string" && SHA256_HEX.test(h);
  if (!sizeOk(m.bytes) || !hashOk(m.sha256)) throw new Error("manifest has no valid size and SHA-256 for the .gguf");
  let total = 0;
  for (const p of parts) {
    if (!sizeOk(p.bytes) || p.bytes > MAX_PART_BYTES || !hashOk(p.sha256)) throw new Error(`manifest part ${String(p.file)} has no valid size and SHA-256`);
    total += p.bytes;
  }
  if (total !== m.bytes) throw new Error("manifest parts do not add up to the .gguf size");
  return {
    name: m.name as EmberModel,
    gguf: m.gguf as string,
    bytes: m.bytes,
    sha256: m.sha256,
    parts: parts.map((p) => ({ file: p.file as string, bytes: p.bytes as number, sha256: p.sha256 as string })),
    modelfile: m.modelfile as string,
  };
}

/** As check_modelfile: exactly one FROM line, and it is the downloaded .gguf in the same folder. */
export function checkModelfile(text: string, gguf: string): void {
  const froms = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.toUpperCase().startsWith("FROM "));
  if (froms.length !== 1 || froms[0] !== `FROM ./${gguf}`) {
    throw new Error(`Modelfile must contain exactly 'FROM ./${gguf}', found ${JSON.stringify(froms)}`);
  }
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) h.update(chunk as Buffer);
  return h.digest("hex");
}

async function fileMatches(file: string, bytes: number, sha: string): Promise<boolean> {
  try {
    if ((await stat(file)).size !== bytes) return false;
  } catch {
    return false;
  }
  return (await sha256File(file)) === sha;
}

// ---------------------------------------------------------------------------------------------
// Downloading and installing
// ---------------------------------------------------------------------------------------------

/** Per-user download folder: %LOCALAPPDATA%\ember\models on Windows, ~/.cache/ember/models elsewhere. */
export function modelsRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  if (platform === "win32") return path.join(env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local"), "ember", "models");
  return path.join(home, ".cache", "ember", "models");
}

// ---------------------------------------------------------------------------------------------
// Which release of each size is installed
// ---------------------------------------------------------------------------------------------

export const INSTALLED_RECORD = "installed.json";

/**
 * The record of which release of each Ember size this app installed, next to the download folder:
 * %LOCALAPPDATA%\ember\installed.json on Windows, ~/.cache/ember/installed.json elsewhere.
 */
export function installedRecordPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  return path.join(path.dirname(modelsRoot(env, platform, home)), INSTALLED_RECORD);
}

/** Installed release tag by size. Never throws: a missing or broken file means nothing is recorded. */
export async function readInstalledRecord(file: string = installedRecordPath()): Promise<Map<EmberModel, string>> {
  const out = new Map<EmberModel, string>();
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return out;
  }
  const sizes = (raw as { sizes?: unknown })?.sizes;
  if (!sizes || typeof sizes !== "object") return out;
  for (const s of EMBER_SIZES) {
    const tag = (sizes as Record<string, unknown>)[s.model];
    // Only a tag of that size's own form counts; anything else is ignored, never compared.
    if (typeof tag === "string" && tagPattern(s.model).test(tag)) out.set(s.model, tag);
  }
  return out;
}

/** Record that `tag` of `model` is installed, keeping the other sizes' entries. Written in one step. */
export async function recordInstalled(model: EmberModel, tag: string, file: string = installedRecordPath()): Promise<void> {
  const current = await readInstalledRecord(file);
  current.set(model, tag);
  const text = `${JSON.stringify({ sizes: Object.fromEntries(current) }, null, 2)}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text, "utf8");
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Date and same-day number of a <name>-YYYYMMDD(-N) tag, for ordering; null for another form. */
function tagOrder(model: EmberModel, tag: string): [string, number] | null {
  if (!tagPattern(model).test(tag)) return null;
  const m = /-(\d{8})(?:-(\d+))?$/.exec(tag);
  return m ? [m[1]!, Number(m[2] ?? 0)] : null;
}

/** True only when both tags are releases of `model` and `published` is the later one. */
export function isNewerRelease(model: EmberModel, published: string, installed: string): boolean {
  const a = tagOrder(model, published);
  const b = tagOrder(model, installed);
  if (!a || !b) return false;
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

export type DownloadCheck = { bytes?: number; sha256?: string; maxBytes: number };

/**
 * Download one file to dest through dest.part, hashing as it streams. The file is kept only when
 * its size and SHA-256 match (when given); otherwise the partial file is deleted and this throws.
 */
export async function downloadFile(
  url: string,
  dest: string,
  check: DownloadCheck,
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal; onBytes?: (n: number) => void } = {},
): Promise<void> {
  const name = path.basename(dest);
  const res = await fetchAllowed(url, { fetchImpl: opts.fetchImpl ?? fetch, ...(opts.signal ? { signal: opts.signal } : {}) });
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`GitHub answered HTTP ${res.status} for ${name}`);
  }
  const part = `${dest}.part`;
  const h = createHash("sha256");
  let got = 0;
  const fh = await open(part, "w");
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      got += chunk.byteLength;
      if (got > check.maxBytes || (check.bytes !== undefined && got > check.bytes)) {
        await res.body.cancel().catch(() => {});
        throw new Error(`${name} is larger than expected; it was not kept`);
      }
      h.update(chunk);
      await fh.write(chunk);
      opts.onBytes?.(chunk.byteLength);
    }
    await fh.close();
    if (check.bytes !== undefined && got !== check.bytes) throw new Error(`${name}: got ${got} of ${check.bytes} bytes; try again`);
    if (check.sha256 && h.digest("hex") !== check.sha256) throw new Error(`${name}: SHA-256 does not match the release; the file was not kept`);
    await rename(part, dest);
  } catch (error) {
    await fh.close().catch(() => {});
    await rm(part, { force: true }).catch(() => {});
    throw error;
  }
}

/** Join the parts into the .gguf (through .joining), hashing as it writes. Throws on any mismatch. */
async function joinParts(m: Manifest, dir: string, gguf: string): Promise<void> {
  const tmp = `${gguf}.joining`;
  const h = createHash("sha256");
  let size = 0;
  const out = await open(tmp, "w");
  try {
    for (const p of m.parts) {
      for await (const chunk of createReadStream(path.join(dir, p.file), { highWaterMark: 1 << 20 })) {
        const b = chunk as Buffer;
        h.update(b);
        size += b.length;
        await out.write(b);
      }
    }
    await out.close();
    if (size !== m.bytes || h.digest("hex") !== m.sha256) throw new Error(`${m.gguf}: the joined file does not match the manifest`);
    await rename(tmp, gguf);
  } catch (error) {
    await out.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export type ReleaseProgress = { status: string; completed?: number; total?: number };

export type ExecLike = (command: string, args: string[], opts: { cwd: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }) => Promise<void>;

/** Run a program without a shell. A missing `ollama` gets a message that says what to do. */
export const runProgram: ExecLike = (command, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: opts.cwd,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
      (error, _stdout, stderr) => {
        if (!error) return resolve();
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return reject(new Error(`the \`${command}\` program was not found (install Ollama from https://ollama.com/download)`));
        const first = String(stderr ?? "").trim().split(/\r?\n/)[0]?.slice(0, 300);
        reject(new Error(`\`${command} ${args.join(" ")}\` failed${first ? `: ${first}` : ""}`));
      },
    );
  });

export type InstallOptions = {
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  onProgress?: (p: ReleaseProgress) => void;
  /** Download folder; the release goes in <root>/<tag>. Defaults to modelsRoot(). */
  root?: string;
  exec?: ExecLike;
  /** Ollama's address, passed to `ollama create` as OLLAMA_HOST when setup uses a non-default one. */
  ollamaHost?: string;
  /**
   * Where the installed tag is recorded after `ollama create` succeeds. Defaults to
   * installedRecordPath(), or <root>/installed.json when `root` is given.
   */
  recordFile?: string;
};

/**
 * Download, check and install one published Ember size, as fetch_release.fetch does. Parts and a
 * .gguf already on disk with the right size and SHA-256 are not downloaded again. The parts are
 * deleted after a successful join, and the whole download folder after `ollama create` succeeds
 * (it stays when create fails, so a retry needs no new download). The installed tag is then
 * recorded (installed.json), so setup can offer a newer release later. Returns that folder's path.
 */
export async function installEmberRelease(release: EmberRelease, opts: InstallOptions = {}): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signal = opts.signal;
  const report = opts.onProgress ?? (() => {});
  if (!tagPattern(release.model).test(release.tag)) throw new Error(`release tag ${release.tag} is not a ${release.model} release`);
  const dir = path.join(opts.root ?? modelsRoot(), release.tag);
  await mkdir(dir, { recursive: true });
  const assets = new Map(release.assets.map((a) => [a.name, a]));
  const asset = (name: string): ReleaseAsset => {
    const a = assets.get(name);
    if (!a) throw new Error(`release ${release.tag} is missing ${name}`);
    return a;
  };
  const pinned = (a: ReleaseAsset) => (a.digest?.startsWith("sha256:") ? a.digest.slice(7).toLowerCase() : undefined);
  const dl: { fetchImpl: FetchLike; signal?: AbortSignal } = signal ? { fetchImpl, signal } : { fetchImpl };
  const small = async (name: string): Promise<string> => {
    const a = asset(name);
    const sha = pinned(a);
    await downloadFile(a.url, path.join(dir, name), { maxBytes: MAX_SMALL_FILE_BYTES, ...(sha ? { sha256: sha } : {}) }, dl);
    return readFile(path.join(dir, name), "utf8");
  };

  report({ status: `reading ${release.tag} from GitHub` });
  let raw: unknown;
  try {
    raw = JSON.parse(await small("manifest.json"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`release ${release.tag} has a manifest.json that is not JSON`);
    throw error;
  }
  const m = checkManifest(raw, release.model);
  const gguf = path.join(dir, m.gguf);
  const total = m.bytes;
  let done = 0;
  let last = 0;
  const tick = (n: number, status: string) => {
    done += n;
    const now = Date.now();
    // Ink redraws on every report; a few per second is enough for a progress bar.
    if (now - last >= 100 || done === total) {
      last = now;
      report({ status, completed: done, total });
    }
  };

  if (await fileMatches(gguf, m.bytes, m.sha256)) {
    tick(total, `${m.gguf} is already downloaded and checked`);
  } else {
    for (const p of m.parts) {
      const file = path.join(dir, p.file);
      const status = `downloading ${p.file} from GitHub`;
      if (await fileMatches(file, p.bytes, p.sha256)) {
        tick(p.bytes, status);
        continue;
      }
      await downloadFile(asset(p.file).url, file, { bytes: p.bytes, sha256: p.sha256, maxBytes: MAX_PART_BYTES }, { ...dl, onBytes: (n) => tick(n, status) });
    }
    const single = m.parts.length === 1 && m.parts[0]!.file === m.gguf;
    if (!single) {
      report({ status: "checking and joining the parts", completed: total, total });
      await joinParts(m, dir, gguf);
      for (const p of m.parts) if (p.file !== m.gguf) await rm(path.join(dir, p.file), { force: true });
    }
  }

  const modelfile = await small(m.modelfile);
  checkModelfile(modelfile, m.gguf);
  signal?.throwIfAborted();
  report({ status: `adding ${m.name} to Ollama`, completed: total, total });
  const env = opts.ollamaHost ? { ...process.env, OLLAMA_HOST: opts.ollamaHost } : undefined;
  await (opts.exec ?? runProgram)("ollama", ["create", m.name, "-f", m.modelfile], {
    cwd: dir,
    ...(signal ? { signal } : {}),
    ...(env ? { env } : {}),
  });
  // Ollama copied the weights into its own store, so the download folder is a redundant copy of
  // up to 6 GB. It is kept only when create fails (that throws above), so a retry needs no download.
  await rm(dir, { recursive: true, force: true });
  // The model is installed either way; a record that cannot be written only means setup will not
  // offer updates for this size (it then shows plain "installed").
  const recordFile = opts.recordFile ?? (opts.root ? path.join(opts.root, INSTALLED_RECORD) : installedRecordPath());
  await recordInstalled(m.name, release.tag, recordFile).catch(() => {});
  report({ status: "success", completed: total, total });
  return dir;
}
