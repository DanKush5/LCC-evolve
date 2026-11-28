// Multi-agent coordination: claims, workboard, machine-wide worker cap, apply refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as coord from '../bin/coord.mjs';
import { allowToClaims } from '../bin/lc.mjs';

const OPTS = { cap: 3, claimTtlMin: 120, maxAgeMs: 3600e3 };
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcc-')));

test('overlap rules: file, region, folder', () => {
  const c = coord.normClaim;
  assert.ok(coord.overlaps(c('App.tsx'), c('App.tsx#advanceTurn')));
  assert.ok(coord.overlaps(c('App.tsx#draw'), c('app.tsx#DRAW')));
  assert.ok(!coord.overlaps(c('App.tsx#draw'), c('App.tsx#advanceTurn')));
  assert.ok(coord.overlaps(c('src/'), c('src/a/b.ts')));
  assert.ok(coord.overlaps(c('src/a/'), c('src/')));
  assert.ok(!coord.overlaps(c('src/a/'), c('src/b.ts')));
  assert.ok(!coord.overlaps(c('a.ts'), c('a.tsx')));
  assert.throws(() => c('../x'));
  assert.throws(() => c('C:/x'));
});

test('claims refuse overlaps with another agent and render the workboard', async () => {
  const root = tmp(), home = tmp();
  const r1 = await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-a', ['App.tsx#draw', 'src/ui/'], 'render pass'));
  assert.ok(r1.ok);
  const r2 = await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-b', ['App.tsx#advanceTurn', 'src/ui/panel.tsx']));
  assert.equal(r2.ok, false);
  assert.match(r2.conflicts[0], /src\/ui\/panel\.tsx is held by lead-a/);
  // all-or-nothing: the free region was not claimed either
  const board = JSON.parse(fs.readFileSync(coord.boardPaths(root).json, 'utf8'));
  assert.ok(!board.claims.some(c => c.agent === 'lead-b'));
  const r3 = await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-b', ['App.tsx#advanceTurn']));
  assert.ok(r3.ok);
  const md = fs.readFileSync(coord.boardPaths(root).md, 'utf8');
  assert.match(md, /\| lead-a \| `App\.tsx#draw` \| render pass/);
  assert.match(md, /\| lead-b \| `App\.tsx#advanceTurn`/);
  assert.match(md, /Local workers running: 0\/3/);
  const n = await coord.updateBoard(root, home, OPTS, b => coord.releaseIn(b, 'lead-a', null));
  assert.equal(n, 2);
});

test('task files: auto-claim free files, refuse files held by others', async () => {
  const root = tmp(), home = tmp();
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-a', ['src/shop/']));
  const bad = await coord.updateBoard(root, home, OPTS, b => coord.checkAndClaimFiles(b, 'lead-b', ['src/shop/cart.js']));
  assert.equal(bad.ok, false);
  const good = await coord.updateBoard(root, home, OPTS, b => coord.checkAndClaimFiles(b, 'lead-b', ['src/data/prices.js']));
  assert.ok(good.ok);
  const mine = await coord.updateBoard(root, home, OPTS, b => coord.checkAndClaimFiles(b, 'lead-a', ['src/shop/cart.js']));
  assert.ok(mine.ok);
});

test('expired claims are dropped', async () => {
  const root = tmp(), home = tmp();
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'ghost', ['a.ts']));
  const p = coord.boardPaths(root).json;
  const b = JSON.parse(fs.readFileSync(p, 'utf8'));
  b.claims[0].lastSeen = new Date(Date.now() - 3 * 3600e3).toISOString();
  fs.writeFileSync(p, JSON.stringify(b));
  const r = await coord.updateBoard(root, home, OPTS, bb => coord.claimIn(bb, 'lead', ['a.ts']));
  assert.ok(r.ok);
});

const Q = { cap: 3, share: 2, maxAgeMs: 3600e3 };

test('machine-wide cap: the 4th task queues with a position and starts when a slot frees', async () => {
  const home = tmp();
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await coord.acquireSlot(home, Q, { agent: 'x', task: 't' + i, root: '/r' }));
  assert.equal(coord.activeSlots(home, Q.maxAgeMs).length, 3);
  let info = null, got = null;
  const p = coord.acquireSlot(home, Q, { agent: 'x', task: 't3', root: '/r' }, w => { info = w; }).then(id => { got = id; });
  await new Promise(r => setTimeout(r, 400));
  assert.ok(info && !got, 'should be queued');
  assert.equal(info.position, 1);
  assert.equal(info.running, 3);
  assert.match(coord.loadSummary(home, Q).text, /running 3\/3 \(x 3\) \| queued 1 \(x 1\)/);
  await coord.releaseSlot(home, ids[0]);
  await p;
  assert.ok(got);
  assert.equal(coord.activeSlots(home, Q.maxAgeMs).length, 3);
  assert.equal(coord.queueState(home, Q.maxAgeMs).durations.length, 1);
});

