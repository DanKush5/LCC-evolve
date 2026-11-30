// test/monitor-run.test.mjs: tick, check, unattended with fake probes
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tick } from '../bin/monitor-run.mjs';

const now = Date.now;

// Fake probes for case (a): busy accumulation
function makeBusyProbes(dtMs = 1000) {
  return {
    fast: async () => ({
      gpuUtilPct: 80,
      vramUsedMB: 2048,
      vramTotalMB: 8192,
      vramProcs: [],
      throttle: [],
      decodeTps: null,
      tasksRunning: 1,
      calibUtilPct: null,
      calibTps: null,
      maxActiveTasks: 4,
      ctxNow: null,
      p95TaskCtx: null,
    }),
    full: async () => ({}),
    chatDigest: () => [],
    changes: () => [],
  };
}

// Fake probes for case (b): crowding fixture (vram 99%, decodeTps 5, calibTps 40)
function makeCrowdingProbes() {
  const vramTotal = 8192;
  const vramUsed = 8192 * 0.99; // 99%
  const decodeTps = 5;
  const calibTps = 40;

  return {
    fast: async () => ({
      gpuUtilPct: 80,
      vramUsedMB: vramUsed,
      vramTotalMB: vramTotal,
      vramProcs: [
        { name: 'process-a', pid: 100, mb: 2000 },
        { name: 'process-b', pid: 101, mb: 1500 },
        { name: 'llama', pid: 102, mb: 4692 },
      ],
      throttle: [],
      decodeTps: decodeTps,
      tasksRunning: 3,
      calibUtilPct: 80,
      calibTps: calibTps,
      maxActiveTasks: 4,
      ctxNow: null,
      p95TaskCtx: null,
    }),
    full: async () => ({}),
    chatDigest: () => [],
    changes: () => [],
  };
}

// Fake probes for case (c): unattended (no waiter, old act alert)
function makeUnattendedProbes() {
  return {
    fast: async () => ({}),
    full: async () => ({}),
    chatDigest: () => [],
    changes: () => [],
  };
}

// Shared context setup
function makeCtx(home, probes = null, cfg = {}) {
  const ctx = {
    home,
    cfg,
    now,
    busy: false,
    dtMs: 100,
    probes,
    runner: async () => null,
    notify: () => {},
    setHold: () => {},
    readHold: () => null,
    clearHold: () => {},
    repos: [],
    improveAdd: () => {},
  };
  return ctx;
}

test('tick: busy time accrues only on busy ticks; full check at everyBusyMin, then busyMs resets', async () => {
  const home = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const cfg = { monitor: { everyBusyMin: 3 } };
  const ctx = makeCtx(home, makeBusyProbes(), cfg);
  ctx.dtMs = 60000;

  const statePath = join(home, 'state', 'monitor', 'state.json');
  const checksPath = join(home, 'state', 'monitor', 'checks.jsonl');
  const readBusy = () => JSON.parse(readFileSync(statePath, 'utf8')).busyMs;

  // Two busy minutes, one idle tick in between: idle must not count
  ctx.busy = true;
  await tick(ctx);
  ctx.busy = false;
  await tick(ctx);
  assert.equal(readBusy(), 60000, 'idle tick adds no busy time');
  ctx.busy = true;
  await tick(ctx);
  assert.equal(readBusy(), 120000, 'two busy minutes accrued');
  assert.equal(existsSync(checksPath), false, 'no full check below everyBusyMin');

  // Third busy minute reaches everyBusyMin: full check runs and busyMs resets
  await tick(ctx);
  assert.equal(readBusy(), 0, 'busyMs resets after the full check');
  assert.ok(existsSync(checksPath), 'full check wrote checks.jsonl');
});

