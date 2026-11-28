// Fake-clock admission/ledger scenarios for bin/availability.mjs (handoff step 5): boundaries, overnight, DST,
// all-day, exact budget, midnight reset, overlap, damaged ledgers, crash relaunch, live override.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { DEFAULT_HOURS, serviceWindow, accrue, serviceStatus, beginWork, localPolicy, withWork } from '../bin/availability.mjs';

const at = (h, m, day = 8) => new Date(2026, 0, day, h, m).getTime();
const tmpHome = async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-avail-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, 'state'), { recursive: true });
  return home;
};
const ledgerOf = home => path.join(home, 'state', 'service-usage.json');
const freeze = (t, when) => { mock.timers.enable({ apis: ['Date'], now: when }); t.after(() => mock.timers.reset()); };
// ledger timestamps must look newer than the last boot or active leases are discarded as stale
const nowLedger = (usedMs, active = []) => JSON.stringify({ at: Date.now(), usedMs, active });

test('admission follows the 08:00-23:00 window at the boundary minutes (real beginWork under a fake clock)', async t => {
  const home = await tmpHome(t);
  const p = { hours: DEFAULT_HOURS, limit: 0, drainMinutes: 10, meter: true };
  const expect = [[7, 59, 'closed'], [8, 0, 'open'], [22, 49, 'open'], [22, 50, 'draining'], [23, 0, 'closed']];
  for (const [h, m, phase] of expect) {
    freeze(t, at(h, m));
    const lease = await beginWork(home, p);
    assert.equal(lease.denied ? lease.denied.phase : 'open', phase, `${h}:${m}`);
    if (!lease.denied) await lease.end();
    mock.timers.reset();
  }
});

test('overnight window 22:00-06:00 admits across midnight and reports the next opening', () => {
  assert.equal(serviceWindow('22:00-06:00', at(23, 30)).phase, 'open');
  assert.equal(serviceWindow('22:00-06:00', at(0, 10, 9)).phase, 'open');
  assert.equal(serviceWindow('22:00-06:00', at(5, 49, 9)).phase, 'open');
  assert.equal(serviceWindow('22:00-06:00', at(5, 50, 9)).phase, 'draining');
  const closed = serviceWindow('22:00-06:00', at(6, 0, 9));
  assert.equal(closed.phase, 'closed');
  assert.equal(closed.retryAt, at(22, 0, 9));
});

test('blank hours is open all day; an unmetered policy writes no ledger, a metered one does', async t => {
  const home = await tmpHome(t);
  assert.equal(serviceWindow('', at(3, 0)).phase, 'open');
  const lease = await beginWork(home, { hours: '', limit: 0, meter: false });
  await lease.end();
  await assert.rejects(fs.stat(ledgerOf(home)), { code: 'ENOENT' });
  const metered = await beginWork(home, { hours: '', limit: 0, meter: true });
  assert.equal(metered.denied, undefined);
  await metered.end();
  await fs.stat(ledgerOf(home));
});

test('exact budget exhaustion denies at the limit, one millisecond below is still open, midnight resets', async t => {
  const home = await tmpHome(t);
  const p = { hours: '', limit: 10, meter: true };
  freeze(t, at(12, 0));
  await fs.writeFile(ledgerOf(home), nowLedger(10 * 60000 - 1));
  assert.equal(serviceStatus(home, p).phase, 'open');
  await fs.writeFile(ledgerOf(home), nowLedger(10 * 60000));
  const s = serviceStatus(home, p);
  assert.equal(s.phase, 'budget');
  assert.equal(s.retryAt, at(0, 0, 9));
  assert.equal((await beginWork(home, p)).denied.phase, 'budget');
  mock.timers.setTime(at(0, 0, 9)); // local midnight: the day total resets with no writer running
  const after = serviceStatus(home, p);
  assert.equal(after.phase, 'open');
  assert.equal(after.usedMs, 0);
});

