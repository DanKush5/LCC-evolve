// Monitor checks tests: test all 19 finding keys against bin/monitor-checks.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as mc from '../bin/monitor-checks.mjs';

const O = mc.MONITOR_DEFAULTS;

// Helper to create snapshot with specific fields
const snap = (over = {}) => ({ now: 1e12, ...over });

// Test: empty snap -> no findings
test('empty snap -> no findings', () => {
  const findings = mc.runChecks(snap(), O);
  assert.equal(findings.length, 0);
});

// =============================================================================
// gpu-low: tasksRunning >= 2 and gpuUtilPct < o.gpuLowPct, or < o.gpuLowFracOfCalib * calibUtilPct -> watch
// =============================================================================
test('gpu-low fires when tasksRunning >= 2 and gpuUtilPct < threshold', () => {
  const s = snap({ tasksRunning: 3, gpuUtilPct: 20 });
  const findings = mc.runChecks(s, O);
  const gpuLow = findings.find(f => f.key === 'gpu-low');
  assert.ok(gpuLow, 'gpu-low finding present');
  assert.equal(gpuLow.sev, 'watch');
  assert.ok(gpuLow.title.includes('GPU utilization low'));
  assert.ok(gpuLow.title.includes('while tasks running'));
});

test('gpu-low fires when below fraction of calibUtilPct', () => {
  const s = snap({ tasksRunning: 2, gpuUtilPct: 15, calibUtilPct: 40 });
  const findings = mc.runChecks(s, O);
  const gpuLow = findings.find(f => f.key === 'gpu-low');
  assert.ok(gpuLow, 'gpu-low finding present');
  assert.equal(gpuLow.sev, 'watch');
  assert.ok(gpuLow.evidence.some(e => e.includes('calibUtilPct')));
});

test('gpu-low does NOT fire when tasksRunning < 2', () => {
  const s = snap({ tasksRunning: 1, gpuUtilPct: 10 });
  const findings = mc.runChecks(s, O);
  const gpuLow = findings.find(f => f.key === 'gpu-low');
  assert.equal(gpuLow, undefined, 'gpu-low not present');
});

test('gpu-low does NOT fire when gpuUtilPct >= threshold', () => {
  const s = snap({ tasksRunning: 3, gpuUtilPct: 35 });
  const findings = mc.runChecks(s, O);
  const gpuLow = findings.find(f => f.key === 'gpu-low');
  assert.equal(gpuLow, undefined, 'gpu-low not present');
});

test('gpu-low fires when gpuUtilPct is just below threshold', () => {
  const s = snap({ tasksRunning: 3, gpuUtilPct: 29 });
  const findings = mc.runChecks(s, O);
  const gpuLow = findings.find(f => f.key === 'gpu-low');
  assert.ok(gpuLow, 'gpu-low fires when gpuUtilPct < threshold');
  assert.equal(gpuLow.sev, 'watch');
  assert.ok(gpuLow.title.includes('GPU utilization low'));
  assert.ok(gpuLow.title.includes('while tasks running'));
});

// =============================================================================
// vram-high: vramUsedMB / vramTotalMB * 100 > o.vramPct -> watch
// =============================================================================
const OV = { ...O, vramPct: 95 }; // vram-high is off by default; these tests turn it on explicitly

test('vram-high is OFF by default (no VRAM cap; spill is vram-crowding)', () => {
  const s = snap({ vramUsedMB: 19900, vramTotalMB: 20000 });
  assert.equal(mc.runChecks(s, O).find(f => f.key === 'vram-high'), undefined);
});

test('monitorOpts: vramPct ignores limits.maxVramPct; cfg.monitor.vramPct turns it on', () => {
  assert.equal(mc.monitorOpts({ limits: { maxVramPct: 85 } }).vramPct, null);
  assert.equal(mc.monitorOpts({ limits: { maxVramPct: 85 }, monitor: { vramPct: 97 } }).vramPct, 97);
});

test('vram-high fires when vram usage exceeds threshold', () => {
  const s = snap({ vramUsedMB: 19501, vramTotalMB: 20000 });
  const findings = mc.runChecks(s, OV);
  const vramHigh = findings.find(f => f.key === 'vram-high');
  assert.ok(vramHigh, 'vram-high finding present');
  assert.equal(vramHigh.sev, 'watch');
  assert.ok(vramHigh.evidence.some(e => e.includes('vramPct')));
});

