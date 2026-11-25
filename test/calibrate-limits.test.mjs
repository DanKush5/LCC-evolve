import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quickValues } from '../bin/calibrate.mjs';
import { resolveConfig } from '../bin/config.mjs';

const P1 = {
  gpu: { vendor: 'nvidia', name: 'RTX 5070', vramMB: 12227, freeMB: 11000 },
  ramMB: 65536,
  freeRamMB: 50000,
  cpu: { cores: 6, threads: 12 }
};
const meta = {
  arch: 'qwen35',
  layers: 32,
  attnLayers: 8,
  kvHeads: 4,
  headDim: 256,
  ctxLen: 262144,
  fileBytes: 5.7 * 2 ** 30
};

test('user server.parallel overrides flat server.parallel', () => {
  const cfg = resolveConfig({ user: { server: { parallel: 3 }, locked: ['server.parallel'] }, hw: P1 });
  const result = quickValues({ hw: P1, meta, cfg });
  assert.equal(result.flat['server.parallel'], 3);
});

test('user limits.maxThreads overrides flat server.threads', () => {
  const cfg = resolveConfig({ user: { limits: { maxThreads: 2 } }, hw: P1 });
  const result = quickValues({ hw: P1, meta, cfg });
  assert.equal(result.flat['server.threads'], 2);
});

test('user limits.maxRamPct reduces cacheRamMB', () => {
  const cfgDefault = resolveConfig({ user: {}, hw: P1 });
  const cfgLowRam = resolveConfig({ user: { limits: { maxRamPct: 20 } }, hw: P1 });
  const resultDefault = quickValues({ hw: P1, meta, cfg: cfgDefault });
  const resultLowRam = quickValues({ hw: P1, meta, cfg: cfgLowRam });
  assert.ok(resultLowRam.estimates.ramMB < resultDefault.estimates.ramMB,
    'cacheRamMB with maxRamPct 20 should be less than default');
});

test('user vm.count reduces cacheRamMB', () => {
  const cfgDefault = resolveConfig({ user: {}, hw: P1 });
  const cfgWithVm = resolveConfig({ user: { vm: { count: 3, memoryMB: 4096 } }, hw: P1 });
  const resultDefault = quickValues({ hw: P1, meta, cfg: cfgDefault });
  const resultWithVm = quickValues({ hw: P1, meta, cfg: cfgWithVm });
  assert.ok(resultWithVm.estimates.ramMB <= resultDefault.estimates.ramMB,
    'cacheRamMB with vm should be less than or equal to default');
});

test('user limits.maxVramPct caps ctx at default', () => {
  const cfgDefault = resolveConfig({ user: {}, hw: P1 });
  const cfgLowVram = resolveConfig({ user: { limits: { maxVramPct: 50 } }, hw: P1 });
  const resultDefault = quickValues({ hw: P1, meta, cfg: cfgDefault });
  const resultLowVram = quickValues({ hw: P1, meta, cfg: cfgLowVram });
  assert.ok(resultLowVram.values.server.ctx <= resultDefault.values.server.ctx,
    'ctx with maxVramPct 50 should be <= default ctx');
});

test('locked coordination.maxActiveTasks keeps user value', () => {
  const cfg = resolveConfig({ user: { coordination: { maxActiveTasks: 5 }, locked: ['coordination.maxActiveTasks'] }, hw: P1 });
  const result = quickValues({ hw: P1, meta, cfg });
  assert.equal(result.flat['coordination.maxActiveTasks'], 5);
});

test('compact.thresholdTokens threshold <= Math.floor(ctx / maxActiveTasks * 0.5) and <= cfg.compact.thresholdTokens', () => {
  const cfg = resolveConfig({ user: {}, hw: P1 });
  const result = quickValues({ hw: P1, meta, cfg });
  const ctx = result.flat['server.ctx'];
  const maxActiveTasks = result.flat['coordination.maxActiveTasks'];
  const cap = Math.floor(ctx / maxActiveTasks * 0.5);
  const cfgCompactThreshold = cfg.compact?.thresholdTokens;
  const compactThreshold = result.flat['compact.thresholdTokens'];
  if (compactThreshold !== undefined) {
    assert.ok(compactThreshold <= cap,
      'compact.thresholdTokens should be <= Math.floor(ctx / maxActiveTasks * 0.5)');
    if (cfgCompactThreshold !== undefined) {
      assert.ok(compactThreshold <= cfgCompactThreshold,
        'compact.thresholdTokens should be <= cfg.compact.thresholdTokens');
    }
  }
});

test('locked compact.thresholdTokens keeps its effective cfg value in flat', () => {
  const cfg = resolveConfig({ user: { locked: ['compact.thresholdTokens'] }, hw: P1 });
  const result = quickValues({ hw: P1, meta, cfg });
  assert.equal(result.flat['compact.thresholdTokens'], cfg.compact.thresholdTokens);
});
