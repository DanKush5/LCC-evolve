// QA tooling fixes 2026-11-26: leased VMs survive the idle watcher; lc wait <task file> waits on that task only; browser budget default 120.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as pw from '../bin/power.mjs';
import * as bt from '../bin/browsertools.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const M = 60000, now = 1e12;
const idle = (over = {}) => ({ now, serverUp: false, tasks: 0, lastTaskAt: now - 60 * M, lastChatAt: now - 60 * M, claudeShells: 0, lastCpuBusyAt: now - 60 * M, userIdleMin: 60, vmsRunning: 1, lcVmsRunning: 1, ...over });

test('idle watcher stops lc VMs without a lease but keeps leased ones', () => {
  assert.equal(pw.decide(idle({ leasedVms: 0 }), pw.POWER_DEFAULTS).stopLcVms, true);
  const d = pw.decide(idle({ leasedVms: 1 }), pw.POWER_DEFAULTS);
  assert.equal(d.stopLcVms, false);
  assert.equal(d.sleep, false);
});

test('lc.mjs auto-starts the VM for browser build tasks and names the fix on copy failure', () => {
  const src = fs.readFileSync(path.join(BIN, 'lc.mjs'), 'utf8');
  assert.match(src, /if \(meta\.build\) \{\n\s+await ensureVmRunning\(name\)/);
  assert.match(src, /could not copy the source into the VM: \$\{c\.err\} \(if \$\{name\} is Off: lc vm start/);
});

test('lc wait <single task file> waits for that task only', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-waitone-'));
  try {
    fs.mkdirSync(path.join(tmp, '.git'));
    const w = path.join(tmp, '.lc', 'j', 'w1'); fs.mkdirSync(w, { recursive: true });
    for (const n of ['01-a', '02-b']) fs.writeFileSync(path.join(w, n + '.md'), 'task');
    fs.writeFileSync(path.join(w, '.lc-run.json'), JSON.stringify({ pid: 1, done: false }));
    fs.writeFileSync(path.join(w, '01-a.result.json'), JSON.stringify({ status: 'OK' }));
    const r = spawnSync(process.execPath, [path.join(BIN, 'lc.mjs'), 'wait', path.join(w, '01-a.md'), '--max', '5'], { cwd: tmp, encoding: 'utf8', timeout: 30000 });
    assert.match(r.stdout, /WAIT DONE: 01-a: OK/);
    assert.doesNotMatch(r.stdout, /\d+\/\d+ done/);
    const r2 = spawnSync(process.execPath, [path.join(BIN, 'lc.mjs'), 'wait', path.join(w, '02-b.md'), '--max', '3'], { cwd: tmp, encoding: 'utf8', timeout: 30000 });
    assert.match(r2.stdout, /WAIT TIMEOUT.*02-b: waiting for this task's result/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('browser tool budget default is 120 (config key browser.maxToolCalls)', () => {
  assert.equal(bt.BROWSER_DEFAULTS.maxToolCalls, 120);
});