test('vram-high does NOT fire when vram usage <= threshold', () => {
  const s = snap({ vramUsedMB: 19000, vramTotalMB: 20000 });
  const findings = mc.runChecks(s, OV);
  const vramHigh = findings.find(f => f.key === 'vram-high');
  assert.equal(vramHigh, undefined, 'vram-high not present');
});

test('vram-high does NOT fire when vramTotalMB is 0', () => {
  const s = snap({ vramUsedMB: 20000, vramTotalMB: 0 });
  const findings = mc.runChecks(s, O);
  const vramHigh = findings.find(f => f.key === 'vram-high');
  assert.equal(vramHigh, undefined, 'vram-high not present with zero total');
});

// =============================================================================
// vram-crowding: vram used pct >= o.crowdVramPct AND decodeTps != null AND calibTps > 0 AND decodeTps < o.crowdTpsFrac * calibTps -> act
// =============================================================================
test('vram-crowding fires when all conditions met', () => {
  const s = snap({
    vramUsedMB: 19400,
    vramTotalMB: 20000,
    decodeTps: 100,
    calibTps: 300,
    vramProcs: [
      { name: 'python', pid: 1234, mb: 8000 },
      { name: 'llama', pid: 5678, mb: 6000 },
    ],
  });
  const findings = mc.runChecks(s, O);
  const crowding = findings.find(f => f.key === 'vram-crowding');
  assert.ok(crowding, 'vram-crowding finding present');
  assert.equal(crowding.sev, 'act');
  assert.ok(crowding.title.includes('VRAM crowding'));
  assert.ok(crowding.title.includes('decode slowdown'));
  assert.ok(crowding.options, 'options present');
});

test('vram-crowding requires BOTH high VRAM and low tps', () => {
  const s = snap({
    vramUsedMB: 19400,
    vramTotalMB: 20000,
    decodeTps: 400, // not below threshold
    calibTps: 300,
  });
  const findings = mc.runChecks(s, O);
  const crowding = findings.find(f => f.key === 'vram-crowding');
  assert.equal(crowding, undefined, 'vram-crowding not present when tps not low');
});

test('vram-crowding does NOT fire when decodeTps is null', () => {
  const s = snap({
    vramUsedMB: 19400,
    vramTotalMB: 20000,
    decodeTps: null,
    calibTps: 300,
  });
  const findings = mc.runChecks(s, O);
  const crowding = findings.find(f => f.key === 'vram-crowding');
  assert.equal(crowding, undefined, 'vram-crowding not present without decodeTps');
});

test('vram-crowding does NOT fire when calibTps is 0', () => {
  const s = snap({
    vramUsedMB: 19400,
    vramTotalMB: 20000,
    decodeTps: 100,
    calibTps: 0,
  });
  const findings = mc.runChecks(s, O);
  const crowding = findings.find(f => f.key === 'vram-crowding');
  assert.equal(crowding, undefined, 'vram-crowding not present with calibTps=0');
});

test('vram-crowding does NOT fire when vram usage below crowdVramPct', () => {
  const s = snap({
    vramUsedMB: 19000,
    vramTotalMB: 20000,
    decodeTps: 100,
    calibTps: 300,
  });
  const findings = mc.runChecks(s, O);
  const crowding = findings.find(f => f.key === 'vram-crowding');
  assert.equal(crowding, undefined, 'vram-crowding not present with low vram');
});

// =============================================================================
// throttle: throttle array intersects o.throttleReasons -> act
// =============================================================================
test('throttle fires when throttle reasons intersect policy', () => {
  const s = snap({ throttle: ['sw_power_cap', 'hw_slowdown'] });
  const findings = mc.runChecks(s, O);
  const throttle = findings.find(f => f.key === 'throttle');
  assert.ok(throttle, 'throttle finding present');
  assert.equal(throttle.sev, 'act');
  assert.ok(throttle.title.includes('Server throttled'));
  assert.ok(throttle.options, 'options present');
});

test('throttle: sw_power_cap alone (normal full-load power limit) does NOT fire', () => {
  assert.equal(mc.runChecks(snap({ throttle: ['sw_power_cap'], decodeTps: 70, calibTps: 71 }), O).find(f => f.key === 'throttle'), undefined);
  assert.equal(mc.runChecks(snap({ throttle: ['sw_power_cap'] }), O).find(f => f.key === 'throttle'), undefined);
});