test('a budget spent while the window is closed retries at the later of reopening and midnight', async t => {
  const home = await tmpHome(t);
  const p = { hours: DEFAULT_HOURS, limit: 1, drainMinutes: 10, meter: true };
  freeze(t, at(7, 0));
  await fs.writeFile(ledgerOf(home), nowLedger(60000));
  const s = serviceStatus(home, p);
  assert.equal(s.phase, 'budget');
  assert.equal(s.retryAt, at(0, 0, 9)); // 08:00 reopening would be too early: the budget only resets at midnight
});

test('a lease running across an accepted cutoff keeps being metered; ending it frees the slot', async t => {
  const home = await tmpHome(t);
  const p = { hours: DEFAULT_HOURS, limit: 0, drainMinutes: 10, meter: true };
  freeze(t, at(22, 40));
  const lease = await beginWork(home, p);
  assert.equal(lease.denied, undefined);
  mock.timers.setTime(at(23, 5)); // window closed, accepted work still running
  const mid = serviceStatus(home, p);
  assert.equal(mid.phase, 'closed');
  assert.equal(mid.active, 1);
  assert.equal(mid.usedMs, 25 * 60000);
  assert.equal((await beginWork(home, p)).denied.phase, 'closed'); // new work refused
  await lease.end();
  assert.equal(serviceStatus(home, p).active, 0);
});

test('overlapping leases are billed once; a lease never charges the idle gap before it', async t => {
  const home = await tmpHome(t);
  const p = { hours: '', limit: 60, meter: true };
  freeze(t, at(9, 0));
  const a = await beginWork(home, p);
  mock.timers.setTime(at(9, 10));
  const b = await beginWork(home, p);
  mock.timers.setTime(at(9, 20));
  await a.end();
  mock.timers.setTime(at(9, 30));
  await b.end();
  assert.equal(serviceStatus(home, p).usedMs, 30 * 60000);
  mock.timers.setTime(at(11, 0)); // idle for 90 minutes
  assert.equal(serviceStatus(home, p).usedMs, 30 * 60000);
  const c = await beginWork(home, p);
  mock.timers.setTime(at(11, 5));
  await c.end();
  assert.equal(serviceStatus(home, p).usedMs, 35 * 60000);
});

test('a backwards clock correction does not charge the repeated interval twice', () => {
  const s = { at: at(10, 0), usedMs: 0, active: [{ id: 'a', pid: 1 }] };
  const later = accrue(s, at(10, 30), () => true);
  assert.equal(later.usedMs, 30 * 60000);
  const back = accrue(later, at(10, 10), () => true);
  assert.equal(back.usedMs, 30 * 60000);
  assert.equal(back.at, at(10, 30));
});

test('damaged ledgers of every shape fail closed (unknown) and are never overwritten', async t => {
  const home = await tmpHome(t);
  const p = { hours: '', limit: 10, meter: true };
  const bad = ['', '{', 'null', '[]', '{"at":1}',
    JSON.stringify({ at: Date.now(), usedMs: -5, active: [] }),
    JSON.stringify({ at: Date.now(), usedMs: 0, active: 'x' }),
    JSON.stringify({ at: Date.now(), usedMs: 0, active: [{ id: 'a', pid: 'x' }] }),
    JSON.stringify({ at: 'now', usedMs: 0, active: [] })];
  for (const text of bad) {
    await fs.writeFile(ledgerOf(home), text);
    assert.equal(serviceStatus(home, p).phase, 'unknown', JSON.stringify(text));
    await assert.rejects(beginWork(home, p), undefined, JSON.stringify(text));
    assert.equal(await fs.readFile(ledgerOf(home), 'utf8'), text);
  }
});

