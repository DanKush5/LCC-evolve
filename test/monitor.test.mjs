// Monitor state, alerts, waiter
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import * as mm from '../bin/monitor.mjs';
import * as mw from '../bin/monitor-wait.mjs';

const now = 1e12;

// readState returns the full DEFAULT_STATE (many fields), so check the defaults we care about.
function assertDefaults(s) {
  assert.equal(s.busyMs, 0);
  assert.deepEqual(s.model, { day: '', n: 0 });
}

function readAlertLines(home) {
  const path = join(home, 'state', 'monitor', 'alerts.jsonl');
  if (!existsSync(path)) return [];
  const lines = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim()) lines.push(line);
  }
  return lines;
}

test('readState on a missing and corrupt file', () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  try {
    mkdirSync(home, { recursive: true });
    assertDefaults(mm.readState(home));
    
    // corrupt file
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    const path = join(home, 'state', 'monitor', 'state.json');
    writeFileSync(path, 'not json at all');
    assertDefaults(mm.readState(home));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('accrueBusy only adds when busy', () => {
  let state = { busyMs: 0 };
  state = mm.accrueBusy(state, false, 1000);
  assert.equal(state.busyMs, 0);
  state = mm.accrueBusy(state, true, 5000);
  assert.equal(state.busyMs, 5000);
  state = mm.accrueBusy(state, false, 1000);
  assert.equal(state.busyMs, 5000);
  state = mm.accrueBusy(state, true, 3000);
  assert.equal(state.busyMs, 8000);
});

test('due at everyBusyMin', () => {
  const o = { everyBusyMin: 30 };
  const s = { busyMs: 0 };
  assert.equal(mm.due(s, o), false);
  s.busyMs = 29 * 60000;
  assert.equal(mm.due(s, o), false);
  s.busyMs = 30 * 60000;
  assert.equal(mm.due(s, o), true);
});

test('raise dedupes an open alert with the same key and re-raises on higher severity', () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    
    const f1 = { key: 'x', sev: 'watch', title: 'watch x', evidence: [], options: [] };
    const a1 = mm.raise(home, f1, { now });
    assert.ok(a1 && a1.id && a1.sev === 'watch');
    
    const a2 = mm.raise(home, f1, { now });
    assert.equal(a2, null, 'deduped same severity');
    
    const f2 = { ...f1, sev: 'act' };
    const a3 = mm.raise(home, f2, { now });
    assert.ok(a3 && a3.id && a3.sev === 'act', 'raised higher severity');
    
    // After acking a3 nothing is open, so a lower-severity raise creates a new alert.
    mm.ack(home, a3.id, now);
    const a4 = mm.raise(home, f1, { now });
    assert.ok(a4 && a4.sev === 'watch', 'new alert once nothing is open');

    // Open watch a4 exists; act is a rise, so it is raised again.
    const a5 = mm.raise(home, f2, { now });
    assert.ok(a5 && a5.id && a5.sev === 'act', 're-raise on higher severity');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('ack by id and all hides alerts and alerts.jsonl keeps its old lines', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    const path = join(home, 'state', 'monitor', 'alerts.jsonl');
    
    const a1 = { id: 'x', sev: 'watch', key: 'a', title: 'a', evidence: [], options: [], ts: now };
    const a2 = { id: 'y', sev: 'act', key: 'b', title: 'b', evidence: [], options: [], ts: now };
    writeFileSync(path, JSON.stringify(a1) + '\n' + JSON.stringify(a2) + '\n');
    
    const open = mm.openAlerts(home);
    assert.equal(open.length, 2);
    
    mm.ack(home, 'x', now);
    const openAfter = mm.openAlerts(home);
    assert.equal(openAfter.length, 1, 'one acked');
    assert.equal(openAfter[0].id, 'y');
    
    mm.ack(home, 'all', now);
    const openAfterAll = mm.openAlerts(home);
    assert.equal(openAfterAll.length, 0, 'all acked');
    
    // file should still have both lines (4 lines total: 2 original + 2 ack entries)
    const lines = readAlertLines(home);
    assert.equal(lines.length, 4);
    assert.equal(lines[0], JSON.stringify(a1));
    assert.equal(lines[1], JSON.stringify(a2));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('bannerLine empty then MONITOR: text then empty after ack', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    const path = join(home, 'state', 'monitor', 'alerts.jsonl');
    
    assert.equal(mm.bannerLine(home), '');
    
    const a1 = { id: 'x', sev: 'act', key: 'x', title: 'Test alert', evidence: [], options: [], ts: now };
    writeFileSync(path, JSON.stringify(a1) + '\n');
    
    const bl1 = mm.bannerLine(home);
    assert.ok(bl1.includes('MONITOR:'));
    assert.ok(bl1.includes('Test alert'));
    assert.ok(bl1.includes('lc monitor ack x'));
    
    mm.ack(home, 'x', now);
    assert.equal(mm.bannerLine(home), '');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('writeAlertsMd creates and removes .lc/ALERTS.md', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  const root = join(home, 'repo');
  try {
    mkdirSync(root, { recursive: true });
    const alertsPath = join(root, '.lc', 'ALERTS.md');
    
    // no alerts, file absent
    mm.writeAlertsMd(root, []);
    assert.equal(existsSync(alertsPath), false);
    
    const a1 = { id: 'x', sev: 'watch', key: 'a', title: 'alert a', evidence: ['e1'], options: [{ label: 'opt', cmd: 'cmd' }], ts: now };
    const alerts = [a1];
    mm.writeAlertsMd(root, alerts);
    assert.ok(existsSync(alertsPath));
    
    // content has formatted alert
    const content = readFileSync(alertsPath, 'utf8');
    assert.ok(content.includes('[watch] alert a'));
    assert.ok(content.includes('e1'));
    assert.ok(content.includes('opt: cmd'));
    
    // no alerts, should remove
    mm.writeAlertsMd(root, []);
    assert.equal(existsSync(alertsPath), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('waitAlert returns an already-open unacked act alert', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    const a1 = { id: 'x', sev: 'act', key: 'a', title: 'alert a', evidence: [], options: [], ts: now };
    writeFileSync(alertsPath, JSON.stringify(a1) + '\n');
    
    const result = await mw.waitAlert(home, { severity: 'act', pollMs: 50, now: () => now });
    assert.equal(result?.id, 'x', 'returns already open alert');
    assert.equal(result?.sev, 'act');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('waitAlert does NOT return for a watch alert when severity act', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    const a1 = { id: 'x', sev: 'watch', key: 'a', title: 'alert a', evidence: [], options: [], ts: now };
    writeFileSync(alertsPath, JSON.stringify(a1) + '\n');
    
    // The waiter only exits via the signal, so abort from the first sleep.
    const ac = new AbortController();
    const result = await mw.waitAlert(home, { severity: 'act', pollMs: 50, now: () => now, signal: ac.signal, sleep: async () => { ac.abort(); } });
    
    assert.equal(result, null, 'should not return for watch when waiting for act');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('waitAlert returns when an act alert is raised later', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    let raised = false;
    // waitAlert calls sleep() with no args; the first poll raises the alert.
    const sleep = async () => {
      if (!raised) {
        raised = true;
        const a1 = { id: 'y', sev: 'act', key: 'b', title: 'alert b', evidence: [], options: [], ts: now };
        writeFileSync(alertsPath, JSON.stringify(a1) + '\n');
      }
    };
    
    const result = await mw.waitAlert(home, { severity: 'act', pollMs: 50, now: () => now, sleep });
    assert.ok(result?.id === 'y', 'returns the newly raised alert');
    assert.equal(result?.sev, 'act');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('waiter.json removed afterwards', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  const waiterPath = join(home, 'state', 'monitor', 'waiter.json');
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    writeFileSync(waiterPath, JSON.stringify({ pid: process.pid, severity: 'act', ts: now }));
    const a1 = { id: 'x', sev: 'act', key: 'a', title: 'test', evidence: [], options: [], ts: now };
    writeFileSync(alertsPath, JSON.stringify(a1) + '\n');
    
    await mw.waitAlert(home, { severity: 'act', pollMs: 50, now: () => now });
    assert.equal(existsSync(waiterPath), false, 'waiter.json removed after wait');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('waiterAlive true while waiting', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  const waiterPath = join(home, 'state', 'monitor', 'waiter.json');
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    writeFileSync(waiterPath, JSON.stringify({ pid: process.pid, severity: 'act', ts: now }));
    
    assert.equal(mw.waiterAlive(home, now), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('waiterAlive false when stale', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'monitor-test-'));
  const waiterPath = join(home, 'state', 'monitor', 'waiter.json');
  try {
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    writeFileSync(waiterPath, JSON.stringify({ pid: process.pid, severity: 'act', ts: now - 61000 }));
    
    assert.equal(mw.waiterAlive(home, now), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('notifyOwner on win32 passes text via env, never in the argv', { skip: process.platform !== 'win32' && 'win32 path only' }, async () => {
  const calls = [];
  const child = { on: () => {}, unref: () => {} };
  mw.notifyOwner('Title', 'Body', { run: (...args) => { calls.push(args); return child; } });
  assert.equal(calls.length, 1);
  const [cmd, argv, opts] = calls[0];
  assert.equal(cmd, 'powershell.exe');
  assert.equal(opts.env.LC_MON_TITLE, 'Title');
  assert.equal(opts.env.LC_MON_BODY, 'Body');
  assert.ok(!argv.includes('Title'));
  assert.ok(!argv.join('\n').includes('Body'));
});

