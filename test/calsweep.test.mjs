import assert from 'node:assert/strict'
import test from 'node:test'
import { sweepCalibration } from '../bin/calsweep.mjs'

const score = (flat) => 100 - 10 * Math.abs(Math.log2(flat['server.parallel'] / 8)) - 5 * Math.abs(Math.log2(flat['server.ubatch'] / 2048))
const estimate = (flat) => {
  const vramMB = flat['server.ctx'] > 300000 ? 20000 : 1000
  return { vramMB, ramMB: 1000, vramCapMB: flat['server.ctx'] > 300000 ? 20000 : 10000, ramCapMB: 10000 }
}

test('calsweep baseline', async () => {
  let spyCalls = 0
  const runTrial = async (flat) => {
    spyCalls++
    return { score: score(flat), ok: true, reason: 'ok' }
  }
  const result = await sweepCalibration({
    start: {
      'server.parallel': 4, 'server.ctx': 65536, 'server.ubatch': 512, 'server.batch': 2048,
      'server.cacheTypeK': 'q8_0', 'server.cacheTypeV': 'q8_0', 'server.kvUnified': true,
      'server.flashAttn': 'on', 'server.threads': 6
    },
    locked: [],
    limits: { cores: 6, logical: 12 },
    estimate,
    runTrial,
    budgetMs: 60000
  })
  assert.strictEqual(result.best['server.parallel'], 8)
  assert.strictEqual(result.best['server.ubatch'], 2048)
  assert.strictEqual(result.startScore, 80)
  assert.ok(result.trials.some(t => t.axis === 'baseline'))
})

test('calsweep locked parallel', async () => {
  let spyCalls = 0
  const runTrial = async (flat) => {
    spyCalls++
    return { score: score(flat), ok: true, reason: 'ok' }
  }
  const result = await sweepCalibration({
    start: {
      'server.parallel': 4, 'server.ctx': 65536, 'server.ubatch': 512, 'server.batch': 2048,
      'server.cacheTypeK': 'q8_0', 'server.cacheTypeV': 'q8_0', 'server.kvUnified': true,
      'server.flashAttn': 'on', 'server.threads': 6
    },
    locked: ['server.parallel'],
    limits: { cores: 6, logical: 12 },
    estimate,
    runTrial,
    budgetMs: 60000
  })
  assert.strictEqual(result.best['server.parallel'], 4)
  assert.ok(result.trials.some(t => t.axis === 'baseline'))
})

test('calsweep over cap skipped', async () => {
  let spyCalls = 0
  const runTrial = async (flat) => {
    spyCalls++
    return { score: score(flat), ok: true, reason: 'ok' }
  }
  const result = await sweepCalibration({
    start: {
      'server.parallel': 4, 'server.ctx': 65536, 'server.ubatch': 512, 'server.batch': 2048,
      'server.cacheTypeK': 'q8_0', 'server.cacheTypeV': 'q8_0', 'server.kvUnified': true,
      'server.flashAttn': 'on', 'server.threads': 6
    },
    locked: [],
    limits: { cores: 6, logical: 12 },
    estimate: () => ({ vramMB: 1000, ramMB: 1000, vramCapMB: 500, ramCapMB: 10000 }),
    runTrial,
    budgetMs: 60000
  })
  assert.ok(result.skipped.some(s => s.reason === 'over-cap'))
  assert.equal(spyCalls, 1, 'only the baseline trial should run when every candidate is over cap')
  assert.ok(result.trials.every(t => t.axis === 'baseline'))
})
