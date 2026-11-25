import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as ctx from '../bin/ctxkit.mjs';
import { makeExploreTools, parseEdits } from '../bin/lc.mjs';

const read = (id, rel, s, e, n = 100) => [
  { role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'read_file', arguments: JSON.stringify({ path: rel, start_line: s, end_line: e }) } }] },
  { role: 'tool', tool_call_id: id, content: `${rel} lines ${s}-${e} of ${n}:\n` + Array.from({ length: e - s + 1 }, (_, i) => `L${s + i}`).join('\n') },
];
const conv = () => [
  { role: 'system', content: 'SYS' }, { role: 'user', content: 'BRIEF' },
  ...read('a', 'x.ts', 1, 10), ...read('b', 'x.ts', 5, 15), ...read('c', 'x.ts', 40, 45), ...read('d', 'y.ts', 1, 3),
  { role: 'assistant', content: '', tool_calls: [{ id: 'g', function: { name: 'grep', arguments: '{"pattern":"foo"}' } }] },
  { role: 'tool', tool_call_id: 'g', content: 'x.ts:3: foo' },
  { role: 'user', content: 'Stop exploring now. Tools are disabled.' },
  { role: 'assistant', content: '<tool_call><function=read_file>' },
];

test('Coverage merges ranges and finds the first gap', () => {
  const c = new ctx.Coverage();
  c.add('f', 1, 10); c.add('f', 5, 20); c.add('f', 40, 50);
  assert.equal(c.covered('f', 3, 18), true);
  assert.equal(c.covered('f', 18, 30), false);
  assert.deepEqual(c.firstGap('f', 10, 30), [21, 30]);
  assert.deepEqual(c.firstGap('f', 30, 60), [30, 39]);
  assert.equal(c.firstGap('f', 41, 49), null);
  assert.deepEqual(c.firstGap('g', 1, 5), [1, 5]);
});