test('crash relaunch: dead owners are dropped keeping the saved total; pids from a previous boot are ignored', async t => {
  const home = await tmpHome(t);
  const p = { hours: '', limit: 60, meter: true };
  const gone = spawnSync(process.execPath, ['-e', '0']).pid; // exited: this pid is no longer alive
  await fs.writeFile(ledgerOf(home), nowLedger(5 * 60000, [{ id: 'x', pid: gone }]));
  assert.equal(serviceStatus(home, p).active, 0);
  assert.equal(serviceStatus(home, p).usedMs, 5 * 60000);
  const lease = await beginWork(home, p); // the relaunched daemon is admitted normally
  assert.equal(lease.denied, undefined);
  assert.equal(serviceStatus(home, p).active, 1);
  await lease.end();
  // a ledger older than the last boot may name a pid now reused by an unrelated live process
  const preBoot = Date.now() - os.uptime() * 1000 - 60000;
  await fs.writeFile(ledgerOf(home), JSON.stringify({ at: preBoot, usedMs: 1000, active: [{ id: 'y', pid: process.pid }] }));
  assert.equal(serviceStatus(home, p).active, 0);
});

test('withWork refuses with LC_UNAVAILABLE when closed and releases the lease when the work throws', async t => {
  const home = await tmpHome(t);
  const p = { hours: DEFAULT_HOURS, limit: 0, drainMinutes: 10, meter: true };
  freeze(t, at(3, 0));
  await assert.rejects(withWork(home, p, async () => 1), { code: 'LC_UNAVAILABLE' });
  mock.timers.setTime(at(12, 0));
  await assert.rejects(withWork(home, p, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(serviceStatus(home, p).active, 0);
  assert.equal(await withWork(home, p, async () => 7), 7);
});

test('the saved policy is re-read at the next admission: an override and its reset apply while daemons run', async t => {
  const home = await tmpHome(t);
  const cfg = { home, power: {} };
  const user = path.join(home, 'user.json');
  assert.equal(localPolicy(cfg, home).hours, DEFAULT_HOURS);
  await fs.writeFile(user, JSON.stringify({ power: { serviceHours: '', dailyActiveMinutes: 30 } }));
  let pol = localPolicy(cfg, home);
  assert.equal(pol.hours, '');
  assert.equal(pol.limit, 30);
  await fs.writeFile(user, JSON.stringify({ power: { serviceHours: '09:00-10:00', dailyActiveMinutes: 0 } }));
  assert.equal(localPolicy(cfg, home).hours, '09:00-10:00');
  await fs.rm(user);
  pol = localPolicy(cfg, home);
  assert.equal(pol.hours, DEFAULT_HOURS);
  assert.equal(pol.limit, 0);
});

test('windows and the midnight reset follow the host time zone across a spring-forward DST change', () => {
  const code = `
    const m = await import(${JSON.stringify(new URL('../bin/availability.mjs', import.meta.url).href)});
    const d = (day, h, mi) => new Date(2026, 2, day, h, mi).getTime();
    const out = {};
    out.sat = m.serviceWindow('08:00-23:00', d(7, 8, 0)).phase;
    out.sun = m.serviceWindow('08:00-23:00', d(8, 8, 0)).phase;
    out.sunDrain = m.serviceWindow('08:00-23:00', d(8, 22, 50)).phase;
    out.retry = m.serviceWindow('08:00-23:00', d(8, 7, 0)).retryAt === d(8, 8, 0);
    out.overnight = m.serviceWindow('22:00-06:00', d(8, 5, 0)).phase;
    out.afterMidnight = m.accrue({ at: d(7, 23, 0), usedMs: 5, active: [{ id: 'a', pid: 1 }] }, d(8, 1, 0), () => true).usedMs;
    out.acrossJump = m.accrue({ at: d(8, 1, 0), usedMs: 0, active: [{ id: 'a', pid: 1 }] }, d(8, 4, 0), () => true).usedMs;
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.deepEqual([o.sat, o.sun, o.sunDrain, o.retry, o.overnight], ['open', 'open', 'draining', true, 'open']);
  assert.equal(o.afterMidnight, 3600000); // yesterday's total resets; 00:00-01:00 is charged
  assert.equal(o.acrossJump, 7200000); // 01:00 EST to 04:00 EDT is two real hours
});
