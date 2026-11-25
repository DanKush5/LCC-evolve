// Check workspaces are verified against the files really present in the VM (not only the manifest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wsListScript, parseWsList, verifyWorkspace, CHECK_DEFAULTS } from '../bin/lc.mjs';

test('wsListScript lists files without entering junctions and parseWsList reads its output', () => {
  const s = wsListScript('C:\\lc\\ws\\1');
  assert.match(s, /LC-LIST-BEGIN/); assert.match(s, /LC-LIST-END/); assert.match(s, /C:\\lc\\ws\\1/);
  assert.match(s, /node_modules/); assert.match(s, /1024/, 'reparse points are skipped');
  const out = 'LC-ID=abc\r\nLC-LIST-BEGIN\r\nApp.tsx|40194\r\nsystems/economy/a b|c.ts|12\r\nLC-LIST-END\r\n\r\n__EXIT__=0';
  assert.deepEqual(parseWsList(out), { 'App.tsx': 40194, 'systems/economy/a b|c.ts': 12 });
  assert.equal(parseWsList('no list here'), null);
});

test('verifyWorkspace: missing or short files are copied again, stale code files removed, junk left alone', () => {
  const want = { 'App.tsx': 'h1', 'systems/x.ts': 'h2', 'ok.ts': 'h3' };
  const sizes = { 'App.tsx': 100, 'systems/x.ts': 20, 'ok.ts': 5 };
  const remote = { 'App.tsx': 100, 'ok.ts': 4, 'old.ts': 9, 'dist/out.js': 3, '.lcws-id': 12, 'dev-notes/n.md': 1 };
  const v = verifyWorkspace(want, sizes, remote, CHECK_DEFAULTS);
  assert.deepEqual(v.redo.sort(), ['ok.ts', 'systems/x.ts']);
  assert.deepEqual(v.extra.sort(), ['dist/out.js', 'old.ts'].sort(), 'the workspace id and excluded folders are never removed');
  assert.deepEqual(verifyWorkspace(want, sizes, null, CHECK_DEFAULTS), { redo: [], extra: [] }, 'no listing: nothing changes');
  assert.deepEqual(verifyWorkspace(want, sizes, { 'App.tsx': 100, 'systems/x.ts': 20, 'ok.ts': 5 }, CHECK_DEFAULTS), { redo: [], extra: [] });
});
