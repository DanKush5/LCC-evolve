import test from 'node:test';
import assert from 'node:assert/strict';
import { chainMeasure, calibrationOk } from '../bin/calchain.mjs';

const mk = (o = {}) => {
  const calls = [];
  return { calls, args: { calibration: { state: 'done', error: null }, serverUp: async () => (calls.push('up'), true), ensureServer: async () => (calls.push('ensure'), true),
    measureFn: async () => (calls.push('measure'), { code: 0, capability: 'high', measured: { hard: 0.7 } }), ...o } };
};

test('calibrationOk: only a finished calibration without error', () => {
  assert.equal(calibrationOk({ state: 'done', error: null }), true);
  for (const c of [null, undefined, { state: 'error' }, { state: 'aborted' }, { state: 'done', error: 'x' }, { state: 'running' }]) assert.equal(calibrationOk(c), false);
});

test('successful calibration chains the measure and reports the capability', async () => {
  const { calls, args } = mk(); const seen = [];
  const r = await chainMeasure({ ...args, onStatus: s => seen.push(s.state) });
  assert.deepEqual(calls, ['up', 'measure']); assert.equal(r.state, 'done'); assert.equal(r.capability, 'high'); assert.equal(r.measured.hard, 0.7);
  assert.ok(seen.includes('running') && seen.at(-1) === 'done');
});

test('failed or cancelled calibration never measures', async () => {
  for (const cal of [{ state: 'error', error: 'boom' }, { state: 'aborted', error: null }, null]) {
    const { calls, args } = mk({ calibration: cal });
    const r = await chainMeasure(args); assert.equal(r.state, 'skipped'); assert.deepEqual(calls, []);
  }
});

test('server down: it is started first; if it will not start, measure is not run', async () => {
  let a = mk({ serverUp: async () => false }); let r = await chainMeasure(a.args);
  assert.deepEqual(a.calls, ['ensure', 'measure']); assert.equal(r.state, 'done');
  a = mk({ serverUp: async () => false, ensureServer: async () => false }); r = await chainMeasure(a.args);
  assert.equal(r.state, 'error'); assert.deepEqual(a.calls, []);
});

test('measure failure or throw is an error state, not a thrown exception', async () => {
  let r = await chainMeasure(mk({ measureFn: async () => ({ code: 1, error: 'battery run failed' }) }).args);
  assert.equal(r.state, 'error'); assert.match(r.error, /battery/);
  r = await chainMeasure(mk({ measureFn: async () => { throw new Error('kaput'); } }).args);
  assert.equal(r.state, 'error'); assert.equal(r.error, 'kaput');
});

test('abort during the measure reports aborted', async () => {
  const ac = new AbortController();
  const r = await chainMeasure(mk({ signal: ac.signal, measureFn: async () => { ac.abort(); return { code: 1, error: 'x' }; } }).args);
  assert.equal(r.state, 'aborted');
});
