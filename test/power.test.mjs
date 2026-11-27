// Idle watcher decisions: keep awake while working, stop the model after the idle window, sleep only when nothing
// at all is running (lc tasks, Claude chats, shells under Claude, any VM, user input, CPU, other wake requests).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as pw from '../bin/power.mjs';

const O = pw.POWER_DEFAULTS, M = 60000, now = 1e12;
const idle = (over = {}) => ({ now, serverUp: false, tasks: 0, lastTaskAt: now - 60 * M, lastChatAt: now - 60 * M, claudeShells: 0,
  lastCpuBusyAt: now - 60 * M, userIdleMin: 60, vmsRunning: 0, lcVmsRunning: 0, ...over });

test('everything idle -> sleep; nothing held awake', () => {
  const d = pw.decide(idle(), O);
  assert.equal(d.sleep, true, d.blockers.join());
  assert.equal(d.holdAwake, false);
});

test('each kind of activity blocks sleep', () => {
  for (const [over, re] of [
    [{ tasks: 2 }, /lc task/], [{ lastTaskAt: now - 20 * M }, /LC work active/], [{ lastChatAt: now - 5 * M }, /Claude chat/], [{ claudeShells: 1 }, /shell/],
    [{ lastCpuBusyAt: now - 3 * M }, /CPU/], [{ userIdleMin: 2 }, /user input/], [{ vmsRunning: 1 }, /VM/],
    [{ vmsRunning: null }, /VMs not checked/],
  ]) {
    const d = pw.decide(idle(over), O);
    assert.equal(d.sleep, false, JSON.stringify(over));
    assert.match(d.blockers.join(';'), re);
  }
  assert.equal(pw.decide(idle(), { ...O, sleepWhenIdle: false }).sleep, false);
});

test('work holds Windows awake (tasks, chats, Claude shells)', () => {
  for (const over of [{ tasks: 1 }, { lastChatAt: now - M }, { claudeShells: 1 }]) assert.equal(pw.decide(idle(over), O).holdAwake, true);
  assert.equal(pw.decide(idle({ tasks: 1 }), { ...O, keepAwakeWhileWorking: false }).holdAwake, false);
});

test('model stops after 30 min without lc tasks, even while chats go on; VMs only when everything is quiet', () => {
  let d = pw.decide(idle({ serverUp: true, lastTaskAt: now - 31 * M, lastChatAt: now - M, lcVmsRunning: 1, vmsRunning: 1 }), O);
  assert.equal(d.stopServer, true); assert.equal(d.stopLcVms, false, 'a chat may still be using its VM'); assert.equal(d.sleep, false);
  d = pw.decide(idle({ serverUp: true, lastTaskAt: now - 10 * M }), O);
  assert.equal(d.stopServer, false); assert.match(d.blockers.join(), /local model in use/);
  d = pw.decide(idle({ serverUp: true, lcVmsRunning: 1, vmsRunning: 1 }), O);
  assert.deepEqual([d.stopServer, d.stopLcVms, d.sleep], [true, true, true], 'idle lc VM is turned off, then the PC sleeps');
  d = pw.decide(idle({ lcVmsRunning: 1, vmsRunning: 2 }), O);
  assert.equal(d.sleep, false, 'a VM lc did not create keeps the PC awake');
});

test('shells under Claude: tool shells always count, MCP helpers are ignored', () => {
  const j = JSON.stringify({ kids: [
    { pid: 1, name: 'bash.exe', cmd: 'bash.exe -c "source /c/x/.claude/shell-snapshots/s.sh && echo npx"' },
    { pid: 2, name: 'cmd.exe', cmd: 'cmd.exe /d /s /c ""C:\WINDOWS\System32\chcp.com" 65001 >nul & powershell ..."' },
    { pid: 3, name: 'cmd.exe', cmd: 'cmd.exe /c npx -y some-mcp-server' },
    { pid: 4, name: 'node.exe', cmd: 'node build.js' }] });
  assert.deepEqual(pw.workingShells(j, O.ignoreShellPattern).map(k => k.pid), [1, 2, 4]);
  assert.deepEqual(pw.workingShells(JSON.stringify({ kids: { pid: 9, name: 'bash.exe', cmd: 'x' } }), '').map(k => k.pid), [9], 'single object from ConvertTo-Json');
  assert.equal(pw.workingShells('garbage', ''), null);
});

test('helper script: power request, input idle, sleep (not hibernate)', () => {
  assert.match(pw.HELPER_PS, /SetThreadExecutionState\(0x80000001u\)/);
  assert.match(pw.HELPER_PS, /GetLastInputInfo/);
  assert.match(pw.SLEEP_PS, /SetSuspendState\(\$false, \$false, \$false\)/, 'sleep, not hibernate');
  assert.doesNotMatch(pw.HELPER_PS, /SetSuspendState\(/, 'only the detached one-shot sleeps, after the watcher exited');
});

test('sleep hand-off runs through a detached node relay (a detached PowerShell has no console and dies)', () => {
  const js = pw.sleepRelayJs('C:\lc\logs\watch.log');
  assert.doesNotThrow(() => new Function('require', js));
  assert.match(js, /SetSuspendState/);
  assert.match(js, /sleep one-shot/);
  assert.match(pw.SLEEP_PS, /Start-Sleep -Seconds 30[\s\S]*IdleMs\(\) -lt 29000[\s\S]*SetSuspendState/, 'waits, then cancels on input');
});

test('a busy GPU blocks sleep like CPU; an unreadable GPU never does', () => {
  const busy = pw.decide(idle({ lastGpuBusyAt: now - 5 * M }), O);
  assert.equal(busy.sleep, false);
  assert.ok(busy.blockers.some(b => b.startsWith('GPU busy 5 min ago')));
  assert.equal(pw.decide(idle({ lastGpuBusyAt: now - 31 * M }), O).sleep, true);
  assert.equal(pw.decide(idle({ lastGpuBusyAt: null }), O).sleep, true);
  assert.equal(O.gpuBusyPct, 15);
});

test('gpuPercent takes the highest reading across samples and GPUs; null without nvidia-smi', async () => {
  const reads = ['3\n', '41\n7\n', '12\n'];
  let i = 0;
  assert.equal(await pw.gpuPercent({ gapMs: 0, run: async () => reads[i++] }), 41);
  assert.equal(await pw.gpuPercent({ gapMs: 0, run: async () => null }), null);
  assert.equal(await pw.gpuPercent({ samples: 1, gapMs: 0, run: async () => 'garbage' }), null);
});