test('acquireSlot: an abandoned queued ticket (no heartbeat) is pruned, a polled one is kept', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcghost-'));
  try {
    const old = new Date(Date.now() - 120000).toISOString(), fresh = new Date().toISOString();
    const entries = [
      { id: 'ghost', pid: process.pid, state: 'queued', seq: 1, enq: old, seen: old, agent: 'b', task: 'g' },
      { id: 'legacy', pid: process.pid, state: 'queued', seq: 2, enq: new Date(Date.now() - 11 * 60000).toISOString(), agent: 'b', task: 'l' },
      { id: 'live', pid: process.pid, state: 'queued', seq: 3, enq: old, seen: fresh, agent: 'c', task: 'v' },
    ];
    fs.mkdirSync(path.join(home, 'state'), { recursive: true });
    fs.writeFileSync(path.join(home, 'state', 'queue.json'), JSON.stringify({ entries, durations: [], seq: 3 }));
    const id = await coord.acquireSlot(home, { cap: 2, share: 2, maxAgeMs: 3600000 }, { agent: 'a', task: 't' });
    const q = JSON.parse(fs.readFileSync(path.join(home, 'state', 'queue.json'), 'utf8'));
    const ids = q.entries.map(e => e.id);
    assert.ok(!ids.includes('ghost') && !ids.includes('legacy'), 'ghost tickets pruned');
    assert.ok(ids.includes('live') && ids.includes(id), 'live ticket kept, own ticket present');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('grantable: first come first served', () => {
  const e = (id, agent, state, seq) => ({ id, agent, state, seq });
  const entries = [e('r1', 'a', 'running', 1), e('q1', 'a', 'queued', 2), e('q2', 'b', 'queued', 3), e('q3', 'b', 'queued', 4)];
  assert.deepEqual(coord.grantable(entries, 3, 9), ['q1', 'q2']);
  assert.deepEqual(coord.grantable(entries, 1, 9), []);
});

test('grantable: fair share while others wait, full use when alone', () => {
  const e = (id, agent, state, seq) => ({ id, agent, state, seq });
  // a already runs 2 (= share) and b is waiting with ONE free slot: a's next ticket is skipped, b's ticket starts
  const busy = [e('r1', 'a', 'running', 1), e('r2', 'a', 'running', 2), e('qa', 'a', 'queued', 3), e('qb', 'b', 'queued', 4)];
  assert.deepEqual(coord.grantable(busy, 3, 2), ['qb']);
  // work-conserving (2026-11-24): two free slots, b needs one -> a uses the spare slot instead of leaving it idle
  assert.deepEqual(coord.grantable(busy, 4, 2).sort(), ['qa', 'qb']);
  // deep queue for a, one ticket for b: with 5 free slots a takes 4 and b still gets its slot
  const deep = [e('r1', 'a', 'running', 1), e('r2', 'a', 'running', 2), ...[3, 4, 5, 6, 7].map(i => e('qa' + i, 'a', 'queued', i)), e('qb', 'b', 'queued', 8)];
  assert.deepEqual(coord.grantable(deep, 7, 2).sort(), ['qa3', 'qa4', 'qa5', 'qa6', 'qb']);
  // alone on the machine: a may take every slot
  const alone = [e('r1', 'a', 'running', 1), e('r2', 'a', 'running', 2), e('qa', 'a', 'queued', 3), e('qa2', 'a', 'queued', 4)];
  assert.deepEqual(coord.grantable(alone, 4, 2), ['qa', 'qa2']);
});

test('wait estimate grows with queue position', () => {
  const q = { durations: [60, 60], entries: Array.from({ length: 7 }, (_, i) => ({ id: 'q' + i, agent: 'a', state: 'queued', seq: i })) };
  assert.deepEqual(coord.estimateWait(q, 'q0', 3), { position: 1, waitSec: 60 });
  assert.deepEqual(coord.estimateWait(q, 'q6', 3), { position: 7, waitSec: 180 });
});

test('tickets of dead processes are pruned', async () => {
  const home = tmp();
  const f = coord.slotPaths(home).file;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ entries: [{ id: 'dead', pid: 999999, state: 'running', started: new Date().toISOString(), enq: new Date().toISOString() }], durations: [] }));
  assert.equal(coord.activeSlots(home, 3600e3).length, 0);
});

