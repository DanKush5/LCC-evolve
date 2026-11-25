import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEdits, coerceEditAnswer, submittedAnswer } from '../bin/lc.mjs';

const blk = 'FILE: a.ts\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\nNOTES: ok';

test('plain edit blocks pass through untouched', () => {
  assert.equal(coerceEditAnswer(blk), blk);
  assert.equal(parseEdits(blk).blocks.length, 1);
});

test('JSON array of edit objects becomes blocks (nested, path alias, unbalanced tail)', () => {
  const j = '[{"edits": [{"edits": [{"path": "a.ts", "search": "x\\n", "replace": "y\\nz", "edits": []}]}]}';
  const p = parseEdits(j);
  assert.equal(p.blocks.length, 1);
  assert.deepEqual([p.blocks[0].file, p.blocks[0].search, p.blocks[0].replace], ['a.ts', 'x', 'y\nz']);
});

test('{"edits":"FILE: ..."} and quoted strings are unwrapped', () => {
  assert.equal(parseEdits(JSON.stringify({ edits: blk })).blocks.length, 1);
  assert.equal(parseEdits(JSON.stringify(blk)).blocks.length, 1);
});

test('unrelated JSON-looking prose is left alone', () => {
  assert.equal(parseEdits('{"a":1}').blocks.length, 0);
  assert.equal(parseEdits('[1,2').blocks.length, 0);
});

test('submit_edits with structured edits is serialised for parseEdits', () => {
  const tc = [{ function: { name: 'submit_edits', arguments: JSON.stringify({ edits: [{ file: 'a.ts', search: 'x', replace: 'y' }] }) } }];
  assert.equal(parseEdits(submittedAnswer(tc)).blocks.length, 1);
});
