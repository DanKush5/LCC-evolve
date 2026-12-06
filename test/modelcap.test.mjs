import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capabilityFrom, writeCapability, thresholds, DEFAULT_CAP, applyHard, measureDetailed } from '../bin/modelcap.mjs';
import { activeTier, normTier, tierFile } from '../bin/tier.mjs';
import { readCatalog } from '../bin/config.mjs';

const tmp = (cat) => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'mcap-'));
  fs.mkdirSync(path.join(h, 'config'), { recursive: true });
  fs.writeFileSync(path.join(h, 'config', 'models.json'), JSON.stringify(cat));
  return h;
};

test('thresholds: high needs core ratio and long suite; medium core only', () => {
  assert.equal(capabilityFrom({ core: 0.9, ref: 1, longBest: 0.8 }), 'high');
  assert.equal(capabilityFrom({ core: 0.85, ref: 1, longBest: 0.79 }), 'medium');
  assert.equal(capabilityFrom({ core: 0.6, ref: 1, longBest: 0 }), 'medium');
  assert.equal(capabilityFrom({ core: 0.59, ref: 1, longBest: 1 }), 'low');
  assert.equal(capabilityFrom({ core: 0.5, ref: 0.5, longBest: 0.9 }), 'high');
  assert.equal(capabilityFrom({ core: 0.3, ref: 0, longBest: 1 }, DEFAULT_CAP), 'high');
  assert.equal(capabilityFrom({ core: 0.7, ref: 1, longBest: 1 }, { highCore: 0.95, highLong: 0.8, mediumCore: 0.7 }), 'medium');
});

test('defaults.json carries the modelCap thresholds', () => {
  const th = thresholds(path.resolve(import.meta.dirname, '..'));
  assert.deepEqual(th, { highCore: 0.85, highLong: 0.8, mediumCore: 0.6, highHard: 0.6 });
});

test('aliases: guided=low, loose=high; capability beats legacy tier', () => {
  assert.equal(normTier('guided'), 'low'); assert.equal(normTier('loose'), 'high'); assert.equal(normTier('medium'), 'medium'); assert.equal(normTier('x'), null);
  const cat = { a: { file: 'A.gguf', tier: 'loose' }, b: { file: 'B.gguf', tier: 'loose', capability: 'medium' }, c: { file: 'C.gguf' } };
  assert.equal(activeTier({ model: 'A.gguf' }, cat).tier, 'high');
  assert.equal(activeTier({ model: 'B.gguf' }, cat).tier, 'medium');
  assert.equal(activeTier({ model: 'C.gguf' }, cat).tier, 'low');
  assert.equal(activeTier({ tier: 'guided', model: 'A.gguf' }, cat).tier, 'low');
});

test('tierFile: tier folder when present, else base file', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'mcap-'));
  const base = path.join(h, 'skill', 'local-coder');
  fs.mkdirSync(path.join(base, 'tiers', 'medium'), { recursive: true });
  fs.writeFileSync(path.join(base, 'LEAD.md'), 'b'); fs.writeFileSync(path.join(base, 'tiers', 'medium', 'LEAD.md'), 'm');
  assert.equal(tierFile(h, 'medium', 'LEAD.md'), path.join(base, 'tiers', 'medium', 'LEAD.md'));
  assert.equal(tierFile(h, 'low', 'LEAD.md'), path.join(base, 'LEAD.md'));
  assert.equal(tierFile(h, 'guided', 'LEAD.md'), path.join(base, 'LEAD.md'));
});

test('writeCapability writes the local overlay; readCatalog merges it', () => {
  const h = tmp({ m1: { file: 'M1.gguf' } });
  writeCapability(h, 'm1', 'medium', { date: '2026-01-01T00:00:00Z', core: 0.7 });
  const cat = readCatalog(h);
  assert.equal(cat.m1.capability, 'medium'); assert.equal(cat.m1.file, 'M1.gguf'); assert.equal(cat.m1.measured.core, 0.7);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h, 'config', 'models.json'), 'utf8')).m1.capability, undefined);
  assert.match(activeTier({ model: 'M1.gguf' }, cat).from, /measured 2026-01-01/);
  writeCapability(h, 'm1', 'high', { date: 'd' }); // re-measuring an unshipped model is allowed
  assert.equal(readCatalog(h).m1.capability, 'high');
});

test('writeCapability refuses a shipped value without force, and unknown ids', () => {
  const h = tmp({ m1: { file: 'M1.gguf', capability: 'low' }, m2: { file: 'M2.gguf', tier: 'loose' } });
  assert.throws(() => writeCapability(h, 'm1', 'high', {}), e => e.refused === true);
  assert.throws(() => writeCapability(h, 'm2', 'high', {}), /refusing/);
  assert.equal(fs.existsSync(path.join(h, 'state', 'models.local.json')), false);
  writeCapability(h, 'm1', 'high', {}, true);
  assert.equal(readCatalog(h).m1.capability, 'high');
  assert.throws(() => writeCapability(h, 'nope', 'high', {}, true), /not in config/);
  assert.throws(() => writeCapability(h, 'm1', 'bogus', {}, true), /bad capability/);
});

