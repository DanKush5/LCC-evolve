// Adaptive VM pool (bin/vmpool.mjs + coord hooks) and the Phase 2 broker admission (pure functions + a fake ops runner).
const tmpRoot = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'lcp-broker-'));
process.env.LC_VMBROKER_ROOT = tmpRoot; // before broker-client is imported: the "mock broker endpoint" below lives there
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.on('exit', () => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });
import http from 'node:http';
import * as pool from '../bin/vmpool.mjs';
import * as coord from '../bin/coord.mjs';
// broker-client reads LC_VMBROKER_ROOT at import time; static imports are hoisted above the env assignment, so import it dynamically
const vmb = await import('../vm/broker-client.mjs');
assert.equal(vmb.BROKER_ROOT, tmpRoot, 'tests must never talk to the real VM broker');
import { createBroker, admitMeasured, headroom, rebalancePlan, measuredShare, dynamicShare } from '../vm/broker/broker.mjs';
import { admit } from '../vm/vm.mjs';

const MADE = [];
process.on('exit', () => { for (const d of MADE) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} });
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcp-'))); MADE.push(d); return d; };
const NOW = Date.parse('2026-11-28T12:00:00Z');
const MIN = 60000;
const PC = pool.poolCfg({});
const ready = (extra = {}) => ({ key: 'k1', ready: true, running: true, openedAt: NOW - 30 * MIN, ...extra });
const okAdm = { ok: true, reasons: [] };
const plan = o => pool.planPool({ now: NOW, cfg: PC, brVms: [], vms: {}, busy: new Set(), waiting: [], llmFree: 4, admission: okAdm, maxVms: 6, wantKey: 'k1', opening: null, ...o });
const wait = (sec, key = 'k1') => ({ key, waitedSec: sec });
const acts = p => p.actions.map(a => `${a.act} ${a.name}`);

// ---------- Phase 1: policy ----------
test('open rule: only after openAfterSec, only when every matching pool VM is busy, only with a free LLM slot', () => {
  const brVms = [{ name: 'lc-pool-1', state: 'Running' }], vms = { 'lc-pool-1': ready() };
  assert.deepEqual(acts(plan({ brVms, vms, busy: new Set(['lc-pool-1']), waiting: [wait(30)] })), [], 'waited too little');
  assert.deepEqual(acts(plan({ brVms, vms, busy: new Set(['lc-pool-1']), waiting: [wait(61)] })), ['create lc-pool-2']);
  assert.deepEqual(acts(plan({ brVms, vms, busy: new Set(), waiting: [wait(300)] })), [], 'an idle matching VM exists: the scheduler grants it, nothing to open');
  const none = plan({ brVms, vms, busy: new Set(['lc-pool-1']), waiting: [wait(300)], llmFree: 0 });
  assert.deepEqual(acts(none), []); assert.match(none.reason, /no free LLM slot/);
  assert.deepEqual(acts(plan({ waiting: [wait(61)] })), ['create lc-pool-1'], 'empty pool: the first VM is created');
});

test('open rule: a stopped matching VM is started before a new one is created; max is respected; one opening at a time', () => {
  const brVms = [{ name: 'lc-pool-1', state: 'Running' }, { name: 'lc-pool-2', state: 'Off' }];
  const vms = { 'lc-pool-1': ready(), 'lc-pool-2': ready({ running: false, stoppedAt: NOW - MIN }) };
  assert.deepEqual(acts(plan({ brVms, vms, busy: new Set(['lc-pool-1']), waiting: [wait(90)] })), ['start lc-pool-2']);
  const full = plan({ brVms: [brVms[0], { name: 'lc-pool-3', state: 'Running' }], vms: { 'lc-pool-1': ready(), 'lc-pool-3': ready() }, busy: new Set(['lc-pool-1', 'lc-pool-3']), waiting: [wait(90)], cfg: { ...PC, max: 2 } });
  assert.deepEqual(acts(full), []); assert.match(full.reason, /at max 2/);
  const op = plan({ brVms, vms, busy: new Set(['lc-pool-1']), waiting: [wait(90)], opening: { name: 'lc-pool-2' } });
  assert.deepEqual(acts(op), []); assert.equal(op.reason, 'opening pool-2');
});

