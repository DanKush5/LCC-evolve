import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { extractUsage, gauge, activeHold, writeHold, readHold, toMs, USAGE_DEFAULTS as O, usageFiles, writeAtomic } from '../bin/usage.mjs';
import { decide, POWER_DEFAULTS } from '../bin/power.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lcusage-'));
const now = Date.parse('2026-11-28T20:00:00Z');
test('toMs accepts seconds, ms and ISO', () => {
  assert.equal(toMs(1800000000), 1800000000000); assert.equal(toMs(1800000000000), 1800000000000);
  assert.equal(toMs('2026-11-28T21:50:00Z'), Date.parse('2026-11-28T21:50:00Z')); assert.equal(toMs(null), null);
});
test('extractUsage reads both windows; none without rate_limits', () => {
  assert.equal(extractUsage({ model: 'x' }), null);
  const r = extractUsage({ rate_limits: { five_hour: { used_percentage: 72.5, resets_at: now / 1000 + 3600 }, seven_day: { used_percentage: 31 } } }, now);
  assert.equal(r.five_hour.pct, 72.5); assert.equal(r.five_hour.resetsAt, now + 3600000); assert.equal(r.seven_day.resetsAt, null);
});
test('gauge tiers, stale and reset are honest', () => {
  const rec = p => ({ ts: now, five_hour: { pct: p, resetsAt: now + 3600000 }, seven_day: { pct: 10 } });
  assert.equal(gauge(rec(50), O, now).tier, 'normal'); assert.equal(gauge(rec(70), O, now).tier, 'careful');
  assert.equal(gauge(rec(85), O, now).tier, 'lean'); assert.equal(gauge(rec(95), O, now).tier, 'hold');
  assert.equal(gauge({ ...rec(50), seven_day: { pct: 91 } }, O, now).tier, 'hold');
  assert.equal(gauge(rec(50), O, now + 11 * 60000).status, 'stale');
  assert.equal(gauge(rec(90), O, now + 2 * 3600000).tier, 'unknown');
  assert.equal(gauge(null, O, now).status, 'unknown');
});
test('hold marker active, expires after reset + margin, auto-hold at >=95%', () => {
  const h = tmp();
  assert.equal(activeHold(h, O, now), null);
  writeHold(h, { until: now + 3600000, note: 'cap' }, now);
  assert.equal(activeHold(h, O, now).source, 'marker');
  assert.equal(activeHold(h, O, now + 3600000 + 9 * 60000).source, 'marker');
  assert.equal(activeHold(h, O, now + 3600000 + 11 * 60000), null);
  assert.equal(readHold(h), null); // expired marker removed
  writeAtomic(usageFiles(h).state, JSON.stringify({ ts: now, five_hour: { pct: 96, resetsAt: now + 1800000 } }));
  assert.equal(activeHold(h, O, now).source, 'auto');
  assert.equal(activeHold(h, O, now + 1800000 + 11 * 60000), null);
});
test('watcher decide: usage hold blocks sleep and holds Windows awake, even when all else is idle', () => {
  const idle = { now, serverUp: false, tasks: 0, lastTaskAt: 0, lastChatAt: 0, claudeShells: 0, lastCpuBusyAt: 0, lastGpuBusyAt: 0, userIdleMin: 999, vmsRunning: 0, lcVmsRunning: 0, leasedVms: 0 };
  assert.equal(decide(idle, POWER_DEFAULTS).sleep, true);
  const d = decide({ ...idle, usageHold: { source: 'marker', until: now + 1e6, note: 'cap' } }, POWER_DEFAULTS);
  assert.equal(d.sleep, false); assert.equal(d.holdAwake, true); assert.match(d.blockers.join(), /usage hold/);
});
test('statusline script writes the state file atomically and prints a gauge; survives bad input', () => {
  const script = path.resolve('bin/statusline.mjs');
  const f = path.join(tmp(), 'u.json');
  const run = input => spawnSync(process.execPath, [script], { input, encoding: 'utf8', env: { ...process.env, LC_USAGE_STATE: f } });
  const bad = run('not json'); assert.equal(bad.status, 0);
  const ok = run(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12, resets_at: Date.now() / 1000 + 7200 } } }));
  assert.equal(ok.status, 0); assert.match(ok.stdout, /5h:12%/);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).five_hour.pct, 12);
});

import { gaugeLine } from '../bin/usage.mjs';
test('failed, stale and reset reads print unknown (never 0) with reset time and source', () => {
  const rec = { ts: now, five_hour: { pct: 0, resetsAt: now + 3600000 }, seven_day: { pct: 0, resetsAt: null } };
  const stale = gauge(rec, O, now + 20 * 60000);
  assert.equal(stale.tier, 'unknown');
  const line = gaugeLine(stale, 'state/claude-usage.json');
  assert.match(line, /^5h unknown/); assert.match(line, /7d unknown/); assert.match(line, /resets/); assert.match(line, /state\/claude-usage\.json/);
  assert.doesNotMatch(line, /^5h 0%/);
  const none = gaugeLine(gauge(null, O, now), 'state/claude-usage.json');
  assert.match(none, /^unknown/); assert.match(none, /source: state\/claude-usage\.json/);
  assert.match(gaugeLine(gauge({ ...rec, five_hour: { pct: 40, resetsAt: now + 3600000 } }, O, now), 'f'), /^5h 40% resets .*source f/);
});
