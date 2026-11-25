// lc wait with a bare wave name: resolves a unique .lc/<job>/<name>, errors fast when missing or ambiguous
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lc.mjs');
const run = (cwd, ...a) => spawnSync(process.execPath, [LC, 'wait', ...a, '--settle', '--max', '3'], { cwd, encoding: 'utf8', timeout: 30000 });

test('lc wait <bare name> never falls back to the repo root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-waitname-'));
  try {
    fs.mkdirSync(path.join(tmp, '.git'));
    fs.writeFileSync(path.join(tmp, 'README.md'), '# not a task\n');
    for (const j of ['j1', 'j2']) { fs.mkdirSync(path.join(tmp, '.lc', j, 'wa'), { recursive: true }); fs.writeFileSync(path.join(tmp, '.lc', j, 'wa', '01-t.md'), 'task'); }
    fs.mkdirSync(path.join(tmp, '.lc', 'j1', 'wb'), { recursive: true }); fs.writeFileSync(path.join(tmp, '.lc', 'j1', 'wb', '01-t.md'), 'task');
    const t0 = Date.now();
    let r = run(tmp, 'nope'); assert.match(r.stdout, /WAIT ERROR: no wave folder "nope"/); assert.equal(r.status, 1);
    r = run(tmp, 'wa'); assert.match(r.stdout, /ambiguous.*\.lc\/j1\/wa.*\.lc\/j2\/wa/);
    r = run(tmp, 'wb'); assert.doesNotMatch(r.stdout, /no wave folder|ambiguous|tmp|lc-waitname/i); assert.match(r.stdout, /not started|wb/);
    assert.ok(Date.now() - t0 < 25000);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
