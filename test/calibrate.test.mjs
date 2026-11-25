import test from 'node:test';
import assert from 'node:assert/strict';
import { quickValues, estimateVramMB } from '../bin/calibrate.mjs';
import { resolveConfig } from '../bin/config.mjs';

const MB = 1024 * 1024;

const meta = {
  arch: 'qwen35',
  layers: 32,
  attnLayers: 8,
  kvHeads: 4,
  headDim: 256,
  ctxLen: 262144,
  fileBytes: 5.7 * MB
};

const cfg = resolveConfig({ user: {}, hw: {} });

const profiles = {
  P1: {
    hw: {
      gpu: { vendor: 'nvidia', name: 'RTX 5070', vramMB: 12227, freeMB: 11000 },
      ramMB: 65536,
      freeRamMB: 50000,
      cpu: { cores: 6, threads: 12 }
    },
    meta,
    cfg
  },
  P2: {
    hw: {
      gpu: { vendor: 'nvidia', name: 'RTX 5090', vramMB: 24576, freeMB: 20000 },
      ramMB: 32768,
      freeRamMB: 25000,
      cpu: { cores: 8, threads: 16 }
    },
    meta,
    cfg
  },
  P3: {
    hw: {
      gpu: null,
      ramMB: 16384,
      freeRamMB: 10000,
      cpu: { cores: 4, threads: 8 }
    },
    meta,
    cfg
  }
};

test('quickValues P1 GPU', () => {
  const { values, flat, estimates, vramSplit, maxActiveTasks } = quickValues(profiles.P1);

  assert.ok(flat['server.ctx'] >= 150000, 'P1 ctx >= 150000');
  assert.ok(flat['server.ctx'] % 4096 === 0, 'P1 ctx % 4096 == 0');
  assert.ok(values.server.parallel >= 8 && values.server.parallel <= 12, 'P1 parallel between 8 and 12');
  assert.strictEqual(values.server.ubatch, 2048, 'P1 ubatch 2048');
  assert.strictEqual(values.server.threads, 6, 'P1 threads 6');
  assert.ok(values.server.cacheRamMB % 1024 === 0, 'P1 cacheRamMB % 1024 == 0');
  assert.ok(values.server.cacheRamMB <= 24576, 'P1 cacheRamMB <= 24576');
  assert.ok(estimates.vramMB <= 12227 * 0.95, 'P1 estimates.vramMB <= 12227*0.95');
  assert.ok(maxActiveTasks >= 1 && maxActiveTasks <= 8, 'P1 maxActiveTasks between 1 and 8');

  if (vramSplit) {
    assert.ok(vramSplit.modelMB >= 0 && typeof vramSplit.modelMB === 'number', 'P1 vramSplit.modelMB >= 0');
    assert.ok(vramSplit.kvMB >= 0 && typeof vramSplit.kvMB === 'number', 'P1 vramSplit.kvMB >= 0');
    assert.ok(vramSplit.computeMB >= 0 && typeof vramSplit.computeMB === 'number', 'P1 vramSplit.computeMB >= 0');
    assert.ok(vramSplit.headroomMB >= 0 && typeof vramSplit.headroomMB === 'number', 'P1 vramSplit.headroomMB >= 0');
    const sum = vramSplit.modelMB + vramSplit.kvMB + vramSplit.computeMB + vramSplit.headroomMB;
    assert.ok(Math.abs(sum - vramSplit.capMB) <= 2, 'P1 vramSplit sum within 2 MB of capMB');
  }
});

test('quickValues P2 GPU', () => {
  const { values, flat, estimates, vramSplit, maxActiveTasks } = quickValues(profiles.P2);

  assert.ok(estimates.vramMB <= 24576 * 0.95, 'P2 estimates.vramMB <= 24576*0.95');

  const p1Cache = profiles.P1.hw.ramMB / 1024;
  assert.ok(values.server.cacheRamMB < p1Cache, 'P2 cacheRamMB < P1 cache');

  if (vramSplit) {
    assert.ok(vramSplit.modelMB >= 0 && typeof vramSplit.modelMB === 'number', 'P2 vramSplit.modelMB >= 0');
    assert.ok(vramSplit.kvMB >= 0 && typeof vramSplit.kvMB === 'number', 'P2 vramSplit.kvMB >= 0');
    assert.ok(vramSplit.computeMB >= 0 && typeof vramSplit.computeMB === 'number', 'P2 vramSplit.computeMB >= 0');
    assert.ok(vramSplit.headroomMB >= 0 && typeof vramSplit.headroomMB === 'number', 'P2 vramSplit.headroomMB >= 0');
    const sum = vramSplit.modelMB + vramSplit.kvMB + vramSplit.computeMB + vramSplit.headroomMB;
    assert.ok(Math.abs(sum - vramSplit.capMB) <= 2, 'P2 vramSplit sum within 2 MB of capMB');
  }
});

test('quickValues P3 CPU', () => {
  const { values, flat, estimates } = quickValues(profiles.P3);

  assert.strictEqual(flat['server.ngl'], 0, 'P3 server.ngl == 0');
  assert.ok(values.server.parallel <= 4, 'P3 parallel <= 4');
  assert.strictEqual(values.server.ubatch, 512, 'P3 ubatch 512');
});