test('refusal by the broker admission keeps the ticket queued and shows the reason', () => {
  const p = plan({ waiting: [wait(120)], admission: { ok: false, reasons: ['CPU budget: running lc VMs use 60%'] } });
  assert.deepEqual(acts(p), []); assert.match(p.reason, /broker admission: CPU budget/);
  const st = { ...pool.emptyState(), reason: p.reason };
  const t = pool.waitReasons([{ state: 'queued', pool: true, poolKey: 'k1' }], st);
  assert.match(t, /1 waits for VM pool \(broker admission: CPU budget/);
});

test('close rules: idle stop, hysteresis (minUpMin), no stop while a ticket matches, stale-hash and old-stopped destroy', () => {
  const brVms = [{ name: 'lc-pool-1', state: 'Running' }];
  const idle = mins => ({ 'lc-pool-1': ready({ idleSince: NOW - mins * MIN, openedAt: NOW - 60 * MIN }) });
  assert.deepEqual(acts(plan({ brVms, vms: idle(4) })), [], 'idle 4 < 5 min');
  assert.deepEqual(acts(plan({ brVms, vms: idle(6) })), ['stop lc-pool-1']);
  assert.deepEqual(acts(plan({ brVms, vms: { 'lc-pool-1': ready({ idleSince: NOW - 9 * MIN, openedAt: NOW - 3 * MIN }) } })), [], 'opened 3 min ago: hysteresis');
  assert.deepEqual(acts(plan({ brVms, vms: idle(30), waiting: [wait(5)] })), [], 'a matching ticket waits: keep it');
  assert.deepEqual(acts(plan({ brVms, vms: idle(1), wantKey: 'k2' })), ['stop lc-pool-1'], 'stale key, past minUp: closed even when not idle long');
  const off = [{ name: 'lc-pool-1', state: 'Off' }];
  assert.deepEqual(acts(plan({ brVms: off, vms: { 'lc-pool-1': ready({ running: false, stoppedAt: NOW - 100 * MIN }) } })), []);
  assert.deepEqual(acts(plan({ brVms: off, vms: { 'lc-pool-1': ready({ running: false, stoppedAt: NOW - 250 * MIN }) } })), ['destroy lc-pool-1']);
  assert.deepEqual(acts(plan({ brVms: off, vms: { 'lc-pool-1': ready({ running: false, stoppedAt: NOW - MIN }) }, wantKey: 'k2' })), ['destroy lc-pool-1'], 'stale hash while stopped');
  assert.deepEqual(acts(plan({ brVms, vms: { 'lc-pool-1': { running: true } } })), ['destroy lc-pool-1'], 'never prepared (a failed open)');
});

test('agent-leased VMs are never used: only lc-pool-N names count', () => {
  const brVms = [{ name: 'lc-qa1', state: 'Running' }, { name: 'lc-pool-1', state: 'Running' }];
  const vms = { 'lc-qa1': ready({ idleSince: NOW - 99 * MIN }), 'lc-pool-1': ready() };
  assert.deepEqual(acts(plan({ brVms, vms })), [], 'the leased VM is not stopped or destroyed either');
  const st = { ...pool.emptyState(), vms: { 'lc-qa1': ready(), 'lc-pool-1': ready() } };
  assert.deepEqual(pool.readyVms(st).map(v => v.name), ['lc-pool-1']);
  assert.equal(pool.isPoolName('lc-pool-12'), true); assert.equal(pool.isPoolName('lc-poolx'), false); assert.equal(pool.isPoolName('lc-qa1'), false);
});

// ---------- Phase 1: scheduler (coord.grantable) ----------
const q = (id, seq, extra = {}) => ({ id, state: 'queued', agent: 'a', seq, enq: new Date(NOW).toISOString(), ...extra });
const r = (id, extra = {}) => ({ id, state: 'running', agent: 'a', started: new Date(NOW).toISOString(), ...extra });
const POOL = { vms: [{ name: 'lc-pool-1', key: 'k1' }, { name: 'lc-pool-2', key: 'k1' }] };

test('scheduler: one task per pool VM, key must match, a lent VM is not lent twice', () => {
  const e = [q('b1', 1, { kind: 'browser', pool: true, poolKey: 'k1' }), q('b2', 2, { kind: 'browser', pool: true, poolKey: 'k1' }), q('b3', 3, { kind: 'browser', pool: true, poolKey: 'k1' })];
  const g = coord.grantable(e, 8, 8, undefined, POOL);
  assert.deepEqual([...g], ['b1', 'b2'], 'only tickets that got a VM are granted (b3 waits)');
  assert.deepEqual(Object.values(g.assign).sort(), ['lc-pool-1', 'lc-pool-2']);
  assert.equal(new Set(Object.values(g.assign)).size, Object.values(g.assign).length, 'no VM twice');
  // only browsers waiting: more than one may run, but never more than there are idle pool VMs
  assert.equal(g.length, 2);
  // a VM already lent to a running task is not offered
  const g2 = coord.grantable([r('x', { kind: 'browser', vm: 'lc-pool-1' }), ...e], 8, 8, undefined, POOL);
  assert.equal(g2.length, 1); assert.equal(g2.assign[g2[0]], 'lc-pool-2');
  // key mismatch or no pool VMs: nothing is granted
  assert.deepEqual([...coord.grantable([q('b', 1, { kind: 'browser', pool: true, poolKey: 'other' })], 8, 8, undefined, POOL)], []);
  assert.deepEqual([...coord.grantable(e, 8, 8, undefined, { vms: [] })], []);
  assert.deepEqual([...coord.grantable(e, 8, 8)], [], 'no pool hook at all: a pool ticket just waits');
});

test('coder tickets never wait on VMs: an unserved pool ticket does not block them (and a pool ticket yields to waiting coders)', () => {
  const e = [q('b1', 1, { kind: 'browser', pool: true, poolKey: 'k1' }), q('c1', 2), q('c2', 3)];
  assert.deepEqual([...coord.grantable(e, 8, 8, undefined, { vms: [] })], ['c1', 'c2']);
  const g = coord.grantable(e, 8, 8, undefined, POOL); // browser holds at most 1 slot while coders wait; coders still go
  assert.ok(g.includes('c1') && g.includes('c2'));
  const t = pool.waitReasons([q('c1', 2)], pool.emptyState(), {});
  assert.doesNotMatch(t, /VM/);
});

test('acquireSlot: a pool ticket waits (onPoll runs), then starts on the VM lent by opts.pool and the ticket carries it', async () => {
  const home = tmp();
  let ready = false, polls = 0;
  const opts = { cap: 8, share: 8, maxAgeMs: 3600e3, pool: () => ({ vms: ready ? [{ name: 'lc-pool-1', key: 'k1' }] : [] }), onPoll: () => { polls++; ready = true; } };
  const id = await coord.acquireSlot(home, opts, { agent: 'a', task: 't', root: '/r', kind: 'browser', pool: true, poolKey: 'k1' });
  assert.ok(polls >= 1);
  assert.equal(coord.slotEntry(home, id).vm, 'lc-pool-1');
  await coord.releaseSlot(home, id);
});

test('lc load text: wait reasons per queued ticket and the pool line', () => {
  const home = tmp();
  const st = { ...pool.emptyState(), max: 6, opening: { name: 'lc-pool-3', at: Date.now(), pid: process.pid }, vms: { 'lc-pool-1': { ...ready(), busy: true }, 'lc-pool-2': { ...ready(), busy: true } } };
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.writeFileSync(pool.statePath(home), JSON.stringify(st));
  const qq = { entries: [
    { id: 'p1', pid: process.pid, state: 'queued', seq: 1, enq: new Date().toISOString(), seen: new Date().toISOString(), agent: 'qa', task: 'b1', pool: true, poolKey: 'k1', kind: 'browser' },
    { id: 'p2', pid: process.pid, state: 'queued', seq: 2, enq: new Date().toISOString(), seen: new Date().toISOString(), agent: 'qa', task: 'b2', pool: true, poolKey: 'k1', kind: 'browser' },
    { id: 'k1', pid: process.pid, state: 'queued', seq: 3, enq: new Date().toISOString(), seen: new Date().toISOString(), agent: 'x', task: 'c' },
    { id: 'r1', pid: process.pid, state: 'running', seq: 0, enq: new Date().toISOString(), started: new Date().toISOString(), agent: 'x', task: 'run' },
  ], durations: [] };
  fs.writeFileSync(coord.slotPaths(home).file, JSON.stringify(qq));
  const s = coord.loadSummary(home, { cap: 8, share: 4, maxAgeMs: 3600e3, admit: { budget: 100, reserve: 60 } });
  assert.match(s.text, /2 wait for VM pool \(opening pool-3\)/);
  assert.match(s.text, /1 waits for KV/);
  assert.match(s.text, /vm pool 2 up \/ 2 busy \/ max 6/);
});

// ---------- Phase 1: tick() against a scripted fake broker ----------
function fakeBroker({ vms = [], admission = okAdm, createOk = true } = {}) {
  const b = { vms: vms.map(v => ({ ...v })), calls: [], admission };
  b.status = async () => ({ vms: b.vms, admission: b.admission, limits: { maxVms: 6 } });
  b.op = async o => {
    b.calls.push(`${o.op} ${o.name}`);
    if (o.op === 'create') { if (!createOk) return { ok: false, err: 'boom' }; b.vms.push({ name: o.name, state: 'Running' }); }
    if (o.op === 'start') b.vms.find(v => v.name === o.name).state = 'Running';
    if (o.op === 'stop') b.vms.find(v => v.name === o.name).state = 'Off';
    if (o.op === 'destroy') b.vms = b.vms.filter(v => v.name !== o.name);
    return { ok: true, out: 'ok' };
  };
  return b;
}
const mkDeps = (home, broker, entries, extra = {}) => ({ withLock: coord.withLock, cfg: {}, broker, entries: () => entries, llmFree: () => 4, gapMs: 0, prep: async () => ({ ok: true }), ...extra });
const waitingEntry = (sec, extra = {}) => ({ id: 'w', state: 'queued', pool: true, poolKey: 'k1', kind: 'browser', root: '/repo', enq: new Date(Date.now() - sec * 1000).toISOString(), ...extra });

test('tick: opens a VM only after the wait threshold, prepares it, then it is ready for the scheduler', async () => {
  const home = tmp(), br = fakeBroker(); const prepped = [];
  const e = [waitingEntry(10)];
  await pool.tick(home, mkDeps(home, br, e, { prep: async (n, k, t) => { prepped.push([n, k, t.root]); return { ok: true }; } }));
  assert.deepEqual(br.calls, [], 'waited 10 s: nothing opened');
  e[0] = waitingEntry(75);
  const res = await pool.tick(home, mkDeps(home, br, e, { prep: async (n, k, t) => { prepped.push([n, k, t.root]); return { ok: true }; } }));
  assert.deepEqual(br.calls, ['create lc-pool-1']);
  assert.deepEqual(prepped, [['lc-pool-1', 'k1', '/repo']]);
  assert.ok(res.done[0].startsWith('create lc-pool-1'));
  const st = pool.readState(home);
  assert.deepEqual(pool.readyVms(st), [{ name: 'lc-pool-1', key: 'k1' }]);
  assert.equal(st.opening, null);
});

test('tick: broker refusal and a failed prep leave the ticket queued with a reason and no half-made VM', async () => {
  let home = tmp(), br = fakeBroker({ admission: { ok: false, reasons: ['RAM: low'] } });
  await pool.tick(home, mkDeps(home, br, [waitingEntry(90)]));
  assert.deepEqual(br.calls, []); assert.match(pool.readState(home).reason, /broker admission: RAM: low/);
  home = tmp(); br = fakeBroker();
  await pool.tick(home, mkDeps(home, br, [waitingEntry(90)], { prep: async () => ({ ok: false, err: 'no node_modules' }) }));
  assert.deepEqual(br.calls, ['create lc-pool-1', 'destroy lc-pool-1'], 'the unprepared VM is destroyed again');
  const st = pool.readState(home); assert.match(st.reason, /prep failed: no node_modules/); assert.deepEqual(pool.readyVms(st), []);
});

test('tick: idle stop after idleStopMin, never agent-leased VMs, throttled', async () => {
  const home = tmp(), br = fakeBroker({ vms: [{ name: 'lc-pool-1', state: 'Running' }, { name: 'lc-qa1', state: 'Running' }] });
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const old = Date.now() - 40 * MIN;
  fs.writeFileSync(pool.statePath(home), JSON.stringify({ ...pool.emptyState(), wantKey: 'k1', vms: { 'lc-pool-1': { key: 'k1', ready: true, running: true, openedAt: old, idleSince: Date.now() - 6 * MIN } } }));
  const res = await pool.tick(home, mkDeps(home, br, []));
  assert.deepEqual(br.calls, ['stop lc-pool-1']); assert.ok(res.done[0].startsWith('stop'));
  assert.equal(pool.readState(home).vms['lc-pool-1'].running, false);
  const again = await pool.tick(home, { ...mkDeps(home, br, []), gapMs: 60000 });
  assert.equal(again.skipped, true, 'a second tick inside the gap is skipped');
});

test('tick: a broker that cannot be reached only records the reason', async () => {
  const home = tmp(); const br = { status: async () => ({ error: 'broker down' }), op: async () => { throw new Error('must not be called'); } };
  const r1 = await pool.tick(home, mkDeps(home, br, [waitingEntry(120)]));
  assert.equal(r1.error, 'broker down'); assert.match(pool.readState(home).reason, /VM broker: broker down/);
});

test('real broker client against a mock broker endpoint (status over loopback HTTP)', async () => {
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, vms: [{ name: 'lc-pool-1', state: 'Running' }], admission: { ok: true, reasons: [] } })); });
  await new Promise(r2 => srv.listen(0, '127.0.0.1', r2));
  fs.mkdirSync(path.join(tmpRoot, 'client'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'client', 'endpoint.json'), JSON.stringify({ port: srv.address().port, token: 't' }));
  try {
    const home = tmp();
    const res = await pool.tick(home, mkDeps(home, vmb, [waitingEntry(10)]));
    assert.ok(!res.error, JSON.stringify(res));
    // the broker answered over HTTP; a pool VM nobody prepared (no key) is cleaned up by the close rules
    assert.deepEqual(res.done, ['destroy lc-pool-1']);
  } finally { srv.close(); fs.rmSync(path.join(tmpRoot, 'client', 'endpoint.json'), { force: true }); }
});

