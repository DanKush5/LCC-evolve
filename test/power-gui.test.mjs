// Watcher decisions around the dashboard: a passive GUI viewer is not activity; real activity keeps its protection.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as pw from '../bin/power.mjs';

const O = pw.POWER_DEFAULTS, M = 60000, now = 1e12;
const idle = (over = {}) => ({ now, serverUp: false, tasks: 0, lastTaskAt: now - 60 * M, lastChatAt: now - 60 * M, claudeShells: 0,
  lastCpuBusyAt: now - 60 * M, lastGpuBusyAt: now - 60 * M, userIdleMin: 60, vmsRunning: 0, lcVmsRunning: 0, leasedVms: 0, ...over });

test('a foreground GUI left open (no input, no lease, quiet CPU/GPU) leaves the PC idle: it sleeps', () => {
  // the GUI only reads status; it contributes none of the decide() inputs, so this is the idle state after 30+ min
  const d = pw.decide(idle({ userIdleMin: 31 }), O);
  assert.equal(d.sleep, true, d.blockers.join());
  assert.equal(d.holdAwake, false);
});

test('the dashboard code takes no admission lease and no wake lock', () => {
  for (const f of ['gui', 'gui-activity', 'gui-activity-records', 'gui-fleet', 'gui-http', 'gui-lib', 'gui-validate', 'host-samples']) {
    const src = fs.readFileSync(new URL(`../bin/${f}.mjs`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\b(beginWork|withWork|startHelper|SetThreadExecutionState)\b/, f);
  }
});

test('genuine input, an active lc unit, a leased VM and other CPU/GPU work each keep their protection with the GUI open', () => {
  for (const [over, re] of [
    [{ userIdleMin: 4 }, /user input/],
    [{ tasks: 1 }, /lc task/],
    [{ lastCpuBusyAt: now - 10 * M }, /CPU busy/],
    [{ lastGpuBusyAt: now - 10 * M }, /GPU busy/],
    [{ vmsRunning: 1, lcVmsRunning: 1, leasedVms: 1 }, /VM/],
  ]) {
    const d = pw.decide(idle(over), O);
    assert.equal(d.sleep, false, JSON.stringify(over));
    assert.match(d.blockers.join(';'), re);
  }
});

test('a leased lc VM is never stopped under its lead, an unleased idle one is', () => {
  const leased = pw.decide(idle({ vmsRunning: 1, lcVmsRunning: 1, leasedVms: 1 }), O);
  assert.equal(leased.stopLcVms, false);
  assert.match(leased.why.join(), /lease/);
  assert.equal(pw.decide(idle({ vmsRunning: 1, lcVmsRunning: 1, leasedVms: 0 }), O).stopLcVms, true);
});

test('the sleep idle window is clamped to at least 30 minutes and no schedule powers the PC off', () => {
  assert.equal(pw.powerOpts({ power: { sleepIdleMin: 1 } }).sleepIdleMin, 30);
  assert.equal(pw.decide(idle({ userIdleMin: 29 }), pw.powerOpts({ power: { sleepIdleMin: 1 } })).sleep, false);
  assert.doesNotMatch(pw.SLEEP_PS, /Stop-Computer|shutdown|Restart-Computer|SetSuspendState\(\$true/i);
});
