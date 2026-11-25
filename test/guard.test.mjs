// The PreToolUse guard: blocks large direct edits to files claimed by a section lead.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as coord from '../bin/coord.mjs';

const LC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lc.mjs');
const OPTS = { cap: 3, share: 2, claimTtlMin: 120, maxAgeMs: 3600e3, noTaskWarnMin: 5 };
const guard = (input) => spawnSync(process.execPath, [LC, 'guard'], { input: JSON.stringify(input), encoding: 'utf8' });

async function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcg-')));
  spawnSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'export const A = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'free.js'), 'export const F = 1;\n');
  await coord.updateBoard(root, root, OPTS, b => coord.claimIn(b, 'lead-x', ['src/a.js']));
  await coord.updateBoard(root, root, OPTS, b => coord.claimIn(b, 'architect', ['src/arch.js']));
  coord.snapshot(root, 'lead-x', ['src/a.js']);
  return root;
}
const body = n => Array.from({ length: n }, (_, i) => `  const v${i} = ${i};`).join('\n');

test('small glue edit to a lead file passes', async () => {
  const root = await repo();
  const r = guard({ cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/a.js'), old_string: 'export const A = 1;', new_string: "import x from './x.js';\nexport const A = 1;" } });
  assert.equal(r.status, 0, r.stderr);
});

test('a function body written by hand into a lead file is blocked', async () => {
  const root = await repo();
  const r = guard({ cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/a.js'), old_string: 'export const A = 1;', new_string: `export const A = 1;\nexport function big() {\n${body(20)}\n}` } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /BLOCKED by local-coder: src\/a\.js belongs to lead-x/);
  assert.match(r.stderr, /lc run <wave> --agent lead-x/);
});

test('Write of a whole new file inside a lead claim is blocked; unclaimed and non-lead files pass', async () => {
  const root = await repo();
  await coord.updateBoard(root, root, OPTS, b => coord.claimIn(b, 'lead-x', ['src/feature/']));
  const big = { cwd: root, tool_name: 'Write', tool_input: { file_path: path.join(root, 'src/feature/new.js'), content: body(30) } };
  assert.equal(guard(big).status, 2);
  assert.equal(guard({ ...big, tool_input: { file_path: path.join(root, 'src/free.js'), content: body(30) } }).status, 0);
  assert.equal(guard({ ...big, tool_input: { file_path: path.join(root, 'src/arch.js'), content: body(30) } }).status, 0);
});

test('repos without a workboard and junk input pass', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcg-')));
  assert.equal(guard({ cwd: root, tool_name: 'Write', tool_input: { file_path: path.join(root, 'x.js'), content: body(50) } }).status, 0);
  assert.equal(spawnSync(process.execPath, [LC, 'guard'], { input: 'not json', encoding: 'utf8' }).status, 0);
});

test('section-claimed files: edits stay inside one section, markers untouched, no whole-file writes', async () => {
  const root = await repo();
  const src = ['const top = 1;', '// #region tax handlers: taxes', 'function tax() { return 1; }', '// #endregion', '// #region citizen draw: drawing', 'function draw() { return 2; }', '// #endregion', ''].join('\n');
  fs.writeFileSync(path.join(root, 'src', 'big.ts'), src);
  await coord.updateBoard(root, root, OPTS, b => coord.claimIn(b, 'architect', ['src/big.ts#tax handlers']));
  const f = path.join(root, 'src', 'big.ts');
  const ed = (o, n) => guard({ cwd: root, tool_name: 'Edit', tool_input: { file_path: f, old_string: o, new_string: n } });
  assert.equal(ed('function tax() { return 1; }', 'function tax() { return 2; }').status, 0);
  const cross = ed('function tax() { return 1; }\n// #endregion\n// #region citizen draw: drawing', 'x');
  assert.equal(cross.status, 2); assert.match(cross.stderr, /touches a section marker/);
  const addMarker = ed('function tax() { return 1; }', '// #region new: n\nfunction tax() { return 1; }\n// #endregion');
  assert.equal(addMarker.status, 2); assert.match(addMarker.stderr, /may not add or change #region/);
  const w = guard({ cwd: root, tool_name: 'Write', tool_input: { file_path: f, content: 'x' } });
  assert.equal(w.status, 2); assert.match(w.stderr, /Whole-file writes are not allowed/);
});
