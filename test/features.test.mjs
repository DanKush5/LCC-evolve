// Outline, review parsing, digest triage, fix, knowledge, shared-file audit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as coord from '../bin/coord.mjs';
import { outlineOf, parseReview, digestWave, auditAgent } from '../bin/lc.mjs';

const LC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lc.mjs');
const OPTS = { cap: 3, share: 2, claimTtlMin: 120, maxAgeMs: 3600e3, noTaskWarnMin: 5 };
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcf-')));

test('outline finds functions, classes, methods, types, arrow consts and sections', () => {
  const src = [
    '// ===== SETUP =====', 'export interface Cart { n: number }', 'export type Id = string;',
    'export function add(a, b) {', '  return a + b;', '}', 'const handleClick = (e) => {', '};',
    'export class Shop {', '  total(x) {', '    if (x) {', '    }', '  }', '}', 'export const LIMIT = 5;', 'def py_fn(x):',
  ].join('\n');
  const o = outlineOf(src).join('\n');
  for (const want of ['1: // ===== SETUP', '2: export interface Cart', '3: export type Id', '4: export function add', '7: const handleClick', '9: export class Shop', '10: total(x) {', '15: export const LIMIT', '16: def py_fn'])
    assert.ok(o.includes(want), want + '\n' + o);
  assert.ok(!o.includes('if (x)'));
});

test('parseReview extracts verdict and findings', () => {
  const r = parseReview('VERDICT: FAIL\nFINDINGS:\n- [high] a.ts:3 off by one\n- [low] style\nSUMMARY: x');
  assert.equal(r.verdict, 'FAIL');
  assert.deepEqual(r.findings, ['[high] a.ts:3 off by one', '[low] style']);
  assert.equal(parseReview('nothing').verdict, 'UNCLEAR');
});

test('digest triages: failing or unreviewed diffs to READ FULLY, double PASS to skim', () => {
  const dir = tmp();
  const w = (name, obj) => fs.writeFileSync(path.join(dir, name + '.result.json'), JSON.stringify(obj));
  const pass = { verdict: 'PASS', findings: [] };
  w('a-ok', { role: 'coder', status: 'OK', files: [{}], add: 10, del: 1, tokens: 100, checks: { spec: pass, bugs: pass } });
  w('b-fail', { role: 'coder', status: 'OK', files: [{}], add: 5, del: 0, tokens: 50, checks: { spec: pass, bugs: { verdict: 'FAIL', findings: ['[high] x.ts:1 null deref'] } } });
  w('c-noreview', { role: 'coder', status: 'OK', files: [{}], add: 3, del: 0, tokens: 20 });
  w('d-partial', { role: 'coder', status: 'PARTIAL', files: [{}], add: 3, del: 0, tokens: 20, errors: [{ file: 'y.ts', error: 'SEARCH not found' }] });
  const d = digestWave(dir);
  assert.match(d, /bugs: \[high\] x\.ts:1 null deref/);
  const full = /READ FULLY: (.*)/.exec(d)[1];
  for (const n of ['b-fail (review PASS/FAIL)', 'c-noreview (not reviewed)', 'd-partial (PARTIAL)']) assert.ok(full.includes(n), n + ' / ' + full);
  assert.match(d, /-- 4 task\(s\), 190 local tokens/);
});

test('fix creates a retry task with the high/medium findings and the previous diff', () => {
  const dir = tmp();
  const t = path.join(dir, '01-x.md');
  fs.writeFileSync(t, '---\nrole: coder\nallow: a.ts\nthink: off\n---\n# Do X\nbody\n');
  fs.writeFileSync(path.join(dir, '01-x.result.json'), JSON.stringify({ role: 'coder', status: 'OK', checks: { bugs: { verdict: 'FAIL', findings: ['[high] a.ts:2 wrong sign', '[low] nit'] } } }));
  const r = spawnSync(process.execPath, [LC, 'fix', t, '--note', 'keep the API'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const f = path.join(dir, 'retry', '01-x.v2.md');
  const body = fs.readFileSync(f, 'utf8');
  assert.match(body, /think: on/);
  assert.doesNotMatch(body, /think: off/);
  assert.match(body, /\(bugs\) \[high\] a\.ts:2 wrong sign/);
  assert.doesNotMatch(body, /nit/);
  assert.match(body, /\(orchestrator\) keep the API/);
  assert.match(body, /@diff \.\.\/01-x\.md/);
});

test('know add appends shared notes', () => {
  const root = tmp();
  spawnSync('git', ['init', '-q'], { cwd: root });
  const r = spawnSync(process.execPath, [LC, 'know', 'add', 'Use', 'adjustFood', 'for', 'food', '--agent', 'architect'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(root, '.lc', 'KNOWLEDGE.md'), 'utf8'), /^- Use adjustFood for food \(architect, \d{4}-\d\d-\d\d\)$/m);
});

test('audit: a file shared by region claims is not charged to one agent', async () => {
  const root = tmp(), home = tmp();
  fs.writeFileSync(path.join(root, 'App.tsx'), 'a\nb\n');
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-a', ['App.tsx#one']));
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-b', ['App.tsx#two']));
  coord.snapshot(root, 'lead-a', ['App.tsx']);
  fs.writeFileSync(path.join(root, 'App.tsx'), 'a\nb\nc\nd\ne\n'); // 3 lines by someone
  const board = JSON.parse(fs.readFileSync(coord.boardPaths(root).json, 'utf8'));
  const r = auditAgent(root, board, 'lead-a');
  assert.equal(r.handLines, 0);
  assert.equal(r.rows[0].shared, true);
  assert.equal(r.rows[0].unattributed, 3);
});