test('tick with fake probes: crowding fixture raises act alert with evidence and options', async () => {
  const home = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const cfg = { monitor: {} };

  const ctx = makeCtx(home, makeCrowdingProbes(), cfg);
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');

  // Clear alerts
  if (existsSync(alertsPath)) {
    rmSync(alertsPath);
  }

  // One tick is enough to raise the act alert (fast check runs immediately)
  await tick(ctx);

  // Read alerts
  const alerts = [];
  if (existsSync(alertsPath)) {
    const content = readFileSync(alertsPath, 'utf8');
    alerts.push(...content.split('\n').filter(l => l.trim()).map(JSON.parse));
  }

  // Check for vram-crowding alert
  const crowdAlert = alerts.find(a => a.key === 'vram-crowding');
  assert.ok(crowdAlert, 'vram-crowding alert should exist');
  assert.equal(crowdAlert.sev, 'act');
  assert.ok(crowdAlert.evidence.length > 0, 'evidence should have items');
  assert.ok(crowdAlert.options?.length > 0, 'options should have items');

  // Check evidence contains process info
  const evidenceStr = crowdAlert.evidence.join('\n');
  assert.ok(evidenceStr.includes('process-a') || evidenceStr.includes('process-b'), 'evidence should contain process info');

  // Check options have valid lc commands
  const validLcCommands = ['lc server hold', 'lc server drain-restart', 'lc config set', 'lc server release'];
  // 'wait' is a deliberate no-op option with cmd '' (monitor-checks.mjs crowdingOptions)
  for (const opt of crowdAlert.options || []) {
    assert.equal(typeof opt.cmd, 'string', 'option cmd should be a string');
    assert.ok(opt.cmd === '' || validLcCommands.some(cmd => opt.cmd.startsWith(cmd)), `cmd should be valid lc command or empty: ${opt.cmd}`);
  }
});

test('unattended: no waiter + old act alert sets hold', async () => {
  const home = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const cfg = { monitor: { unattendedAction: 'hold' } };

  const ctx = makeCtx(home, makeUnattendedProbes(), cfg);
  ctx.repos = [];

  // Create an old act alert
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  const oldAlert = {
    id: 'abc123',
    ts: now() - 2 * 60 * 1000, // 2 minutes old
    sev: 'act',
    key: 'test-key',
    title: 'Test Alert',
    evidence: [],
    options: [],
  };
  writeFileSync(alertsPath, JSON.stringify(oldAlert) + '\n');

  // Set hold to null in state
  const state = {
    busyMs: 0,
    lastCheckAt: now(),
    lastModelAt: now(),
    model: { day: '', n: 0 },
    base: {},
    hold: null,
    crowdSince: 0,
    restarts: [],
    lastServerPid: null,
  };
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  writeFileSync(join(home, 'state', 'monitor', 'state.json'), JSON.stringify(state));

  // Call unattended
  await tick(ctx);

  // Check hold was set
  const stateAfter = JSON.parse(readFileSync(join(home, 'state', 'monitor', 'state.json'), 'utf8'));
  assert.ok(stateAfter.hold, 'hold should be set');
  assert.equal(stateAfter.hold.alertId, 'abc123');
  assert.equal(stateAfter.hold.key, 'test-key');
});

test('unattended: unattendedAction none sets nothing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const cfg = { monitor: { unattendedAction: 'none' } };

  const ctx = makeCtx(home, makeUnattendedProbes(), cfg);
  ctx.repos = [];

  // Create an old act alert
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  const oldAlert = {
    id: 'abc123',
    ts: now() - 2 * 60 * 1000,
    sev: 'act',
    key: 'test-key',
    title: 'Test Alert',
    evidence: [],
    options: [],
  };
  writeFileSync(alertsPath, JSON.stringify(oldAlert) + '\n');

  const state = {
    busyMs: 0,
    lastCheckAt: now(),
    lastModelAt: now(),
    model: { day: '', n: 0 },
    base: {},
    hold: null,
    crowdSince: 0,
    restarts: [],
    lastServerPid: null,
  };
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  writeFileSync(join(home, 'state', 'monitor', 'state.json'), JSON.stringify(state));

  // Call unattended
  await tick(ctx);

  // Check hold was NOT set
  const stateAfter = JSON.parse(readFileSync(join(home, 'state', 'monitor', 'state.json'), 'utf8'));
  assert.equal(stateAfter.hold, null, 'hold should remain null');
});

