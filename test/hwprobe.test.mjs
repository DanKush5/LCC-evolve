import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseNvidiaCsv, probeHardware } from '../bin/hwprobe.mjs';

const CSV = 'NVIDIA GeForce RTX 5070, 12227, 11000, 572.83, 250.00\nNVIDIA T400, 2048, 1900, 572.83, [N/A]';
const CPU = '[{"Name":"Test CPU","NumberOfCores":4,"NumberOfLogicalProcessors":8}]';
const gpuExec = (cmd) => (cmd === 'nvidia-smi' ? CSV : cmd === 'powershell' ? CPU : null);

async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hwprobe-'));
  try {
    await fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('parseNvidiaCsv picks the largest GPU', () => {
  const r = parseNvidiaCsv(CSV);
  assert.ok(r.name.includes('5070'));
  assert.equal(r.vramMB, 12227);
  assert.equal(r.powerLimitW, 250);
});

test('parseNvidiaCsv of empty string is null', () => {
  assert.equal(parseNvidiaCsv(''), null);
});

test('probeHardware reports nvidia gpu, ram and cpu threads', () => withHome(async (home) => {
  const r = await probeHardware({ refresh: true, home, exec: gpuExec });
  assert.equal(r.gpu.vendor, 'nvidia');
  assert.ok(r.ramMB > 0);
  assert.ok(r.cpu.threads >= 1);
}));

test('probeHardware gpu is null when exec returns null', () => withHome(async (home) => {
  const r = await probeHardware({ refresh: true, home, exec: () => null });
  assert.equal(r.gpu, null);
}));

test('probeHardware returns cached result when exec throws on second call', () => withHome(async (home) => {
  const first = await probeHardware({ refresh: true, home, exec: gpuExec });
  const second = await probeHardware({ refresh: false, home, exec: () => { throw new Error('boom'); } });
  assert.deepEqual(second.gpu, first.gpu);
  assert.equal(second.probedAt, first.probedAt);
}));

test('refresh:true ignores the cache and re-probes', () => withHome(async (home) => {
  await probeHardware({ refresh: true, home, exec: gpuExec });
  const r = await probeHardware({ refresh: true, home, exec: () => null });
  assert.equal(r.gpu, null);
}));
