// Brief 260 step 2: the running v5 loop writes state/loopv5-log.jsonl (v4 fields: status, rounds, haikuCalls, haikuWhy, seconds, agent, wave, role).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stage, logLoopRow } from '../bin/chainv5.mjs';

const rows = home => fs.readFileSync(path.join(home, 'state', 'loopv5-log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('logLoopRow: v4-compatible fields, haiku stage and edited flag', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lv5-'));
  logLoopRow(home, { task: '/w/wave1/01-a.md', status: 'OK', seconds: 12.5, add: 3, del: 1, v3: { haiku: { calls: 0.5, cost: 0.01 } }, v5: { fixRounds: 1, state: 'settled', haiku: { verdict: 'PASS', edited: true } } },
    { wave: 'wave1', root: '/r', agent: 'lead-x', role: 'coder' });
  const [r] = rows(home);
  assert.equal(r.task, '01-a'); assert.equal(r.wave, 'wave1'); assert.equal(r.agent, 'lead-x'); assert.equal(r.role, 'coder');
  assert.equal(r.status, 'OK'); assert.equal(r.rounds, 2); assert.equal(r.haikuCalls, 0.5); assert.deepEqual(r.haikuWhy, ['PASS', 'edited']);
  assert.equal(r.seconds, 12.5); assert.equal(r.stage, 'haiku'); assert.ok(r.t);
});

test('logLoopRow never throws (no home, unwritable home)', () => {
  logLoopRow('', { status: 'OK' }, {});
  logLoopRow(path.join(os.tmpdir(), 'x\0bad'), { status: 'OK' }, {});
});

test('stage() writes a row to <home>/state/loopv5-log.jsonl', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lv5s-')), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv5w-'));
  const taskFile = path.join(dir, '01-x.md');
  const D = { paths: () => ({ diff: path.join(dir, '01-x.diff'), work: dir, result: path.join(dir, '01-x.json'), out: '', conv: '' }), save: () => {} };
  stage(D, taskFile, '/repo', 'lead-y', { role: 'coder' }, [], { home, status: 'ESCALATE', note: 'WRONG: x', seconds: 7, v5: { state: 'no-draft', fixRounds: 0 } });
  const [r] = rows(home);
  assert.equal(r.status, 'ESCALATE'); assert.equal(r.agent, 'lead-y'); assert.equal(r.role, 'coder'); assert.equal(r.wave, path.basename(dir)); assert.equal(r.stage, 'writer');
});