test('concurrent claimers never both win the same file', async () => {
  const root = tmp(), home = tmp();
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'agent' + i, ['shared.ts']))));
  assert.equal(results.filter(r => r.ok).length, 1);
});

test('allow globs map to folder claims', () => {
  assert.deepEqual(allowToClaims(['src/a.ts', 'test/**', 'src/ui/*.tsx']), ['src/a.ts', 'test/', 'src/ui/']);
  assert.throws(() => allowToClaims(['**/*.ts']));
});

import { applyClaims } from '../bin/lc.mjs';

test('apply claims are region-aware: two agents apply to different regions of one file', async () => {
  const root = tmp(), home = tmp();
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-a', ['App.tsx#draw']));
  // lead-b's task allowed only App.tsx#advanceTurn -> claim keeps the region -> free
  assert.deepEqual(applyClaims(['App.tsx'], ['App.tsx#advanceTurn', 'src/x.ts']), ['App.tsx#advanceTurn']);
  const ok = await coord.updateBoard(root, home, OPTS, b => coord.checkAndClaimFiles(b, 'lead-b', applyClaims(['App.tsx'], ['App.tsx#advanceTurn']), 'apply'));
  assert.ok(ok.ok);
  // same region as lead-a -> refused; whole-file allow -> refused
  const same = await coord.updateBoard(root, home, OPTS, b => coord.checkAndClaimFiles(b, 'lead-c', applyClaims(['App.tsx'], ['App.tsx#draw']), 'apply'));
  assert.equal(same.ok, false);
  const whole = await coord.updateBoard(root, home, OPTS, b => coord.checkAndClaimFiles(b, 'lead-c', applyClaims(['App.tsx'], ['App.tsx']), 'apply'));
  assert.equal(whole.ok, false);
  assert.deepEqual(applyClaims(['a.ts'], ['src/**']), ['a.ts']);
});

test('BLIND gate: outputDelta shows changed lines of an already-failing check, ignoring timings/temp dirs', async () => {
  const { outputDelta } = await import('../bin/lc.mjs');
  const before = 'sim a 12ms\nbalance: grain 5.0\nFAIL x';
  const after = 'sim a 340ms\nbalance: grain 9.5\nFAIL x';
  assert.deepEqual(outputDelta(before, after), ['balance: grain 9.5']);
  assert.deepEqual(outputDelta(before, before), []);
});

test('lc wait: several waves, --settle, --any, timeout exit in one short line', async () => {
  const { spawnSync } = await import('node:child_process');
  const d = tmp();
  spawnSync('git', ['init', '-q'], { cwd: d });
  for (const w of ['w1', 'w2']) { fs.mkdirSync(path.join(d, w)); fs.writeFileSync(path.join(d, w, 'x.md'), 'x'); }
  fs.writeFileSync(path.join(d, 'w1', 'x.result.json'), JSON.stringify({ role: 'coder', status: 'OK' }));
  fs.writeFileSync(path.join(d, 'w1', '.lc-run.json'), JSON.stringify({ pid: 999999, started: '2026-01-01T00:00:00Z', tasks: [], done: true, code: 0, summary: 'x' }));
  fs.writeFileSync(path.join(d, 'w2', '.lc-run.json'), JSON.stringify({ pid: process.pid, started: '2026-01-01T00:00:00Z', tasks: ['x.md'], done: false }));
  const run = a => spawnSync(process.execPath, [path.resolve('bin/lc.mjs'), 'wait', ...a], { cwd: d, encoding: 'utf8' });
  const one = run(['w1', '--settle']);
  assert.equal(one.status, 0); assert.match(one.stdout, /^WAIT DONE: w1:/); assert.equal(one.stdout.trim().split('\n').length, 1);
  const any = run(['w1', 'w2', '--any']);
  assert.equal(any.status, 0);
  const all = run(['w1', 'w2', '--max', '2']);
  assert.equal(all.status, 4); assert.match(all.stdout, /^WAIT TIMEOUT after \d+s: w1:.*w2: 0\/1 done, running/);
});

