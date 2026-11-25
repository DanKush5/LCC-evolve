// Offline tests for the parser, matcher and path guard. Run: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTask, parseEdits, applyBlock, safeRel, planEdits, expandBody } from '../bin/lc.mjs';

test('front matter and allow list', () => {
  const { meta, body } = parseTask('---\nrole: tester\nallow: a.ts, test/**\n---\nhello');
  assert.equal(meta.role, 'tester');
  assert.deepEqual(meta.allow, ['a.ts', 'test/**']);
  assert.equal(body, 'hello');
  assert.equal(parseTask('no meta').meta.role, 'coder');
});

test('parses blocks, fences, bold FILE lines and notes', () => {
  const out = [
    '```ts', '**FILE:** `src/a.ts`', '<<<<<<< SEARCH', 'const a = 1;', '=======', 'const a = 2;', '>>>>>>> REPLACE', '```',
    'FILE: src/b.ts', '<<<<<<< SEARCH', '=======', 'export const b = 1;', '>>>>>>> REPLACE',
    'NOTES: changed a', 'second line',
  ].join('\n');
  const p = parseEdits(out);
  assert.equal(p.blocks.length, 2);
  assert.equal(p.blocks[0].file, 'src/a.ts');
  assert.equal(p.blocks[1].search, '');
  assert.match(p.notes, /^changed a/);
  assert.equal(p.errors.length, 0);
});

test('reports truncated output', () => {
  const p = parseEdits('FILE: a.ts\n<<<<<<< SEARCH\nx\n=======\ny');
  assert.equal(p.blocks.length, 0);
  assert.match(p.errors[0], /unterminated/);
});

test('exact, whitespace and indent tolerant matching', () => {
  const src = 'function f() {\n    return 1;  \n}\n';
  assert.equal(applyBlock(src, 'return 1;  ', 'return 2;').content, 'function f() {\n    return 2;\n}\n');
  const ws = applyBlock(src, '    return 1;\n}', '    return 3;\n}');
  assert.equal(ws.method, 'trailing-ws');
  assert.equal(ws.content, 'function f() {\n    return 3;\n}\n');
  const ind = applyBlock(src, '  return 1;', '  if (x) return 0;\n  return 1;');
  assert.equal(ind.method, 'indent');
  assert.equal(ind.content, 'function f() {\n    if (x) return 0;\n    return 1;\n}\n');
});

test('ambiguous and missing SEARCH fail with a hint', () => {
  assert.match(applyBlock('a\na\n', 'a', 'b').error, /more than once/);
  const miss = applyBlock('x = 1\ny = 2\n', 'x = 1\ny = 3', 'z');
  assert.equal(miss.ok, false);
  assert.match(miss.error, /line 1/);
});

test('path guard', () => {
  const root = path.resolve('/proj');
  assert.ok(safeRel(root, '../evil.ts', []).error);
  assert.ok(safeRel(root, 'C:/Windows/x', []).error);
  assert.ok(safeRel(root, '.git/config', []).error);
  assert.ok(safeRel(root, 'src/a.ts', ['test/**']).error);
  assert.equal(safeRel(root, 'test/deep/a.test.ts', ['test/**']).rel, 'test/deep/a.test.ts');
  assert.equal(safeRel(root, 'src\\a.ts', ['src/*.ts']).rel, 'src/a.ts');
});

test('planEdits chains blocks on one file and creates new files', () => {
  const files = { [path.resolve('/p/a.ts')]: 'one\ntwo\nthree\n' };
  const read = f => files[f] ?? null;
  const blocks = [
    { file: 'a.ts', search: 'one', replace: 'ONE' },
    { file: 'a.ts', search: 'three', replace: 'THREE' },
    { file: 'n.ts', search: '', replace: 'new file' },
  ];
  const plan = planEdits(path.resolve('/p'), blocks, [], read);
  assert.equal(plan.errors.length, 0);
  assert.equal(plan.files.find(f => f.rel === 'a.ts').cur, 'ONE\ntwo\nTHREE\n');
  assert.equal(plan.files.find(f => f.rel === 'n.ts').cur, 'new file\n');
  const bad = planEdits(path.resolve('/p'), [{ file: 'a.ts', search: '', replace: 'x' }], [], read);
  assert.match(bad.errors[0].error, /already exists/);
});

test('@include expands excerpts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-'));
  fs.writeFileSync(path.join(dir, 'm.ts'), 'l1\r\nl2\r\nl3\r\nl4\r\n');
  const e = expandBody('see:\n@include m.ts:2-3\n@include missing.ts', dir, dir);
  assert.match(e.text, /### m\.ts \(lines 2-3 of 5; excerpt\)\n```ts\nl2\nl3\n```/);
  assert.equal(e.errors.length, 1);
});