test('throttle: sw_power_cap with a decode collapse fires act', () => {
  const t = mc.runChecks(snap({ throttle: ['sw_power_cap'], decodeTps: 20, calibTps: 71 }), O).find(f => f.key === 'throttle');
  assert.ok(t, 'throttle finding present');
  assert.equal(t.sev, 'act');
  assert.ok(t.evidence.some(e => e.includes('decodeTps')));
});

test('throttle does NOT fire when no matching reasons', () => {
  const s = snap({ throttle: ['unknown_reason'] });
  const findings = mc.runChecks(s, O);
  const throttle = findings.find(f => f.key === 'throttle');
  assert.equal(throttle, undefined, 'throttle not present');
});

test('throttle does NOT fire when throttle is empty', () => {
  const s = snap({ throttle: [] });
  const findings = mc.runChecks(s, O);
  const throttle = findings.find(f => f.key === 'throttle');
  assert.equal(throttle, undefined, 'throttle not present');
});

// =============================================================================
// server-restarts: serverRestarts > o.restartsMax -> act
// =============================================================================
test('server-restarts fires when restarts exceed max', () => {
  const s = snap({ serverRestarts: 3 });
  const findings = mc.runChecks(s, O);
  const restarts = findings.find(f => f.key === 'server-restarts');
  assert.ok(restarts, 'server-restarts finding present');
  assert.equal(restarts.sev, 'act');
  assert.ok(restarts.title.includes('crash loop'));
});

test('server-restarts does NOT fire when restarts <= max', () => {
  const s = snap({ serverRestarts: 2 });
  const findings = mc.runChecks(s, O);
  const restarts = findings.find(f => f.key === 'server-restarts');
  assert.equal(restarts, undefined, 'server-restarts not present');
});

test('server-restarts does NOT fire when serverRestarts is null', () => {
  const s = snap({ serverRestarts: null });
  const findings = mc.runChecks(s, O);
  const restarts = findings.find(f => f.key === 'server-restarts');
  assert.equal(restarts, undefined, 'server-restarts not present');
});

// =============================================================================
// server-down: serverUp === false and tasksQueued > 0 -> act
// =============================================================================
test('server-down fires when server down with queued tasks', () => {
  const s = snap({ serverUp: false, tasksQueued: 5 });
  const findings = mc.runChecks(s, O);
  const down = findings.find(f => f.key === 'server-down');
  assert.ok(down, 'server-down finding present');
  assert.equal(down.sev, 'act');
  assert.ok(down.title.includes('Server down'));
  assert.ok(down.options, 'options present');
});

test('server-down does NOT fire when serverUp is true', () => {
  const s = snap({ serverUp: true, tasksQueued: 5 });
  const findings = mc.runChecks(s, O);
  const down = findings.find(f => f.key === 'server-down');
  assert.equal(down, undefined, 'server-down not present');
});

test('server-down does NOT fire when tasksQueued is 0', () => {
  const s = snap({ serverUp: false, tasksQueued: 0 });
  const findings = mc.runChecks(s, O);
  const down = findings.find(f => f.key === 'server-down');
  assert.equal(down, undefined, 'server-down not present');
});

test('server-down does NOT fire when tasksQueued is null', () => {
  const s = snap({ serverUp: false, tasksQueued: null });
  const findings = mc.runChecks(s, O);
  const down = findings.find(f => f.key === 'server-down');
  assert.equal(down, undefined, 'server-down not present');
});

// =============================================================================
// drift: driftMsg truthy -> watch
// =============================================================================
test('drift fires when driftMsg is present', () => {
  const s = snap({ driftMsg: 'Model drift detected' });
  const findings = mc.runChecks(s, O);
  const drift = findings.find(f => f.key === 'drift');
  assert.ok(drift, 'drift finding present');
  assert.equal(drift.sev, 'watch');
  assert.ok(drift.title.includes('Drift'));
});

test('drift does NOT fire when driftMsg is empty', () => {
  const s = snap({ driftMsg: '' });
  const findings = mc.runChecks(s, O);
  const drift = findings.find(f => f.key === 'drift');
  assert.equal(drift, undefined, 'drift not present');
});

// =============================================================================
// kv-admission: kvAdmissionFailures >= o.kvAdmissionMax -> watch
// =============================================================================
test('kv-admission fires when failures >= max', () => {
  const s = snap({ kvAdmissionFailures: 1 });
  const findings = mc.runChecks(s, O);
  const kv = findings.find(f => f.key === 'kv-admission');
  assert.ok(kv, 'kv-admission finding present');
  assert.equal(kv.sev, 'watch');
});

