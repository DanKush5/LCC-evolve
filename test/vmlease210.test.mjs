// brief 210: leases survive start/prep/auto-start; lease-missing ERROR names the fix; lc wait counts ERROR/dead tasks as done; vm release alias
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as vmm from '../vm/vm.mjs';
import * as ws from '../bin/waitstate.mjs';

const LC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lc.mjs');
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('keepLease puts back a lease that vanished during start/prep, never invents one', () => {
  const home = tmp('lc-t210-');
  try {
    vmm.writeLeases(home, { 'lc-a': { agent: 'x', since: new Date().toISOString() } });
    const back = vmm.keepLease(home, 'lc-a');
    vmm.writeLeases(home, {}); // something dropped it
    back();
    assert.equal(vmm.leaseOk(home, 'lc-a', 'x'), true);
    const none = vmm.keepLease(home, 'lc-b');
    none();
    assert.equal(vmm.readLeases(home)['lc-b'], undefined);
    // an explicit close is not undone when it happens before keepLease was armed
    vmm.writeLeases(home, {});
    vmm.keepLease(home, 'lc-a')();
    assert.equal(vmm.readLeases(home)['lc-a'], undefined);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('lease-missing refusal names the exact lc vm open command', () => {
  const src = fs.readFileSync(path.join(path.dirname(LC), 'lc.mjs'), 'utf8');
  assert.match(src, /must run "lc vm open \$\{name\} --agent \$\{agent\}" first/);
  assert.match(src, /vmm\.keepLease\(HOME, vm\)/, 'ensureVmRunning keeps the lease');
});

test('wait: ERROR results count as finished; tasks that died without a result are stale-done', () => {
  const d = tmp('lc-t210w-');
  try {
    for (const n of ['01-a', '02-b']) fs.writeFileSync(path.join(d, n + '.md'), 'x');
    fs.writeFileSync(path.join(d, '01-a.result.json'), JSON.stringify({ status: 'ERROR', error: 'VM lc-x is not leased' }));
    const now = Date.now();
    assert.equal(ws.waveState(d, { now }).done, false, 'a recent missing result is still waited for');
    const st = ws.waveState(d, { now: now + 400e3 });
    assert.equal(st.done, true);
    assert.equal(st.stale, true);
    fs.writeFileSync(path.join(d, '02-b.result.json'), JSON.stringify({ status: 'ERROR' }));
    assert.equal(ws.waveState(d, { now }).done, true);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('lc vm release is an alias of close', () => {
  const r = spawnSync(process.execPath, [LC, 'vm', 'release', 'lc-nosuch210'], { encoding: 'utf8', timeout: 30000 });
  assert.match(r.stdout, /lc-nosuch210 lease released/);
});
