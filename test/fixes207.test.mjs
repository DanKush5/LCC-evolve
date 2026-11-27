// brief 207: INTENT.md is not a task; NOTHING TO CHANGE shows as NOOP in plain results; lc wait bare names are session-aware
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ws from '../bin/waitstate.mjs';

const LC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lc.mjs');
const run = (cwd, ...a) => spawnSync(process.execPath, [LC, 'wait', ...a, '--settle', '--max', '3'], { cwd, encoding: 'utf8', timeout: 30000 });

test('waveTasks ignores INTENT.md and STEERING.md', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-t207-'));
  try {
    for (const f of ['01-a.md', 'INTENT.md', 'STEERING.md', '01-a.out.md']) fs.writeFileSync(path.join(d, f), 'x');
    assert.deepEqual(ws.waveTasks(d).top.map(f => path.basename(f)), ['01-a.md']);
    assert.equal(ws.waveState(d).total, 1);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('effStatus: NO_EDITS + noop is NOOP; others unchanged', () => {
  assert.equal(ws.effStatus({ status: 'NO_EDITS', noop: true }), 'NOOP');
  assert.equal(ws.effStatus({ status: 'NO_EDITS' }), 'NO_EDITS');
  assert.equal(ws.effStatus({ status: 'OK', noop: true }), 'OK');
});

test('lc wait <bare name> prefers the caller session, else lists full paths', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-t207w-'));
  try {
    fs.mkdirSync(path.join(tmp, '.git'));
    for (const j of ['j1', 'j2']) { fs.mkdirSync(path.join(tmp, '.lc', j, 'wa'), { recursive: true }); fs.writeFileSync(path.join(tmp, '.lc', j, 'wa', '01-t.md'), 'task'); }
    let r = run(tmp, 'wa'); assert.match(r.stdout, /ambiguous.*full path.*\.lc\/j1\/wa.*\.lc\/j2\/wa/);
    r = run(path.join(tmp, '.lc', 'j2'), 'wa'); assert.doesNotMatch(r.stdout, /ambiguous/);
    r = run(tmp, 'wa', '--session', 'j1'); assert.doesNotMatch(r.stdout, /ambiguous/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