test('kv-admission does NOT fire when failures < max', () => {
  const s = snap({ kvAdmissionFailures: 0 });
  const findings = mc.runChecks(s, O);
  const kv = findings.find(f => f.key === 'kv-admission');
  assert.equal(kv, undefined, 'kv-admission not present');
});

test('kv-admission does NOT fire when failures is null', () => {
  const s = snap({ kvAdmissionFailures: null });
  const findings = mc.runChecks(s, O);
  const kv = findings.find(f => f.key === 'kv-admission');
  assert.equal(kv, undefined, 'kv-admission not present');
});

// =============================================================================
// ctx-exceeded: ctxExceeded > o.ctxExceededMax -> watch
// =============================================================================
test('ctx-exceeded fires when exceeded > max', () => {
  const s = snap({ ctxExceeded: 4 });
  const findings = mc.runChecks(s, O);
  const ctx = findings.find(f => f.key === 'ctx-exceeded');
  assert.ok(ctx, 'ctx-exceeded finding present');
  assert.equal(ctx.sev, 'watch');
});

test('ctx-exceeded does NOT fire when exceeded <= max', () => {
  const s = snap({ ctxExceeded: 3 });
  const findings = mc.runChecks(s, O);
  const ctx = findings.find(f => f.key === 'ctx-exceeded');
  assert.equal(ctx, undefined, 'ctx-exceeded not present');
});

test('ctx-exceeded does NOT fire when exceeded is null', () => {
  const s = snap({ ctxExceeded: null });
  const findings = mc.runChecks(s, O);
  const ctx = findings.find(f => f.key === 'ctx-exceeded');
  assert.equal(ctx, undefined, 'ctx-exceeded not present');
});

// =============================================================================
// task-errors: taskStats total >= 4, errPct >= o.errRatePct AND >= o.rateBaselineFactor * base.errPct -> watch
// =============================================================================
test('task-errors fires when error rate high and above baseline', () => {
  const s = snap({
    taskStats: { total: 10, error: 3, timeout: 0, truncated: 0, noEdits: 0 },
  });
  const findings = mc.runChecks(s, { ...O, rateBaselineFactor: 2 }, { taskRates: { errPct: 10 } });
  const err = findings.find(f => f.key === 'task-errors');
  assert.ok(err, 'task-errors finding present');
  assert.equal(err.sev, 'watch');
});

test('task-errors does NOT fire when error rate below threshold', () => {
  const s = snap({
    taskStats: { total: 10, error: 1, timeout: 0, truncated: 0, noEdits: 0 },
  });
  const findings = mc.runChecks(s, O, { taskRates: { errPct: 0 } });
  const err = findings.find(f => f.key === 'task-errors');
  assert.equal(err, undefined, 'task-errors not present');
});

test('task-errors does NOT fire when total < 4', () => {
  const s = snap({
    taskStats: { total: 3, error: 3, timeout: 0, truncated: 0, noEdits: 0 },
  });
  const findings = mc.runChecks(s, O, { taskRates: { errPct: 0 } });
  const err = findings.find(f => f.key === 'task-errors');
  assert.equal(err, undefined, 'task-errors not present with low total');
});

test('task-errors considers timeout and truncated in error count', () => {
  const s = snap({
    taskStats: { total: 10, error: 0, timeout: 2, truncated: 1, noEdits: 0 },
  });
  const findings = mc.runChecks(s, { ...O, errRatePct: 30 }, { taskRates: { errPct: 10 } });
  const err = findings.find(f => f.key === 'task-errors');
  assert.ok(err, 'task-errors finding present with timeout+truncated');
});

// =============================================================================
// task-noedits: same pattern as task-errors but for noEdits -> watch
// =============================================================================
test('task-noedits fires when no-edits rate high and above baseline', () => {
  const s = snap({
    taskStats: { total: 10, error: 0, timeout: 0, truncated: 0, noEdits: 3 },
  });
  const findings = mc.runChecks(s, { ...O, noEditsRatePct: 30 }, { taskRates: { noEditsPct: 10 } });
  const noedits = findings.find(f => f.key === 'task-noedits');
  assert.ok(noedits, 'task-noedits finding present');
  assert.equal(noedits.sev, 'watch');
});

test('task-noedits does NOT fire when no-edits rate below threshold', () => {
  const s = snap({
    taskStats: { total: 10, error: 0, timeout: 0, truncated: 0, noEdits: 2 },
  });
  const findings = mc.runChecks(s, O, { taskRates: { noEditsPct: 0 } });
  const noedits = findings.find(f => f.key === 'task-noedits');
  assert.equal(noedits, undefined, 'task-noedits not present');
});

