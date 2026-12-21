// What this computer can run: total and free RAM, CPU cores and NVIDIA GPU memory, and which
// Ember size fits it. Detection is read-only and quick; recommendSize is a pure function.

import { execFile } from "node:child_process";
import os from "node:os";

export type GpuInfo = { name: string; vramMB: number };

export type DeviceInfo = {
  totalRamBytes: number;
  freeRamBytes: number;
  cpuCores: number;
  /** NVIDIA GPUs found by nvidia-smi. Empty when there is none or nvidia-smi is missing or failed. */
  gpus: GpuInfo[];
};

export type EmberModel = "ember-mini" | "ember" | "ember-pro" | "ember-max";

export type EmberSize = { model: EmberModel; params: string; runSize: string };

/** The Ember sizes, smallest first. runSize is roughly the memory the model needs while it runs. */
export const EMBER_SIZES: readonly EmberSize[] = [
  { model: "ember-mini", params: "0.8B", runSize: "about 1 GB" },
  { model: "ember", params: "2B", runSize: "about 2 GB" },
  { model: "ember-pro", params: "4B", runSize: "about 3 GB" },
  { model: "ember-max", params: "9B", runSize: "about 6 GB" },
];

export function emberSize(model: EmberModel): EmberSize {
  return EMBER_SIZES.find((s) => s.model === model) ?? EMBER_SIZES[1]!;
}

/** True for an Ember size name, with or without a tag ("ember", "ember-pro:latest"). */
export function isEmberSizeName(name: string): boolean {
  return /^ember(-mini|-pro|-max)?(:[^\s]*)?$/i.test(name.trim());
}

const GIB = 1024 ** 3;

/**
 * RAM as the size printed on the box. The OS reports a little less than the installed amount
 * (a "16 GB" laptop shows about 15.7 GiB), so round to the nearest whole GB.
 */
export function nominalRamGB(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.round(bytes / GIB);
}

/** The largest GPU memory in whole GB (nvidia-smi reports MiB: a 6 GB card is 6144). */
export function largestVramGB(gpus: readonly GpuInfo[]): number {
  const mb = gpus.reduce((best, g) => (Number.isFinite(g.vramMB) && g.vramMB > best ? g.vramMB : best), 0);
  return Math.round(mb / 1024);
}

/**
 * Pick the Ember size for a device.
 * RAM alone: under 8 GB -> ember-mini; 8 to 16 GB -> ember; more than 16 GB (24 GB) -> ember-pro;
 * 32 GB or more -> ember-max. An NVIDIA GPU can raise it: 6 GB+ of VRAM -> at least ember-pro,
 * 12 GB+ -> ember-max. The larger of the two wins.
 */
export function recommendSize(device: DeviceInfo): { model: EmberModel; reason: string } {
  const ram = nominalRamGB(device.totalRamBytes);
  const vram = largestVramGB(device.gpus);

  // Compared in GiB as the OS reports it, with slack: an "8 GB" laptop that lends memory to its
  // built-in graphics can show 7.3 GiB, a "32 GB" one about 30.
  const gib = Number.isFinite(device.totalRamBytes) && device.totalRamBytes > 0 ? device.totalRamBytes / GIB : 0;
  const ramTier = gib >= 29 ? 3 : gib >= 20 ? 2 : gib >= 7 ? 1 : 0;
  const gpuTier = vram >= 12 ? 3 : vram >= 6 ? 2 : 0;
  const tier = Math.max(ramTier, gpuTier);
  const size = EMBER_SIZES[tier]!;

  let reason: string;
  if (gpuTier > ramTier) {
    reason = `the GPU has ${vram} GB of memory, enough for ${size.model} (${size.params}, ${size.runSize} to run)`;
  } else if (tier === 0) {
    reason = `${ram} GB of RAM is tight, so the smallest size (${size.params}, ${size.runSize} to run) keeps the computer responsive`;
  } else {
    reason = `${ram} GB of RAM runs ${size.model} (${size.params}, ${size.runSize} to run) comfortably`;
  }
  return { model: size.model, reason };
}

/** One line for the setup screen, e.g. "16 GB RAM, no NVIDIA GPU -> ember (2B)". */
export function deviceSummary(device: DeviceInfo, rec = recommendSize(device)): string {
  const ram = nominalRamGB(device.totalRamBytes);
  const best = [...device.gpus].sort((a, b) => b.vramMB - a.vramMB)[0];
  const gpu = best ? `${best.name} (${largestVramGB(device.gpus)} GB)` : "no NVIDIA GPU";
  return `${ram} GB RAM, ${gpu} -> ${rec.model} (${emberSize(rec.model).params})`;
}

/** Free RAM right now, in GB with one decimal (for a "close other apps" hint). */
export function freeRamGB(device: DeviceInfo): number {
  if (!Number.isFinite(device.freeRamBytes) || device.freeRamBytes <= 0) return 0;
  return Math.round((device.freeRamBytes / GIB) * 10) / 10;
}

/**
 * Parse `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`, one GPU per
 * line: "NVIDIA GeForce RTX 3060, 12288". Lines without a usable number ("[N/A]") are skipped.
 */
export function parseNvidiaSmi(stdout: string): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    const comma = line.lastIndexOf(",");
    if (comma <= 0) continue;
    const name = line.slice(0, comma).trim();
    const mbText = line.slice(comma + 1).trim();
    if (!name || !/^\d+(\.\d+)?$/.test(mbText)) continue;
    const vramMB = Number(mbText);
    if (vramMB > 0) gpus.push({ name, vramMB });
  }
  return gpus;
}

export const NVIDIA_SMI_ARGS = ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"];
export const NVIDIA_SMI_TIMEOUT_MS = 3_000;

export type DetectGpuOptions = {
  /** The program to run (tests point this at a fake). Never run through a shell. */
  command?: string;
  args?: string[];
  timeoutMs?: number;
};

/** Ask nvidia-smi for the GPUs. Missing program, an error, a timeout or odd output all mean "no GPU". */
export function detectGpus(opts: DetectGpuOptions = {}): Promise<GpuInfo[]> {
  const command = opts.command ?? "nvidia-smi";
  const args = opts.args ?? NVIDIA_SMI_ARGS;
  const timeout = opts.timeoutMs ?? NVIDIA_SMI_TIMEOUT_MS;
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        args,
        { timeout, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 64 * 1024, encoding: "utf8" },
        (error, stdout) => resolve(error ? [] : parseNvidiaSmi(String(stdout))),
      );
    } catch {
      resolve([]);
    }
  });
}

export async function detectDevice(opts: DetectGpuOptions = {}): Promise<DeviceInfo> {
  const gpus = await detectGpus(opts);
  return {
    totalRamBytes: os.totalmem(),
    freeRamBytes: os.freemem(),
    cpuCores: os.availableParallelism?.() ?? os.cpus().length,
    gpus,
  };
}