// ---------- Phase 2: broker admission (pure) ----------
const HOST = (over = {}) => ({ logicalCpus: 12, cpuLoadPct: 20, freeMB: 32000, totalMB: 64000, hyperv: { available: true }, vms: [], ...over });
const BO = { cpuShare: 0.2, memoryMB: 4096, memoryDynamic: true, memoryStartupMB: 2048, maxTotalShare: 0.6, maxVms: 6, ramReserveMB: 6144, maxHostCpuLoad: 85, vmStartEstimate: 0.05, minVmShare: 0.1 };
const vmr = (name, use, count = 3, limit = 80) => ({ name, state: 'Running', count, limit, cpuUsage: use, share: (count * limit) / 100 / 12 });

test('measured admission lets idle VMs exceed the nominal count; nominal refuses the fourth', () => {
  const idle = Array.from({ length: 4 }, (_, i) => vmr('lc-pool-' + (i + 1), 2));
  assert.equal(admit(HOST({ vms: idle }), BO).ok, false, 'nominal: 4 x 20% > 60%');
  assert.equal(admitMeasured(HOST({ vms: idle }), BO).ok, true, 'measured: 4 idle VMs use ~2% each');
  const busy = Array.from({ length: 3 }, (_, i) => vmr('lc-pool-' + (i + 1), 80));
  const a = admitMeasured(HOST({ vms: busy }), BO);
  assert.equal(a.ok, false); assert.match(a.reasons.join(), /CPU budget/);
});

