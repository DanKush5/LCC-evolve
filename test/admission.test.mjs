// KV admission control: queued tasks start only while the shared KV pool has room; continuing work is gated too.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as coord from '../bin/coord.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lca-')));
const run = (id, ctx, agent = 'a') => ({ id, state: 'running', agent, ctx, started: new Date(Date.now() - id.length * 1000).toISOString() });
const que = (id, seq, agent = 'a') => ({ id, state: 'queued', agent, seq });
const ADM = { budget: 200000, hard: 240000, reserve: 20000 };

test('grantable without admission is unchanged', () => {
  const e = [run('r1', 90000), que('q1', 1), que('q2', 2)];
  assert.deepEqual(coord.grantable(e, 8, 8), ['q1', 'q2']);
});

test('grantable with admission: big running tasks hold back new ones, small ones count at the reserve', () => {
  // 3 running at 60k = 180k; a new task needs 20k more: 200k <= 200k ok for one, not for two
  const e = [run('r1', 60000), run('r2', 60000), run('r3', 60000), que('q1', 1), que('q2', 2)];
  assert.deepEqual(coord.grantable(e, 8, 8, ADM), ['q1']);
  const e2 = [run('r1', 91000), run('r2', 91000), que('q1', 1)];
  assert.deepEqual(coord.grantable(e2, 8, 8, ADM), [], '182k running + 20k reserve > 200k');
  // small tasks (measured 5k) are counted at the 20k reserve: 8 of them = 160k, a 9th would not fit anyway (cap)
  const small = Array.from({ length: 6 }, (_, i) => run('s' + i, 5000));
  assert.deepEqual(coord.grantable([...small, que('q1', 1)], 8, 8, ADM), ['q1']);
  const many = Array.from({ length: 10 }, (_, i) => run('m' + i, 5000));
  assert.deepEqual(coord.grantable([...many, que('q1', 1)], 12, 12, ADM), [], '10 x 20k reserve + 20k > 200k');
});

test('one task may always run, and FIFO is kept (a smaller later task does not overtake)', () => {
  assert.deepEqual(coord.grantable([que('q1', 1)], 8, 8, { budget: 1000, reserve: 20000 }), ['q1']);
  const e = [run('r1', 190000), que('q1', 1), que('q2', 2)];
  assert.deepEqual(coord.grantable(e, 8, 8, ADM), []);
});

test('acquireSlot waits for KV room measured by setSlotCtx, then starts', async () => {
  const home = tmp();
  const opts = { cap: 8, share: 8, maxAgeMs: 3600e3, admit: ADM };
  const a = await coord.acquireSlot(home, opts, { agent: 'a', task: 'big', root: '/r' });
  await coord.setSlotCtx(home, a, 195000);
  let got = null, info = null;
  const p = coord.acquireSlot(home, opts, { agent: 'b', task: 'new', root: '/r' }, w => { info = w; }).then(id => { got = id; });
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(got, null);
  assert.equal(info.kv.budget, 200000);
  assert.ok(info.kv.used >= 195000);
  assert.match(coord.loadSummary(home, opts).text, /KV est 195k\/200k/);
  await coord.setSlotCtx(home, a, 30000); // the big task shrank (compaction) or finished
  await p;
  assert.ok(got);
  await coord.releaseSlot(home, a); await coord.releaseSlot(home, got);
});

test('poolGate: the longest-running task is never held; others wait for room or the cap', async () => {
  const home = tmp();
  const opts = { cap: 8, share: 8, maxAgeMs: 3600e3, admit: ADM };
  const a = await coord.acquireSlot(home, opts, { agent: 'a', task: 'old', root: '/r' });
  await new Promise(r => setTimeout(r, 1100));
  const b = await coord.acquireSlot(home, opts, { agent: 'b', task: 'young', root: '/r' });
  await coord.setSlotCtx(home, a, 200000);
  await coord.setSlotCtx(home, b, 20000);
  // the old one asks for 230k: alone it is under the hard limit anyway; with b counted it would exceed, but it is the oldest -> goes
  assert.ok((await coord.poolGate(home, a, 235000, ADM, { pollMs: 50 })) < 500);
  // the young one asks for 80k: 200k + 80k > 240k -> waits until a shrinks
  let waited = null;
  const g = coord.poolGate(home, b, 80000, ADM, { pollMs: 50 }).then(ms => { waited = ms; });
  await new Promise(r => setTimeout(r, 400));
  assert.equal(waited, null);
  await coord.setSlotCtx(home, a, 100000);
  await g;
  assert.ok(waited >= 300);
  // never waits longer than maxWaitMs
  await coord.setSlotCtx(home, a, 235000);
  const ms = await coord.poolGate(home, b, 80000, ADM, { pollMs: 20, maxWaitMs: 200 });
  assert.ok(ms >= 200 && ms < 1500);
  await coord.releaseSlot(home, a); await coord.releaseSlot(home, b);
});
