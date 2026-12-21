// Device detection and the Ember size recommendation. Devices are fakes; nvidia-smi is replaced by
// a small node script run through execFile (no shell), so no real GPU or Ollama is involved.

import test from "node:test";
import assert from "node:assert/strict";

import {
  deviceSummary,
  detectDevice,
  detectGpus,
  isEmberSizeName,
  largestVramGB,
  nominalRamGB,
  parseNvidiaSmi,
  recommendSize,
} from "../src/device.ts";

const GIB = 1024 ** 3;
// What the OS reports is a little under the installed amount ("16 GB" shows about 15.7 GiB).
const ram = (gb) => Math.round(gb * GIB * 0.98);
const device = (gb, gpus = []) => ({ totalRamBytes: ram(gb), freeRamBytes: ram(gb / 2), cpuCores: 8, gpus });
const gpu = (gb, name = "NVIDIA Test GPU") => ({ name, vramMB: gb * 1024 });

test("recommendSize: RAM only, no GPU", () => {
  const cases = [
    [2, "ember-mini"],
    [4, "ember-mini"],
    [6, "ember-mini"],
    [8, "ember"],
    [12, "ember"],
    [16, "ember"],
    [24, "ember-pro"],
    [32, "ember-max"],
    [64, "ember-max"],
    [200, "ember-max"],
  ];
  for (const [gb, want] of cases) {
    assert.equal(recommendSize(device(gb)).model, want, `${gb} GB RAM`);
  }
  // Laptops that lend RAM to built-in graphics report less than the box says.
  const raw = (gib) => ({ totalRamBytes: gib * GIB, freeRamBytes: GIB, cpuCores: 4, gpus: [] });
  assert.equal(recommendSize(raw(7.3)).model, "ember", "an 8 GB laptop showing 7.3 GiB");
  assert.equal(recommendSize(raw(6.5)).model, "ember-mini");
  assert.equal(recommendSize(raw(13.8)).model, "ember", "a 16 GB laptop showing 13.8 GiB");
  assert.equal(recommendSize(raw(29.8)).model, "ember-max", "a 32 GB laptop showing 29.8 GiB");
});

test("recommendSize: GPU memory raises the size, never lowers it", () => {
  assert.equal(recommendSize(device(8, [gpu(4)])).model, "ember", "a 4 GB GPU does not help");
  assert.equal(recommendSize(device(8, [gpu(6)])).model, "ember-pro");
  assert.equal(recommendSize(device(4, [gpu(6)])).model, "ember-pro");
  assert.equal(recommendSize(device(16, [gpu(8)])).model, "ember-pro");
  assert.equal(recommendSize(device(8, [gpu(12)])).model, "ember-max");
  assert.equal(recommendSize(device(16, [gpu(16)])).model, "ember-max");
  assert.equal(recommendSize(device(64, [gpu(4)])).model, "ember-max", "RAM alone already gives max");
  // nvidia-smi reports MiB; a "6 GB" laptop card can show slightly under 6144.
  assert.equal(recommendSize(device(8, [{ name: "laptop", vramMB: 6141 }])).model, "ember-pro");
  // The biggest of several GPUs counts.
  assert.equal(recommendSize(device(8, [gpu(2), gpu(12)])).model, "ember-max");
  assert.match(recommendSize(device(8, [gpu(12)])).reason, /GPU has 12 GB/);
});

test("recommendSize: odd inputs fall back to the smallest size", () => {
  assert.equal(recommendSize({ totalRamBytes: 0, freeRamBytes: 0, cpuCores: 1, gpus: [] }).model, "ember-mini");
  assert.equal(recommendSize({ totalRamBytes: NaN, freeRamBytes: NaN, cpuCores: 1, gpus: [] }).model, "ember-mini");
  assert.equal(recommendSize({ totalRamBytes: ram(4), freeRamBytes: 0, cpuCores: 1, gpus: [{ name: "x", vramMB: NaN }] }).model, "ember-mini");
  assert.equal(nominalRamGB(ram(16)), 16);
  assert.equal(largestVramGB([]), 0);
});

test("deviceSummary reads like the setup line", () => {
  assert.equal(deviceSummary(device(16)), "16 GB RAM, no NVIDIA GPU -> ember (2B)");
  assert.equal(deviceSummary(device(4)), "4 GB RAM, no NVIDIA GPU -> ember-mini (0.8B)");
  assert.equal(
    deviceSummary(device(16, [gpu(12, "NVIDIA GeForce RTX 3060")])),
    "16 GB RAM, NVIDIA GeForce RTX 3060 (12 GB) -> ember-max (9B)",
  );
});

test("parseNvidiaSmi: one GPU per line, bad lines skipped", () => {
  assert.deepEqual(parseNvidiaSmi("NVIDIA GeForce RTX 3060, 12288\r\n"), [{ name: "NVIDIA GeForce RTX 3060", vramMB: 12288 }]);
  assert.deepEqual(parseNvidiaSmi("A, 6144\nB, 24564\n"), [
    { name: "A", vramMB: 6144 },
    { name: "B", vramMB: 24564 },
  ]);
  assert.deepEqual(parseNvidiaSmi("Weird, Name, 8192"), [{ name: "Weird, Name", vramMB: 8192 }]);
  assert.deepEqual(parseNvidiaSmi("GPU, [N/A]\n\n, 100\nNo devices were found\nZero, 0"), []);
  assert.deepEqual(parseNvidiaSmi(""), []);
});

test("detectGpus: runs the program without a shell and parses its output", async () => {
  const gpus = await detectGpus({
    command: process.execPath,
    args: ["-e", "console.log('NVIDIA GeForce RTX 4070, 12282')"],
  });
  assert.deepEqual(gpus, [{ name: "NVIDIA GeForce RTX 4070", vramMB: 12282 }]);
});

test("detectGpus: missing program, failure or a hang all mean no GPU", async () => {
  assert.deepEqual(await detectGpus({ command: "ember-no-such-nvidia-smi-xyz" }), []);
  assert.deepEqual(await detectGpus({ command: process.execPath, args: ["-e", "console.log('A, 8192'); process.exit(3)"] }), []);
  const started = Date.now();
  const hung = await detectGpus({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], timeoutMs: 300 });
  assert.deepEqual(hung, []);
  assert.ok(Date.now() - started < 5000, "the timeout stops a hung nvidia-smi");
});

test("detectDevice: real RAM and cores, GPU from the (fake) nvidia-smi", async () => {
  const d = await detectDevice({ command: process.execPath, args: ["-e", "console.log('Fake, 6144')"] });
  assert.ok(d.totalRamBytes > 0);
  assert.ok(d.freeRamBytes > 0);
  assert.ok(d.cpuCores >= 1);
  assert.deepEqual(d.gpus, [{ name: "Fake", vramMB: 6144 }]);
});

test("isEmberSizeName", () => {
  for (const n of ["ember", "ember:latest", "ember-mini", "ember-pro:latest", "EMBER-MAX"]) assert.equal(isEmberSizeName(n), true, n);
  for (const n of ["embers", "ember-ultra", "qwen3.5:2b", "my-ember"]) assert.equal(isEmberSizeName(n), false, n);
});