test('measured admission: host load, RAM, floor per VM and Hyper-V availability still refuse', () => {
  assert.match(admitMeasured(HOST({ cpuLoadPct: 90 }), BO).reasons.join(), /host CPU busy/);
  assert.match(admitMeasured(HOST({ freeMB: 8000 }), BO).reasons.join(), /RAM/);
  assert.match(admitMeasured(HOST({ hyperv: { available: false, reason: 'off' } }), BO).reasons.join(), /Hyper-V not usable/);
  const six = Array.from({ length: 6 }, (_, i) => vmr('lc-pool-' + (i + 1), 0));
  assert.match(admitMeasured(HOST({ vms: six }), BO).reasons.join(), /floor/);
  assert.equal(admitMeasured(HOST(), BO).ok, true);
});

test('a VM without a reading counts at its configured limit; cpuAvg5 beats the instantaneous reading', () => {
  assert.ok(Math.abs(measuredShare(HOST({ vms: [{ name: 'a', state: 'Running', count: 3, limit: 80 }] })) - 0.2) < 1e-9);
  assert.ok(Math.abs(measuredShare(HOST({ vms: [{ name: 'a', state: 'Running', count: 3, limit: 80, cpuUsage: 90, cpuAvg5: 10 }] })) - 0.025) < 1e-9);
  assert.equal(measuredShare(HOST({ vms: [{ name: 'a', state: 'Off', count: 3, limit: 80, cpuUsage: 50 }] })), 0);
});

