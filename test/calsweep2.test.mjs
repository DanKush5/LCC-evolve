import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { sweepCalibration } from '../bin/calsweep.mjs'

const start = {
  'server.parallel': 8, 'server.ctx': 131072, 'server.ubatch': 2048, 'server.batch': 2048,
  'server.cacheTypeK': 'q8_0', 'server.cacheTypeV': 'q8_0', 'server.kvUnified': true,
  'server.flashAttn': 'on', 'server.threads': 6
}
const base = {
  start,
  limits: { cores: 6, logical: 12 },
  estimate: () => ({ vramMB: 1000, ramMB: 1000, vramCapMB: 10000, ramCapMB: 10000 }),
  budgetMs: 60000
}

test('case 1: runTrial always fails -> mode sweep-failed', async () => {
  const result = await sweepCalibration({
    ...base,
    runTrial: () => ({ score: 0, ok: false, reason: 'x' })
  })
  assert.strictEqual(result.mode, 'sweep-failed')
})

test('case 2: AbortController aborted on 3rd call -> mode sweep-partial, trials <= 4', async () => {
  const controller = new AbortController()
  let callCount = 0
  const runTrial = async () => {
    callCount++
    if (callCount === 3) {
      controller.abort()
      return { score: 0, ok: false, reason: 'aborted' }
    }
    return { score: 10, ok: true, reason: 'ok' }
  }
  const result = await sweepCalibration({ ...base, runTrial, signal: controller.signal })
  assert.strictEqual(result.mode, 'sweep-partial')
  assert.ok(result.best, 'best should be defined after aborted runTrial')
  assert.ok(result.trials.length <= 4, `expected <= 4 trials, got ${result.trials.length}`)
})

test('case 3: constant score 50 (never improves) -> each axis stops after two non-improvements', async () => {
  const result = await sweepCalibration({
    ...base,
    runTrial: () => ({ score: 50, ok: true, reason: 'ok' })
  })
  for (const axis of new Set(result.trials.map(t=>t.axis))) {
    assert.ok(result.trials.filter(t=>t.axis===axis).length<=2, axis+' should stop after two trials');
  }
})

test('case 4: measureConcurrency score min(level,6)*10 -> maxActiveTasks === 6', async () => {
  const result = await sweepCalibration({
    ...base,
    runTrial: () => ({ score: 50, ok: true, reason: 'ok' }),
    measureConcurrency: async (flat, level) => ({ score: Math.min(level, 6) * 10 })
  })
  assert.strictEqual(result.best['coordination.maxActiveTasks'], 6)
})

test('case 5: locked coordination.maxActiveTasks start value 5 -> stays 5', async () => {
  const result = await sweepCalibration({
    ...base,
    start: { ...start, 'coordination.maxActiveTasks': 5 },
    locked: ['coordination.maxActiveTasks'],
    runTrial: () => ({ score: 50, ok: true, reason: 'ok' })
  })
  assert.strictEqual(result.best['coordination.maxActiveTasks'], 5)
})
