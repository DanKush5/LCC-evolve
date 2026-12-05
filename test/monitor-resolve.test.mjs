// test/monitor-resolve.test.mjs: alert resolve events, auto-resolve, TTL, restart, per-sample VRAM, fill gate (brief 306)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as M from '../bin/monitor.mjs';
import { autoResolve, check } from '../bin/monitor-run.mjs';
import { monitorOpts } from '../bin/monitor-checks.mjs';
import { main } from '../bin/monitor-cli.mjs';
import { createSampler } from '../bin/metrics-sampler.mjs';
import * as Q from '../bin/sumqueue.mjs';

const home = () => mkdtempSync(join(tmpdir(), 'mon306-'));
const o = monitorOpts({});
const MIN = 60000;
const vramHigh = (home_, ts) => M.raise(home_, { key: 'vram-rise', sev: 'act', title: 'VRAM rose' }, { now: ts, o });

async function cli(h, args) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { const code = await main(args, { home: h, cfg: {}, probes: {} }); return { code, out: lines.join('\n') }; } finally { console.log = orig; }
}

test('resolve CLI closes an alert, log shows resolved (why), unknown id gives did-you-mean', async () => {
  const h = home();
  try {
    const a = vramHigh(h, Date.now());
    assert.equal(M.openAlerts(h).length, 1);
    const bad = await cli(h, ['resolve', 'zzzzzz']);
    assert.equal(bad.code, 1);
    assert.match(bad.out, new RegExp(a.id));
    const ok = await cli(h, ['resolve', a.id, '--why', 'stale window']);
    assert.equal(ok.code, 0);
    assert.equal(M.openAlerts(h).length, 0);
    const log = await cli(h, ['log']);
    assert.match(log.out, /resolved \(stale window\)/);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('auto-resolve: fresh reading below threshold minus hysteresis resolves; inside the band does not', () => {
  const h = home();
  try {
    const t0 = 1_000_000_000_000;
    vramHigh(h, t0);
    assert.deepEqual(autoResolve(h, { vramPct: 97, vramBasePct: 96, vramAt: t0 + 1000 }, o, t0 + 2000), []); // thr 99, resolve below 97: 97 stays
    assert.equal(M.openAlerts(h).length, 1);
    assert.equal(autoResolve(h, { vramPct: 90, vramBasePct: 96, vramAt: t0 - 5, }, o, t0 + 2000).length, 0); // sample older than the alert: not fresh
    assert.equal(autoResolve(h, { vramPct: 90, vramBasePct: 96, vramAt: t0 + 1000 }, o, t0 + 2000).length, 1);
    assert.equal(M.openAlerts(h).length, 0);
    assert.match(M.recentAlerts(h, 5)[0].why, /^auto: fresh 90\.0% < 99%/);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('TTL expiry: no fresh reading for alertTtlMin resolves, before that it stays', () => {
  const h = home();
  try {
    const t0 = 1_000_000_000_000;
    vramHigh(h, t0);
    assert.equal(autoResolve(h, { vramPct: null, vramAt: null }, o, t0 + 29 * MIN).length, 0);
    assert.equal(autoResolve(h, { vramPct: null, vramAt: null }, o, t0 + 30 * MIN).length, 1);
    assert.equal(M.recentAlerts(h, 5)[0].why, 'expired: no fresh reading');
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('restart resolves server-scoped alerts only, records serverStartAt', async () => {
  const h = home();
  try {
    const t0 = Date.now();
    vramHigh(h, t0 - MIN);
    M.raise(h, { key: 'disk-low', sev: 'watch', title: 'disk' }, { now: t0 - MIN, o });
    assert.equal(await M.markServerRestart(h, t0), 1);
    assert.deepEqual(M.openAlerts(h).map((a) => a.key), ['disk-low']);
    assert.equal(M.readState(h).serverStartAt, t0);
    assert.equal(M.recentAlerts(h, 5).find((a) => a.key === 'vram-rise').why, 'server restart');
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('sampler: VRAM pct is per sample (used/total of the same sample), since filter drops pre-restart samples', () => {
  let t = 1000;
  const clock = () => t;
  let emit;
  const gpuStream = { onLine: (cb) => { emit = cb; return () => {}; }, stop() {} };
  const s2 = createSampler({ smoothSec: 60, now: clock, setInterval: () => null, readNew: () => ({ text: '', size: 0 }), gpuStream });
  s2.start();
  // samples: two with total (50% and 100%), one with used only (would skew mean(used)/mean(total) above 100%)
  emit({ gpuPct: 0, vramUsedMB: 5000, vramTotalMB: 10000 });
  t = 2000; emit({ gpuPct: 0, vramUsedMB: 11000, vramTotalMB: 11000 });
  t = 3000; emit({ gpuPct: 0, vramUsedMB: 20000 });
  const r = s2.read();
  assert.ok(r.vramPct != null && r.vramPct <= 100 && Math.abs(r.vramPct - 75) < 1, `vramPct ${r.vramPct}`);
  assert.equal(r.vramAt, 2000);
  assert.equal(s2.read({ since: 2500 }).vramPct, null); // only the total-less sample is after 2500
  s2.reset();
  assert.equal(s2.read().vramPct, null);
});

test('re-raise only from a fresh reading: stale vramAt drops the finding, fresh above threshold raises', async () => {
  const h = home();
  try {
    const nowMs = Date.now();
    const mk = (vramAt) => ({
      fast: async () => ({ vramUsedMB: 11000, vramTotalMB: 11000, vramPct: 100, vramBasePct: 90, vramAt, vramProcs: [], throttle: [], decodeTps: null, calibTps: null }),
      full: async () => ({}), chatDigest: () => [], changes: () => [],
    });
    const base = { home: h, cfg: {}, now: nowMs, repos: [], notify() {}, setHold() {}, readHold: () => null, clearHold() {}, improveAdd: null };
    M.writeState(h, { ...M.readState(h), vramBase: { pct: 90, at: nowMs - 60 * MIN } });
    await check({ ...base, probes: mk(nowMs - 10 * MIN) }, {});
    assert.equal(M.openAlerts(h).length, 0);
    await check({ ...base, probes: mk(nowMs - 1000) }, {});
    assert.equal(M.openAlerts(h).filter((a) => a.key === 'vram-rise').length, 1);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('fill gate: stale server-scoped alert does not block, fresh one names id and resolve command', () => {
  const t0 = Date.now();
  const O = { maxFill: 2, kvHeadroomPct: 10, dailySlotHours: 8 };
  const s = { up: true, entries: [], cap: 4, pool: 0, reserve: 0, spentSlotSec: 0, now: t0, alertTtlMin: 30 };
  assert.equal(Q.gates({ ...s, alerts: [{ id: 'abc123', key: 'vram-rise', ts: t0 - 31 * MIN }] }, O).ok, true);
  const g = Q.gates({ ...s, alerts: [{ id: 'abc123', key: 'vram-rise', ts: t0 - 5 * MIN }] }, O);
  assert.equal(g.ok, false);
  assert.match(g.why, /abc123/);
  assert.match(g.why, /lc monitor resolve abc123 --why/);
  // gate keys: info/raw-percent and unrelated keys never block; kv, spill, crowding, rise, cuda do
  for (const key of ['vram-info', 'disk-low', 'throttle']) assert.equal(Q.gates({ ...s, alerts: [{ id: 'x1', key, ts: t0 - MIN }] }, O).ok, true, key);
  for (const key of ['kv-admission', 'spill', 'vram-crowding', 'vram-rise', 'cuda-error']) assert.equal(Q.gates({ ...s, alerts: [{ id: 'x1', key, ts: t0 - MIN }] }, O).ok, false, key);
});

test('findings: raw percent is info-only and off by default; rise vs baseline and cuda errors are act; baseline recorded after the delay', async () => {
  const { runChecks } = await import('../bin/monitor-checks.mjs');
  const snap = { vramUsedMB: 11776, vramTotalMB: 12227, vramProcs: [], throttle: [] };
  assert.equal(runChecks(snap, o, {}).some((f) => /^vram/.test(f.key)), false); // 96.3% normal
  const info = runChecks(snap, { ...o, vramPct: 95 }, {}).find((f) => f.key === 'vram-info');
  assert.equal(info.sev, 'info');
  assert.equal(runChecks({ ...snap, vramBasePct: 95 }, o, {}).some((f) => f.key === 'vram-rise'), false); // +1.3 < 3
  assert.equal(runChecks({ ...snap, vramBasePct: 92 }, o, {}).find((f) => f.key === 'vram-rise').sev, 'act');
  assert.equal(runChecks({ ...snap, cudaErrors: 1 }, o, {}).find((f) => f.key === 'cuda-error').sev, 'act');
  const h = home();
  try {
    const t0 = Date.now();
    const base = { home: h, cfg: {}, now: t0, repos: [], notify() {}, setHold() {}, readHold: () => null, clearHold() {}, improveAdd: null };
    const probes = { fast: async () => ({ vramUsedMB: 11776, vramTotalMB: 12227, vramPct: 96.3, vramAt: t0, vramProcs: [], throttle: [], decodeTps: null, calibTps: null }), full: async () => ({}), chatDigest: () => [], changes: () => [] };
    await M.markServerRestart(h, t0 - 2 * MIN);
    await check({ ...base, probes }, {});
    assert.equal(M.readState(h).vramBase, null); // 2 min after start < vramBaselineMin
    await M.markServerRestart(h, t0 - 6 * MIN);
    await check({ ...base, probes }, {});
    assert.ok(Math.abs(M.readState(h).vramBase.pct - 96.3) < 0.01);
  } finally { rmSync(h, { recursive: true, force: true }); }
});