test('headroom: VMs that fit now, nominal and measured', () => {
  const idle = [vmr('lc-pool-1', 2), vmr('lc-pool-2', 2)];
  const h = headroom(HOST({ vms: idle }), { ...BO, admission: 'measured' });
  assert.equal(h.mode, 'measured'); assert.equal(h.runningVms, 2); assert.equal(h.vmsThatFit, 4); // floor: 6 - 2
  const n = headroom(HOST({ vms: idle }), { ...BO, admission: 'nominal' });
  assert.equal(n.vmsThatFit, 1, 'nominal: 0.6 - 0.4 = one more at 0.2');
  assert.equal(headroom(HOST({ cpuLoadPct: 99 }), { ...BO, admission: 'measured' }).vmsThatFit, 0);
});

test('rebalancePlan: the sum of host shares stays within maxTotalShare, floor applies, limits are 1..100', () => {
  for (const n of [1, 2, 3, 4, 5, 6]) {
    const vms = Array.from({ length: n }, (_, i) => ({ name: 'v' + i, count: 3 }));
    const p = rebalancePlan(vms, 12, BO);
    assert.ok(p.reduce((a, x) => a + x.hostShare, 0) <= BO.maxTotalShare + 1e-9, `n=${n}`);
    for (const x of p) assert.ok(x.limit >= 1 && x.limit <= 100);
  }
  assert.equal(rebalancePlan([{ name: 'a', count: 3 }], 12, BO)[0].limit, 100, 'a lone VM is capped by its vCPUs, not the share');
  assert.equal(rebalancePlan([{ name: 'a', count: 3 }, { name: 'b', count: 3 }], 12, BO)[0].limit, 100);
  assert.equal(rebalancePlan(Array.from({ length: 6 }, (_, i) => ({ name: 'v' + i, count: 3 })), 12, BO)[0].limit, 40); // 6 VMs: 0.1 of the host each = 0.1 * 12 / 3 vCPUs = 40%
  assert.equal(dynamicShare(0.6, 2), 0.3); assert.equal(dynamicShare(0.6, 9), 0.1);
});

