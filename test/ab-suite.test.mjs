import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseStatus, aggregate, renderReport } from '../tools/ab/run.mjs';

const SUITE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ab', 'suite');
const suite = JSON.parse(fs.readFileSync(path.join(SUITE, 'suite.json'), 'utf8'));

test('parseStatus reads pass, escalate and not-run lines', () => {
  const rows = parseStatus([
    'getkey                       PASS 1f +8/-0  (2213 local tok, checker 17119 tok $0.001, 55s, v5, haiku PASS [g1-b1])',
    'slugify                      ESCALATE: the writer produced no usable edits (NO_EDITS)  [note: x.md; 574 local tok, checker 0 tok $0.000, 21s, v5]',
    'bytes.md                      (not run)',
  ].join('\n'));
  assert.deepEqual(rows.map(r => [r.id, r.status, r.add, r.del, r.tok, r.secs]), [['getkey', 'PASS', 8, 0, 2213, 55], ['slugify', 'ESCALATE', null, null, 574, 21], ['bytes', 'NOT_RUN', null, null, null, null]]);
});

test('aggregate groups by difficulty and type, counting lines only for passes', () => {
  const rows = [
    { arm: 'A', id: 'b1', status: 'PASS', add: 8, del: 2, tok: 100, secs: 10 },
    { arm: 'A', id: 'b2', status: 'ESCALATE', add: null, del: null, tok: 50, secs: 20 },
    { arm: 'B', id: 'b1', status: 'PASS', add: 5, del: 0, tok: 80, secs: 8 },
  ];
  const s = aggregate(rows, suite);
  assert.equal(s['difficulty:easy'].A.pass, 1); assert.equal(s['difficulty:easy'].A.n, 2);
  assert.equal(s['difficulty:easy'].A.meanLines, 10); assert.equal(s['difficulty:easy'].A.meanOverRef, 2); // b1 ref = 5
  assert.equal(s.all.B.meanLines, 5);
  assert.match(renderReport(s, { a: 'x', b: 'y', reps: 1, tasks: suite.tasks }), /\| all \| A \| 1\/2 \|/);
});

test('every suite task is red on the starting code and green with its reference solution', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ab-suite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['src', 'test']) fs.cpSync(path.join(SUITE, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(SUITE, 'package.json'), path.join(dir, 'package.json'));
  const run = id => spawnSync(process.execPath, ['--test', `test/${id}.test.mjs`], { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } }).status;
  for (const task of suite.tasks) {
    assert.ok(fs.existsSync(path.join(SUITE, 'tasks', task.id + '.md')), task.id + ' has a brief');
    assert.notEqual(run(task.id), 0, task.id + ' must fail on the starting code');
  }
  fs.cpSync(path.join(SUITE, 'ref', 'src'), path.join(dir, 'src'), { recursive: true });
  for (const task of suite.tasks) assert.equal(run(task.id), 0, task.id + ' must pass with the reference solution');
});
