import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { DEFAULT_HOURS, serviceWindow, validHours, accrue, serviceStatus, beginWork, withFleetLimit } from '../bin/availability.mjs';
import { runWorker } from '../bin/worker.mjs';
import { request, usable, remoteHold } from '../bin/fleet.mjs';

const clock = (h, m, day = 8) => new Date(2026, 0, day, h, m).getTime();

test('daily and overnight windows use local time with a ten-minute drain', () => {
  for (const [h, m, phase] of [[7,59,'closed'], [8,0,'open'], [22,49,'open'], [22,50,'draining'], [23,0,'closed']]) {
    assert.equal(serviceWindow(DEFAULT_HOURS, clock(h, m)).phase, phase);
  }
  assert.equal(serviceWindow('22:00-06:00', clock(2, 30)).phase, 'open');
  assert.equal(serviceWindow('22:00-06:00', clock(5, 50)).retryAt, clock(22, 0));
  for (const s of ['24:00-08:00', '01:00-01:01', '08:00-08:00', 'bad']) assert.equal(validHours(s), false);
  assert.equal(serviceWindow('', clock(2, 30)).phase, 'open');
});

test('overlap bills wall time once, resets at local midnight and drops abandoned processes', () => {
  const s = { at: clock(23, 59), usedMs: 120000, active: [{ id: 'a', pid: 2 }, { id: 'b', pid: 3 }] };
  const next = accrue(s, clock(0, 2, 9), () => true);
  assert.equal(next.usedMs, 120000);
  const done = accrue(next, clock(0, 3, 9), p => p === 2);
  assert.equal(done.usedMs, 180000);
  assert.equal(done.active.length, 1);
  assert.equal(accrue(done, clock(5, 0, 9), () => false).usedMs, done.usedMs);
});

test('a worker enforces the lower limit, and a router skips a closed or budget-spent PC', () => {
  assert.equal(withFleetLimit({ limit: 20 }, 10).limit, 10);
  assert.equal(withFleetLimit({ limit: 5 }, 10).limit, 5);
  assert.throws(() => withFleetLimit({ limit: 5 }, -1));
  const pc = { name: 'gpu', hours: DEFAULT_HOURS, dailyActiveMinutes: 5 };
  const report = { phase: 'open', usedMs: 300000, resetsAt: clock(0, 0, 9), metered: true };
  assert.ok(remoteHold(pc, report, clock(9, 0)));
  assert.equal(remoteHold(pc, report, clock(9, 0, 9)), null);
  assert.equal(usable(pc, { m: { gpu: { up: true, availability: report } } }, clock(9, 0)), false);
  assert.equal(usable({ name: 'gpu', hours: DEFAULT_HOURS }, { m: { gpu: { up: true } } }, clock(22, 51)), false);
});

test('admission persists concurrent leases, charges no idle interval and fails closed on damage', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-minutes-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const p = { hours: '', limit: 10 };
  const [a, b] = await Promise.all([beginWork(home, p), beginWork(home, p)]);
  assert.equal(serviceStatus(home, p).active, 2);
  await Promise.all([a.end(), b.end()]);
  const after = serviceStatus(home, p);
  assert.equal(after.active, 0);
  assert.equal(serviceStatus(home, p).usedMs, after.usedMs);
  const ledger = path.join(home, 'state', 'service-usage.json');
  await fs.writeFile(ledger, JSON.stringify({ at: Date.now(), usedMs: 600000, active: [] }));
  assert.equal((await beginWork(home, p)).denied.phase, 'budget');
  await fs.writeFile(ledger, '{');
  assert.equal(serviceStatus(home, p).phase, 'unknown');
  await assert.rejects(beginWork(home, p));
});

test('authenticated telemetry remains available at the cap and does not admit work', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-telemetry-'));
  const key = 'k'.repeat(48);
  await fs.mkdir(path.join(home, 'secrets'), { recursive: true });
  await fs.writeFile(path.join(home, 'secrets', 'fleet-key.txt'), key);
  let reads = 0, starts = 0;
  const cfg = { power: { serviceHours: '', dailyActiveMinutes: 1 },
    worker: { port: 0, host: '127.0.0.1', autoPause: { enabled: false } } };
  const w = await runWorker(cfg, home, {
    hostSamples: { read: () => ({ sampleCount: ++reads }), stop() {} },
    isUp: async () => false, startServer: async () => { starts++; return false; }, stopServer() {},
  }, { log() {} });
  t.after(async () => { w.shutdown(); await fs.rm(home, { recursive: true, force: true }); });
  const ledger = path.join(home, 'state', 'service-usage.json');
  const saved = JSON.stringify({ at: Date.now(), usedMs: 60000, active: [] });
  await fs.writeFile(ledger, saved);
  const url = 'http://127.0.0.1:' + w.port;
  assert.equal((await request(url + '/telemetry')).status, 401);
  assert.equal(reads, 0);
  assert.deepEqual((await request(url + '/telemetry', { key })).json, { sampleCount: 1 });
  assert.equal(await fs.readFile(ledger, 'utf8'), saved);
  assert.equal((await request(url + '/v1/chat/completions', { key, method: 'POST', body: {} })).status, 503);
  assert.equal(starts, 0);
});
