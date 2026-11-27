// Child processes get windowsHide: true by default (Windows focus-stealing console windows).
import test from 'node:test';
import assert from 'node:assert/strict';
import { withHidden } from '../bin/nowindow.mjs';

test('options are added or extended with windowsHide, explicit false is kept', () => {
  assert.deepEqual(withHidden('spawnSync', ['git', ['status']]), ['git', ['status'], { windowsHide: true }]);
  assert.deepEqual(withHidden('spawnSync', ['git', ['status'], { cwd: 'x' }]), ['git', ['status'], { cwd: 'x', windowsHide: true }]);
  assert.deepEqual(withHidden('spawnSync', ['npm run x', { shell: true }]), ['npm run x', { shell: true, windowsHide: true }]);
  assert.deepEqual(withHidden('spawn', ['a', ['b'], { windowsHide: false }]), ['a', ['b'], { windowsHide: false }]);
  const cb = () => {};
  assert.deepEqual(withHidden('exec', ['dir', cb]), ['dir', { windowsHide: true }, cb]);
  assert.deepEqual(withHidden('execSync', ['dir']), ['dir', { windowsHide: true }]);
});
test('patched child_process is visible through ESM named imports', async () => {
  await import('../bin/nowindow.mjs');
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' });
  assert.equal(r.stdout, 'ok');
  if (process.platform === 'win32') assert.equal((await import('node:child_process')).default.__lcWindowsHidden, true);
});

test('withNodeOnPath prepends the node dir once and keeps an existing entry', async () => {
  const { withNodeOnPath } = await import('../bin/nowindow.mjs');
  const path = await import('node:path');
  const exe = path.join(path.resolve('/n'), 'node.exe'), dir = path.dirname(exe), a = path.resolve('/a');
  assert.equal(withNodeOnPath(a, exe, ';'), dir + ';' + a);
  assert.equal(withNodeOnPath(a + ';' + dir.toUpperCase() + path.sep, exe, ';'), a + ';' + dir.toUpperCase() + path.sep);
  assert.equal(withNodeOnPath('', exe, ';'), dir);
});