// ---------- Phase 2: the broker with a fake ops runner ----------
function brokerWith(adm, vms) {
  const calls = [];
  const runOps = async i => {
    calls.push(i.op + (i.name ? ' ' + i.name : '') + (i.include ? ' include=' + i.include : '') + (i.startLimit != null ? ' startLimit=' + i.startLimit : ''));
    if (i.op === 'status') return { ok: true, out: JSON.stringify({ logicalCpus: 12, cpuLoadPct: 10, freeMB: 40000, totalMB: 65000, hyperv: true, vms, baseExists: true, credExists: true, switches: [] }) };
    return { ok: true, out: 'ok' };
  };
  const b = createBroker({ root: tmp(), cfg: adm ? { admission: adm } : {}, runOps, logicalCpus: 12 });
  return { b, calls };
}
const idleVms = n => Array.from({ length: n }, (_, i) => ({ name: 'lc-pool-' + (i + 1), state: 'Running', cpuUsage: 1, memoryMB: 2048, count: 3, limit: 80, violations: [] }));

test('broker: default admission is nominal (unchanged behaviour); status carries headroom in both modes', async () => {
  const { b } = brokerWith(undefined, idleVms(3));
  assert.equal(b.cfg.admission, 'nominal');
  const s = await b.status();
  assert.equal(s.admission.ok, false); assert.match(s.admission.reasons.join(), /CPU budget/);
  assert.equal(s.headroom.mode, 'nominal'); assert.equal(s.limits.admission, 'nominal');
});