test('readsDigest merges overlapping reads per file, no tool-call history', () => {
  const d = ctx.readsDigest(conv());
  assert.match(d.text, /### x\.ts lines 1-15\nL1\n/);
  assert.equal((d.text.match(/\nL5\n/g) || []).length, 1); // overlap appears once
  assert.match(d.text, /### x\.ts lines 40-45/);
  assert.match(d.text, /### y\.ts lines 1-3/);
  assert.match(d.text, /### search foo\nx\.ts:3: foo/);
});

test('readsDigest keeps allow-listed files first when over the cap', () => {
  const d = ctx.readsDigest(conv(), { allow: ['y.ts'], maxChars: 20 });
  assert.match(d.text, /y\.ts lines 1-3/);
  assert.ok(d.dropped >= 1);
});

test('finalMessages: clean conversation (system, brief, digest + instruction), no tool turns', () => {
  const f = ctx.finalMessages(conv());
  assert.equal(f.messages.length, 3);
  assert.equal(f.messages[0].content, 'SYS'); assert.equal(f.messages[1].content, 'BRIEF');
  assert.ok(!f.messages.some(m => m.tool_calls || m.role === 'tool'));
  assert.match(f.messages[2].content, /What you read while exploring/);
  assert.match(f.messages[2].content, /tools are closed/);
});

test('digest survives a second round (digest text in a user message is parsed back)', () => {
  const f = ctx.finalMessages(conv());
  const again = ctx.readsDigest([...f.messages, ...read('z', 'x.ts', 14, 20)]);
  assert.match(again.text, /### x\.ts lines 1-20/);
  assert.match(again.text, /### y\.ts lines 1-3/);
});

test('salvageText decodes a cut-off JSON edits wrapper; plain text untouched', () => {
  const blk = 'FILE: a.ts\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\nFILE: b.ts\n<<<<<<< SEARCH\nq\n=======\nz';
  const wrapped = '{"edits":"' + blk.replace(/\n/g, '\\n').replace(/"/g, '\\"');
  const p = parseEdits(ctx.salvageText(wrapped));
  assert.equal(p.blocks.length, 1);
  assert.equal(p.blocks[0].file, 'a.ts');
  assert.equal(p.errors.length, 1); // the cut block is an error, the complete one survives
  assert.equal(ctx.salvageText(blk), blk);
});

test('mergeBlocks drops repeated blocks (runaway repetition) and describeBlocks names them', () => {
  const b = (f, s) => ({ file: f, search: s, replace: 'r' });
  const m = ctx.mergeBlocks([b('a', 'x'), b('a', 'x'), b('a', 'y')], [b('a', 'y'), b('c', '')]);
  assert.equal(m.length, 3);
  assert.match(ctx.describeBlocks(m), /c \(new file, complete\)/);
  assert.match(ctx.continuationRequest(m), /ONLY the remaining edit blocks/);
});

test('serializeBlocks round-trips through parseEdits', () => {
  const blocks = [{ file: 'a.ts', search: 'one', replace: 'two' }, { file: 'a.ts', search: '', replace: 'new' }, { file: 'b.ts', search: 's', replace: 'r' }];
  const p = parseEdits(ctx.serializeBlocks(blocks, 'n'));
  assert.deepEqual(p.blocks, blocks);
});

test('compactContinue: brief + previous change + feedback + digest, far smaller than the old conversation', () => {
  const prev = [...conv(), { role: 'assistant', content: 'X'.repeat(50000) }];
  const c = ctx.compactContinue(prev, [{ file: 'x.ts', search: 'L1', replace: 'L1b' }], 'n', 'FEEDBACK');
  assert.equal(c.messages.length, 4);
  assert.equal(c.messages[2].role, 'assistant');
  assert.match(c.messages[2].content, /FILE: x\.ts/);
  assert.match(c.messages[3].content, /^FEEDBACK/);
  assert.match(c.messages[3].content, /x\.ts lines 1-15/);
  assert.ok(JSON.stringify(c.messages).length < c.prevChars / 3);
  const none = ctx.compactContinue(prev, [], '', 'FB');
  assert.equal(none.messages.length, 3); // no previous change: no assistant turn
  assert.equal(ctx.compactContinue(prev, undefined, '', 'FB'), null);
});

test('noEditsReason classifies the failure', () => {
  assert.match(ctx.noEditsReason('<tool_call><function=read_file>'), /tool-call markup/);
  assert.match(ctx.noEditsReason('{"x":1}'), /JSON/);
  assert.match(ctx.noEditsReason('I think we should'), /prose/);
  assert.match(ctx.noEditsReason('x', 'length'), /output limit/);
  assert.match(ctx.noEditsReason(''), /empty/);
});

test('explore read_file: overlapping re-reads are trimmed or refused and not counted; budget note appended', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lcx-'));
  try {
    fs.writeFileSync(path.join(root, 'a.ts'), Array.from({ length: 80 }, (_, i) => `line${i + 1}`).join('\n'));
    const lim = { maxCalls: 10, maxChars: 60000, maxReadLines: 400, maxGrepHits: 60, bigFileLines: 600, bigReadLines: 200 };
    const t = makeExploreTools(root, new Set(['a.ts']), lim);
    const r1 = t.call('read_file', { path: 'a.ts', start_line: 1, end_line: 20 });
    assert.match(r1, /lines 1-20 of 80/); assert.match(r1, /\[explore: 1\/10 calls used\]/);
    const r2 = t.call('read_file', { path: 'a.ts', start_line: 5, end_line: 15 });
    assert.match(r2, /already read/); assert.equal(t.state.calls, 1);
    const r3 = t.call('read_file', { path: 'a.ts', start_line: 10, end_line: 30 });
    assert.match(r3, /only the new lines 21-30/); assert.match(r3, /lines 21-30 of 80/); assert.ok(!/line5\n/.test(r3));
    assert.equal(t.state.calls, 2);
    const g = t.grace('read_file', { path: 'a.ts', start_line: 1, end_line: 5 });
    assert.match(g, /lines 1-5 of 80/); // grace reads bypass the overlap refusal
    for (let i = 0; i < 7; i++) t.call('grep', { pattern: 'line' + (i + 40) });
    assert.match(t.call('grep', { pattern: 'line41' }), /left\. Stop reading soon|budget used up|already made/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('explore grep ignores stale backup copies (*.before-*, *.bak*, *.orig) unless a glob names them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lcx-'));
  try {
    for (const n of ['App.tsx', 'App.before-fire.tsx', 'App.tsx.bak', 'App.orig']) fs.writeFileSync(path.join(root, n), 'const needleName = 1;\n');
    const lim = { maxCalls: 10, maxChars: 60000, maxReadLines: 400, maxGrepHits: 60, bigFileLines: 600, bigReadLines: 200 };
    const t = makeExploreTools(root, new Set(['App.tsx', 'App.before-fire.tsx', 'App.tsx.bak', 'App.orig']), lim);
    const g = t.call('grep', { pattern: 'needleName' });
    assert.match(g, /App\.tsx:1/); assert.doesNotMatch(g, /before-fire|\.bak|\.orig/);
    assert.match(t.call('grep', { pattern: 'needleName', path_glob: 'App.before-*' }), /App\.before-fire\.tsx:1/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
