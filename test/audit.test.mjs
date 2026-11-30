// Delegation audit: tells lines written through the local model apart from lines written by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as coord from '../bin/coord.mjs';
import { auditAgent } from '../bin/lc.mjs';

const OPTS = { cap: 3, share: 2, claimTtlMin: 120, maxAgeMs: 3600e3, noTaskWarnMin: 5 };
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lca-')));

test('lineDelta counts added and removed lines, ignoring blanks and indentation changes', () => {
  assert.deepEqual(coord.lineDelta('a\nb\n', 'a\nb\nc\n'), { add: 1, del: 0, total: 1 });
  assert.deepEqual(coord.lineDelta('a\nb', 'a\n  b\n\n'), { add: 0, del: 0, total: 0 });
  assert.deepEqual(coord.lineDelta('x\ny', 'x\nz'), { add: 1, del: 1, total: 2 });
});

test('audit separates local-model lines from hand-written lines', async () => {
  const root = tmp(), home = tmp();
  fs.mkdirSync(path.join(root, 'src'));
  const f = path.join(root, 'src', 'a.js');
  fs.writeFileSync(f, 'export const A = 1;\n');
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-x', ['src/a.js']));
  coord.snapshot(root, 'lead-x', ['src/a.js', 'src/new.js']);
  // an lc apply that adds 4 lines
  const before = fs.readFileSync(f, 'utf8');
  const after = before + 'export function f1() {\n  return 1;\n}\nexport const B = 2;\n';
  fs.writeFileSync(f, after);
  await coord.updateBoard(root, home, OPTS, b => { const l = coord.ledgerOf(b, 'lead-x'); l.run++; l.applied++; l.lc['src/a.js'] = coord.lineDelta(before, after).total; });
  // then the agent hand-writes 3 more lines and a whole new 2-line file
  fs.appendFileSync(f, 'export const C = 3;\nexport const D = 4;\nexport const E = 5;\n');
  fs.writeFileSync(path.join(root, 'src', 'new.js'), 'export const N = 1;\nexport const M = 2;\n');
  const board = JSON.parse(fs.readFileSync(coord.boardPaths(root).json, 'utf8'));
  const r = auditAgent(root, board, 'lead-x');
  assert.equal(r.run, 1);
  assert.equal(r.lcLines, 4);
  assert.equal(r.handLines, 5);
  assert.deepEqual(r.rows.map(x => [x.rel, x.hand]), [['src/a.js', 3], ['src/new.js', 2]]);
});

test('workboard flags an agent with claims but no local tasks', async () => {
  const root = tmp(), home = tmp();
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-lazy', ['src/x.js']));
  const p = coord.boardPaths(root).json;
  const b = JSON.parse(fs.readFileSync(p, 'utf8'));
  b.claims[0].since = new Date(Date.now() - 12 * 60000).toISOString();
  fs.writeFileSync(p, JSON.stringify(b));
  await coord.updateBoard(root, home, OPTS, () => {});
  const md = fs.readFileSync(coord.boardPaths(root).md, 'utf8');
  assert.match(md, /\| lead-lazy \| 0 \| 0 \| 0 \| 1[12] min \| NO LOCAL TASKS after 1[12] min \|/);
});

test('audit warns when applied exceeds run and keeps per-file hand rows', () => {
  const root = tmp();
  const board = { claims: [], ledger: { 'lead-y': { run: 1, applied: 2, lc: {} } } };
  const r = auditAgent(root, board, 'lead-y');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /applied must be <= run/);
  const ok = auditAgent(root, { claims: [], ledger: { 'lead-y': { run: 2, applied: 2, lc: {} } } }, 'lead-y');
  assert.deepEqual(ok.warnings, []);
});