// =============================================================================
// queue-wait: queueWaitMaxMin > o.queueWaitMaxMin -> watch
// =============================================================================
test('queue-wait fires when wait time exceeds max', () => {
  const s = snap({ queueWaitMaxMin: 25 });
  const findings = mc.runChecks(s, O);
  const wait = findings.find(f => f.key === 'queue-wait');
  assert.ok(wait, 'queue-wait finding present');
  assert.equal(wait.sev, 'watch');
});

test('queue-wait does NOT fire when wait time <= max', () => {
  const s = snap({ queueWaitMaxMin: 20 });
  const findings = mc.runChecks(s, O);
  const wait = findings.find(f => f.key === 'queue-wait');
  assert.equal(wait, undefined, 'queue-wait not present');
});

// =============================================================================
// stuck: stuckMin > o.stuckMin -> watch
// =============================================================================
test('stuck fires when stuck time exceeds min', () => {
  const s = snap({ stuckMin: 15 });
  const findings = mc.runChecks(s, O);
  const stuck = findings.find(f => f.key === 'stuck');
  assert.ok(stuck, 'stuck finding present');
  assert.equal(stuck.sev, 'watch');
});

test('stuck does NOT fire when stuck time <= min', () => {
  const s = snap({ stuckMin: 10 });
  const findings = mc.runChecks(s, O);
  const stuck = findings.find(f => f.key === 'stuck');
  assert.equal(stuck, undefined, 'stuck not present');
});

// =============================================================================
// claims: claimsExpired non-empty or claimsOrphaned non-empty -> watch
// =============================================================================
test('claims fires when claimsExpired is non-empty', () => {
  const s = snap({ claimsExpired: ['agent1.json', 'agent2.json'] });
  const findings = mc.runChecks(s, O);
  const claims = findings.find(f => f.key === 'claims');
  assert.ok(claims, 'claims finding present');
  assert.equal(claims.sev, 'watch');
});

test('claims fires when claimsOrphaned is non-empty', () => {
  const s = snap({ claimsOrphaned: ['orphan1.json'] });
  const findings = mc.runChecks(s, O);
  const claims = findings.find(f => f.key === 'claims');
  assert.ok(claims, 'claims finding present');
  assert.equal(claims.sev, 'watch');
});

test('claims does NOT fire when both arrays empty', () => {
  const s = snap({ claimsExpired: [], claimsOrphaned: [] });
  const findings = mc.runChecks(s, O);
  const claims = findings.find(f => f.key === 'claims');
  assert.equal(claims, undefined, 'claims not present');
});

// =============================================================================
// lead-behaviour: chat stats any over thresholds -> watch
// =============================================================================
test('lead-behaviour fires when polling exceeds max', () => {
  const s = snap({ chat: [{ agent: 'alice', polling: 10, sourceReads: 5, handShare: 0.1 }] });
  const findings = mc.runChecks(s, O);
  const lead = findings.find(f => f.key === 'lead-behaviour');
  assert.ok(lead, 'lead-behaviour finding present');
  assert.equal(lead.sev, 'watch');
  assert.ok(lead.title.includes('alice'));
  assert.ok(lead.evidence.some(e => e.includes('polling')));
});

test('lead-behaviour fires when sourceReads exceeds max', () => {
  const s = snap({ chat: [{ agent: 'bob', polling: 5, sourceReads: 15, handShare: 0.1 }] });
  const findings = mc.runChecks(s, O);
  const lead = findings.find(f => f.key === 'lead-behaviour');
  assert.ok(lead, 'lead-behaviour finding present');
  assert.ok(lead.title.includes('bob'));
});

test('lead-behaviour fires when handShare exceeds max', () => {
  const s = snap({ chat: [{ agent: 'charlie', polling: 5, sourceReads: 5, handShare: 0.3 }] });
  const findings = mc.runChecks(s, O);
  const lead = findings.find(f => f.key === 'lead-behaviour');
  assert.ok(lead, 'lead-behaviour finding present');
  assert.ok(lead.title.includes('charlie'));
});

test('lead-behaviour does NOT fire when all stats within limits', () => {
  const s = snap({ chat: [{ agent: 'dave', polling: 5, sourceReads: 5, handShare: 0.2 }] });
  const findings = mc.runChecks(s, O);
  const lead = findings.find(f => f.key === 'lead-behaviour');
  assert.equal(lead, undefined, 'lead-behaviour not present');
});