test('applyHard: only HIGH runs the hard suite; below highHard demotes to medium', async () => {
  let ran = 0; const th = DEFAULT_CAP;
  const run = v => async () => { ran++; return v; };
  assert.deepEqual(await applyHard('medium', th, run(1)), { capability: 'medium', hard: null, demoted: false });
  assert.deepEqual(await applyHard('low', th, run(1)), { capability: 'low', hard: null, demoted: false });
  assert.equal(ran, 0);
  assert.deepEqual(await applyHard('high', th, run(0.6)), { capability: 'high', hard: 0.6, demoted: false });
  assert.deepEqual(await applyHard('high', th, run(0.59)), { capability: 'medium', hard: 0.59, demoted: true });
  assert.deepEqual(await applyHard('high', { highHard: 0.8 }, run(0.7)), { capability: 'medium', hard: 0.7, demoted: true });
  assert.deepEqual(await applyHard('high', th, run(null)), { capability: 'high', hard: null, demoted: false }); // failed run: no demotion
  assert.equal(ran, 4);
});

// measureDetailed with a mocked fetch + mocked eval runner: writes fake cards, no server, no model.
function mockMeasure(rates, hardScore, entry = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcap-m-'));
  fs.mkdirSync(path.join(home, 'config'), { recursive: true }); fs.mkdirSync(path.join(home, 'eval', 'cards'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'models.json'), JSON.stringify({ m1: { file: 'M1.gguf', ...entry } }));
  const card = (l, rate, extra) => fs.writeFileSync(path.join(home, 'eval', 'cards', l + '.json'), JSON.stringify({ total: { n: 10, pass: Math.round(rate * 10) }, jobs: extra || {} }));
  card('haiku-v2', 1); card('haiku-long', 1);
  const calls = [];
  const run = async (h, node, args) => {
    const label = args[args.indexOf('--label') + 1], suite = args[args.indexOf('--suite') + 1], think = args[args.indexOf('--think') + 1];
    calls.push(suite + ':' + think);
    if (suite === 'hard') card(label, 0.5, { hard: { n: 6, pass: 3, rate: 0.5, meanScore: hardScore } }); else card(label, rates[suite + (suite === 'long' ? '-' + think : '')]);
    return true;
  };
  return { home, calls, run };
}
const withServer = async fn => { const f = globalThis.fetch; globalThis.fetch = async () => ({ ok: true }); try { return await fn(); } finally { globalThis.fetch = f; } };
const flags = { model: 'm1', force: true };

test('measureDetailed: HIGH model runs hard at the better long thinking level; a low hard score demotes it', async () => {
  const m = mockMeasure({ core: 1, 'long-off': 0.8, 'long-high': 0.9 }, 0.4);
  const r = await withServer(() => measureDetailed({ home: m.home, cfg: {}, flags, log: () => {}, run: m.run }));
  assert.deepEqual(m.calls, ['core:low', 'long:off', 'long:high', 'hard:high']);
  assert.equal(r.code, 0); assert.equal(r.capability, 'medium'); assert.equal(r.measured.hard, 0.4); assert.equal(r.measured.demoted, true);
  assert.equal(readCatalog(m.home).m1.capability, 'medium'); assert.equal(readCatalog(m.home).m1.measured.demoted, true);
});

test('measureDetailed: a good hard score keeps HIGH; hard at off when long off is not worse', async () => {
  const m = mockMeasure({ core: 1, 'long-off': 0.9, 'long-high': 0.9 }, 0.8);
  const r = await withServer(() => measureDetailed({ home: m.home, cfg: {}, flags, log: () => {}, run: m.run }));
  assert.equal(m.calls.at(-1), 'hard:off'); assert.equal(r.capability, 'high'); assert.equal(r.measured.demoted, false); assert.equal(r.measured.hard, 0.8);
});

test('measureDetailed: a model that is not HIGH skips the hard suite (hard: null)', async () => {
  const m = mockMeasure({ core: 0.7, 'long-off': 0.2, 'long-high': 0.3 }, 1);
  const r = await withServer(() => measureDetailed({ home: m.home, cfg: {}, flags, log: () => {}, run: m.run }));
  assert.deepEqual(m.calls, ['core:low', 'long:off', 'long:high']);
  assert.equal(r.capability, 'medium'); assert.equal(r.measured.hard, null); assert.equal(r.measured.demoted, false);
  assert.equal(readCatalog(m.home).m1.measured.hard, null);
});
test("measureDetailed: thinkPolicy 'off' never runs a thinking level (core off, no long-high, hard off)", async () => {
  const m = mockMeasure({ core: 1, 'long-off': 0.9 }, 0.8, { thinkPolicy: 'off' });
  const r = await withServer(() => measureDetailed({ home: m.home, cfg: {}, flags, log: () => {}, run: m.run }));
  assert.deepEqual(m.calls, ['core:off', 'long:off', 'hard:off']);
  assert.equal(r.capability, 'high'); assert.equal(r.measured.longHigh, null); assert.equal(r.measured.thinkPolicy, 'off'); assert.equal(r.measured.hardThink, 'off');
});

test("v5Opts: catalogue thinkPolicy 'off' forces loopV5.writerThink false; other models keep the default", async () => {
  const { v5Opts } = await import('../bin/loopv5.mjs');
  assert.equal(v5Opts({ thinkPolicy: 'off', loopV5: { writerThink: true } }).writerThink, false);
  assert.equal(v5Opts({}).writerThink, true);
});