test('broker: measured admission admits a 4th idle VM, rebalances before the start and after, and refuses nothing it should not', async () => {
  const { b, calls } = brokerWith('measured', idleVms(3));
  const s = await b.status();
  assert.equal(s.admission.ok, true); assert.equal(s.headroom.mode, 'measured'); assert.ok(s.headroom.vmsThatFit >= 1);
  calls.length = 0;
  const r = await b.op({ op: 'start', name: 'pool-4' });
  assert.equal(r.ok, true);
  const ops = calls.filter(c => !c.startsWith('status'));
  assert.deepEqual(ops, ['rebalance include=lc-pool-4', 'start lc-pool-4', 'rebalance'], ops.join(' | '));
  calls.length = 0;
  await b.op({ op: 'stop', name: 'pool-4' });
  assert.deepEqual(calls, ['stop lc-pool-4', 'rebalance']);
});

test('broker: measured create passes the dynamic start limit; the rebalance op is a no-op message in nominal mode', async () => {
  const { b, calls } = brokerWith('measured', idleVms(5));
  await b.op({ op: 'create', name: 'pool-6' });
  assert.ok(calls.some(c => /^create lc-pool-6 startLimit=\d+$/.test(c)), calls.join(' | '));
  const n = brokerWith('nominal', []);
  const r = await n.b.op({ op: 'rebalance' });
  assert.match(r.out, /nominal/);
  assert.ok(!n.calls.some(c => c.startsWith('rebalance')));
});

test('broker: dry rebalance is forwarded with dry=true (ops.ps1 prints the plan and changes nothing)', async () => {
  const seen = [];
  const runOps = async i => { seen.push(i); return { ok: true, out: i.op === 'status' ? JSON.stringify({ logicalCpus: 12, hyperv: true, vms: [], baseExists: true }) : 'WOULD SET' }; };
  const b = createBroker({ root: tmp(), cfg: { admission: 'measured' }, runOps, logicalCpus: 12 });
  const r = await b.op({ op: 'rebalance', dry: true });
  assert.equal(r.ok, true);
  const rb = seen.find(i => i.op === 'rebalance');
  assert.equal(rb.dry, true); assert.equal(rb.cfg.admission, 'measured');
  const src = fs.readFileSync(new URL('../vm/broker/ops.ps1', import.meta.url), 'utf8');
  assert.match(src, /function Op-Rebalance/); assert.match(src, /WOULD SET/); assert.match(src, /'rebalance' \{ Op-Rebalance/);
});
