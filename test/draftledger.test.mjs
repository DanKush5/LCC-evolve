import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as dl from '../bin/draftledger.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcd-')));
const w = (home, name, rows) => { fs.mkdirSync(path.join(home, 'state'), { recursive: true }); fs.writeFileSync(path.join(home, 'state', name), rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };

test('typeOf and lintTypes: default to role, warn on missing or unknown type', () => {
  assert.equal(dl.typeOf({ role: 'tester', type: 'tests' }), 'tests');
  assert.equal(dl.typeOf({ role: 'tester' }), 'tester');
  assert.equal(dl.typeOf({ role: 'coder', type: 'bogus' }), 'coder');
  const w1 = dl.lintTypes([{ name: 'a', meta: {} }, { name: 'b', meta: { type: 'sweep' } }, { name: 'c', meta: { type: 'x' } }]);
  assert.equal(w1.length, 2);
  assert.match(w1[0], /^a: no "type:"/);
  assert.match(w1[1], /unknown type "x"/);
});

test('collect builds rows from loopv5 + task logs, dedupes, and release adds kept estimate', () => {
  const home = tmp();
  w(home, 'loopv5-log.jsonl', [
    { t: '2026-12-01T00:00:00Z', task: 't1', wave: 'w1', root: 'R', agent: 'lead-a', role: 'coder', status: 'OK', fixRounds: 1, haikuCalls: 1, repairAdd: 2, repairDel: 1, seconds: 100, add: 40, del: 10 },
    { t: '2026-12-01T00:01:00Z', task: 't2', wave: 'w1', root: 'R', agent: 'lead-a', role: 'tester', status: 'ESCALATE', fixRounds: 0, seconds: 50, add: 0, del: 0 },
    { t: '2026-12-01T00:02:00Z', task: 't3', wave: 'w1', root: 'R', agent: 'lead-b', role: 'coder', status: 'OK', add: 5, del: 0, seconds: 10 },
  ]);
  w(home, 'task-log.jsonl', [{ agent: 'lead-a', wave: 'w1', task: 't1', role: 'coder', kind: 'coder', outcome: 'PASS', lines: 50, runSec: 90 }]);
  const rows = dl.collect(home, { agent: 'lead-a', root: 'R', audit: { lcLines: 25, handLines: 3, rows: [{ lc: 50 }] } });
  assert.equal(rows.length, 2);
  const r1 = rows.find(r => r.task === 't1');
  assert.equal(r1.drafted, 50); assert.equal(r1.landed, 50); assert.equal(r1.keptAtRelease, 25); assert.equal(r1.haikuFixedLines, 3); assert.equal(r1.type, 'coder');
  assert.equal(rows.find(r => r.task === 't2').escalated, true);
  assert.equal(dl.append(home, rows), 2);
  assert.equal(dl.collect(home, { agent: 'lead-a', root: 'R' }).length, 0); // already recorded
  assert.equal(dl.backfill(home), 1); // lead-b only
});

test('aggregate and thresholds: inactive below MIN_ROWS, shrink/grow after', () => {
  const mk = (i, over = {}) => ({ t: '2026-12-01T00:00:00Z', type: 'tests', role: 'tester', task: 'x' + i, drafted: 100, landed: 100, keptAtRelease: 90, escalated: false, status: 'OK', fixRounds: 0, localSec: 100, ...over });
  const few = dl.aggregate([mk(1), mk(2)])[0];
  assert.equal(dl.thresholds(few).action, 'inactive');
  const good = dl.aggregate(Array.from({ length: 12 }, (_, i) => mk(i)))[0];
  assert.equal(dl.thresholds(good).action, 'grow');
  const bad = dl.aggregate(Array.from({ length: 12 }, (_, i) => mk(i, { keptAtRelease: 30 })))[0];
  assert.equal(dl.thresholds(bad).action, 'shrink');
  assert.match(dl.formatDraft([good], [mk(1)]), /grow/);
});