test('lead-behaviour handles missing stats gracefully', () => {
  const s = snap({ chat: [{ agent: 'eve', polling: 10, sourceReads: null, handShare: null }] });
  const findings = mc.runChecks(s, O);
  const lead = findings.find(f => f.key === 'lead-behaviour');
  assert.ok(lead, 'lead-behaviour finding present');
});

// =============================================================================
// test-failures: testFailures >= o.testFailMax -> watch
// =============================================================================
test('test-failures fires when failures >= max', () => {
  const s = snap({ testFailures: 3 });
  const findings = mc.runChecks(s, O);
  const failures = findings.find(f => f.key === 'test-failures');
  assert.ok(failures, 'test-failures finding present');
  assert.equal(failures.sev, 'watch');
});

test('test-failures does NOT fire when failures < max', () => {
  const s = snap({ testFailures: 2 });
  const findings = mc.runChecks(s, O);
  const failures = findings.find(f => f.key === 'test-failures');
  assert.equal(failures, undefined, 'test-failures not present');
});

// =============================================================================
// allow-violations: outsideAllow non-empty -> watch
// =============================================================================
test('allow-violations fires when outsideAllow is non-empty', () => {
  const s = snap({ outsideAllow: ['task1: file1.txt', 'task2: file2.txt'] });
  const findings = mc.runChecks(s, O);
  const allow = findings.find(f => f.key === 'allow-violations');
  assert.ok(allow, 'allow-violations finding present');
  assert.equal(allow.sev, 'watch');
});

test('allow-violations does NOT fire when outsideAllow is empty', () => {
  const s = snap({ outsideAllow: [] });
  const findings = mc.runChecks(s, O);
  const allow = findings.find(f => f.key === 'allow-violations');
  assert.equal(allow, undefined, 'allow-violations not present');
});

// =============================================================================
// ram: ramPct > o.ramPct -> watch
// =============================================================================
test('ram fires when ram usage exceeds pct', () => {
  const s = snap({ ramPct: 95 });
  const findings = mc.runChecks(s, O);
  const ram = findings.find(f => f.key === 'ram');
  assert.ok(ram, 'ram finding present');
  assert.equal(ram.sev, 'watch');
});

test('ram does NOT fire when ram usage <= pct', () => {
  const s = snap({ ramPct: 90 });
  const findings = mc.runChecks(s, O);
  const ram = findings.find(f => f.key === 'ram');
  assert.equal(ram, undefined, 'ram not present');
});

test('ram does NOT fire when ramPct is null', () => {
  const s = snap({ ramPct: null });
  const findings = mc.runChecks(s, O);
  const ram = findings.find(f => f.key === 'ram');
  assert.equal(ram, undefined, 'ram not present');
});

// =============================================================================
// disk: diskFreeGB < o.diskFreeGB -> watch
// =============================================================================
test('disk fires when free space below threshold', () => {
  const s = snap({ diskFreeGB: 3 });
  const findings = mc.runChecks(s, O);
  const disk = findings.find(f => f.key === 'disk');
  assert.ok(disk, 'disk finding present');
  assert.equal(disk.sev, 'watch');
});

test('disk does NOT fire when free space >= threshold', () => {
  const s = snap({ diskFreeGB: 5 });
  const findings = mc.runChecks(s, O);
  const disk = findings.find(f => f.key === 'disk');
  assert.equal(disk, undefined, 'disk not present');
});

test('disk does NOT fire when diskFreeGB is null', () => {
  const s = snap({ diskFreeGB: null });
  const findings = mc.runChecks(s, O);
  const disk = findings.find(f => f.key === 'disk');
  assert.equal(disk, undefined, 'disk not present');
});

// =============================================================================
// severityRank/worst
// =============================================================================
test('severityRank returns correct values', () => {
  assert.equal(mc.severityRank('ok'), 0);
  assert.equal(mc.severityRank('watch'), 1);
  assert.equal(mc.severityRank('act'), 2);
  assert.equal(mc.severityRank('unknown'), 0);
});

test('worst returns highest severity among findings', () => {
  const findings = [
    { key: 'a', sev: 'watch' },
    { key: 'b', sev: 'watch' },
    { key: 'c', sev: 'act' },
  ];
  assert.equal(mc.worst(findings), 'act');
});

test('worst returns ok for empty findings', () => {
  assert.equal(mc.worst([]), 'ok');
  assert.equal(mc.worst(null), 'ok');
});