test('queue write survives transient EPERM on rename (Windows reader holds the file) and leaves no tmp files', async () => {
  const home = tmp();
  const real = fs.renameSync;
  let fails = 0;
  fs.renameSync = (a, b) => { if (String(b).endsWith('queue.json') && fails < 3) { fails++; const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; } return real(a, b); };
  try {
    const id = await coord.acquireSlot(home, { cap: 3, claimTtlMin: 120, maxAgeMs: 3600e3 }, { agent: 'x', task: 't', root: '/r' });
    assert.ok(id);
    assert.ok(fails >= 3);
    await coord.releaseSlot(home, id);
  } finally { fs.renameSync = real; }
  const left = fs.readdirSync(path.dirname(coord.slotPaths(home).file)).filter(f => f.includes('.tmp'));
  assert.deepEqual(left, []);
  fs.rmSync(home, { recursive: true, force: true });
});

// ---- share line (item 227.1) ----
const ent = (agent, state, id, extra = {}) => ({ id, agent, state, seq: +id.replace(/\D/g, '') || 1, enq: new Date().toISOString(), ...extra });
test('capacityView / lc load: per-agent in flight, LOW flag under 2, idle slots', () => {
  const e = [ent('lead-a', 'running', 'r1'), ent('lead-a', 'queued', 'q2'), ent('lead-b', 'running', 'r3'), ent('qa', 'queued', 'q4', { prio: 'fill' })];
  const v = coord.capacityView(e, 8);
  assert.equal(v.idle, 6);
  assert.deepEqual(v.agents.map(a => [a.agent, a.inFlight, a.low]), [['lead-a', 2, false], ['lead-b', 1, true], ['qa', 0, true]]);
  assert.ok(v.text.startsWith("idle slots 6/8; in flight: lead-a 2, lead-b 1 LOW(<2), qa 0+1 fill LOW"), v.text);
  assert.equal(coord.capacityView([], 8).text, 'idle slots 8/8; in flight: none');
});

// ---- fill class (item 227.2) ----
test('fill tickets: held while a normal ticket waits, granted when none does, mixed order', () => {
  const fill = (id, agent = 'qa') => ent(agent, 'queued', id, { prio: 'fill' });
  // normal waiting -> fill held (even if it arrived first)
  assert.deepEqual(coord.grantable([fill('q1'), ent('a', 'queued', 'q2')], 1, 4), ['q2']);
  // a normal ticket held back by the fair share (a at its share of 2, b waiting) does not release the fill ticket
  const run = [ent('a', 'running', 'r1'), ent('a', 'running', 'r2'), ent('b', 'running', 'r3')];
  assert.deepEqual(coord.grantable([...run, ent('a', 'queued', 'q4'), ent('b', 'queued', 'q6'), fill('q5')], 4, 2), ['q6']);
  // queue holds only fill -> granted
  assert.deepEqual(coord.grantable([fill('q1'), fill('q2')], 4, 4), ['q1', 'q2']);
  // mixed: normal first, then fill takes only what is left
  assert.deepEqual(coord.grantable([fill('q1'), ent('a', 'queued', 'q2'), fill('q3')], 2, 4), ['q2', 'q1']);
  assert.deepEqual(coord.grantable([fill('q1'), ent('a', 'queued', 'q2')], 1, 4), ['q2']);
});

test('fill never counts against another agent share and is not counted as an agent', () => {
  // two fill tasks of qa running; agents a and b each wait: a normal agent still gets ceil(4/2)=2 slots
  const run = [ent('qa', 'running', 'r1', { prio: 'fill' }), ent('qa', 'running', 'r2', { prio: 'fill' })];
  const q = [ent('a', 'queued', 'q3'), ent('a', 'queued', 'q4'), ent('b', 'queued', 'q5')];
  assert.deepEqual(coord.grantable([...run, ...q], 4, 4).sort(), ['q3', 'q4']);
  // running fill tasks are never preempted: they stay running (grantable only returns queued ids)
  assert.ok(!coord.grantable([...run, ...q], 4, 4).includes('r1'));
});

test('resolveAgent: flag, then LC_AGENT, else main with a hint', () => {
  assert.deepEqual(coord.resolveAgent('lead-x', {}), { agent: 'lead-x', hint: '' });
  assert.deepEqual(coord.resolveAgent(undefined, { LC_AGENT: 'lead-y' }), { agent: 'lead-y', hint: '' });
  const r = coord.resolveAgent(undefined, {});
  assert.equal(r.agent, 'main');
  assert.match(r.hint, /--agent/);
});