test('unattended: clearHold only when condition gone and readHold().by === monitor', async () => {
  const home = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const cfg = { monitor: { holdClearMin: 10, unattendedAction: 'hold' } };

  const ctx = makeCtx(home, makeUnattendedProbes(), cfg);
  ctx.repos = [];
  ctx.clearHold = () => { ctx.holdCleared = true; };

  // Create an old act alert
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  const oldAlert = {
    id: 'abc123',
    ts: now() - 2 * 60 * 1000,
    sev: 'act',
    key: 'test-key',
    title: 'Test Alert',
    evidence: [],
    options: [],
  };
  writeFileSync(alertsPath, JSON.stringify(oldAlert) + '\n');

  const state = {
    busyMs: 0,
    lastCheckAt: now(),
    lastModelAt: now(),
    model: { day: '', n: 0 },
    base: {},
    hold: {
      alertId: 'abc123',
      key: 'test-key',
      at: now() - 2 * 60 * 1000,
      freeSince: now() - 11 * 60 * 1000, // holdClearMin + 1 min ago
    },
    crowdSince: 0,
    restarts: [],
    lastServerPid: null,
  };
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  writeFileSync(join(home, 'state', 'monitor', 'state.json'), JSON.stringify(state));

  // Set readHold to return by: 'monitor'
  ctx.readHold = () => ({ by: 'monitor' });

  // Call unattended
  await tick(ctx);

  // Check hold was cleared
  const stateAfter = JSON.parse(readFileSync(join(home, 'state', 'monitor', 'state.json'), 'utf8'));
  assert.equal(stateAfter.hold, null, 'hold should be cleared');
  assert.equal(ctx.holdCleared, true, 'clearHold should be called');
});

test('unattended: clearHold never called for foreign hold', async () => {
  const home = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const cfg = { monitor: { holdClearMin: 10, unattendedAction: 'hold' } };

  const ctx = makeCtx(home, makeUnattendedProbes(), cfg);
  ctx.repos = [];
  ctx.clearHold = () => { throw new Error('clearHold should not be called'); };

  // Create an old act alert
  const alertsPath = join(home, 'state', 'monitor', 'alerts.jsonl');
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  const oldAlert = {
    id: 'abc123',
    ts: now() - 2 * 60 * 1000,
    sev: 'act',
    key: 'test-key',
    title: 'Test Alert',
    evidence: [],
    options: [],
  };
  writeFileSync(alertsPath, JSON.stringify(oldAlert) + '\n');

  const state = {
    busyMs: 0,
    lastCheckAt: now(),
    lastModelAt: now(),
    model: { day: '', n: 0 },
    base: {},
    hold: {
      alertId: 'abc123',
      key: 'test-key',
      at: now() - 2 * 60 * 1000,
      freeSince: now() - 11 * 60 * 1000,
    },
    crowdSince: 0,
    restarts: [],
    lastServerPid: null,
  };
  mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
  writeFileSync(join(home, 'state', 'monitor', 'state.json'), JSON.stringify(state));

  // Set readHold to return by: 'foreign'
  ctx.readHold = () => ({ by: 'foreign' });

  // Call unattended - should not throw
  await tick(ctx);

  // Check hold was NOT cleared (should remain)
  const stateAfter = JSON.parse(readFileSync(join(home, 'state', 'monitor', 'state.json'), 'utf8'));
  assert.ok(stateAfter.hold, 'hold should remain for foreign hold');
});

test('unattended: policy none releases a hold the monitor set earlier, never a foreign one', async () => {
  for (const by of ['monitor', 'foreign']) {
    const home = mkdtempSync(join(tmpdir(), 'monitor-test-'));
    const ctx = makeCtx(home, makeUnattendedProbes(), { monitor: { unattendedAction: 'none' } });
    ctx.repos = [];
    ctx.holdCleared = false;
    ctx.clearHold = () => { ctx.holdCleared = true; };
    ctx.readHold = () => ({ by });
    mkdirSync(join(home, 'state', 'monitor'), { recursive: true });
    writeFileSync(join(home, 'state', 'monitor', 'state.json'), JSON.stringify({ busyMs: 0, lastCheckAt: now(), lastModelAt: now(), model: { day: '', n: 0 }, base: {}, hold: { alertId: 'cc1', key: 'throttle', at: now(), freeSince: null }, crowdSince: 0, restarts: [], lastServerPid: null }));
    await tick(ctx);
    assert.equal(ctx.holdCleared, by === 'monitor', `clearHold for ${by}`);
  }
});
