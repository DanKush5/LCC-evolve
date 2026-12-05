import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../bin/sumladder.mjs';
import * as V from '../bin/sumladder-verify.mjs';

const code = n => Array.from({ length: n }, (_, i) => `export function fn${i}(a, b) { return a + b + ${i}; }`).join('\n');

test('ladderClass: first matching rule', () => {
  assert.equal(L.ladderClass('src/a.ts', 'x\n'.repeat(10), 20).reason, 'tiny');
  assert.equal(L.ladderClass('.lc/job/STEERING.md', 'x\n'.repeat(300), 9000).reason, 'state-file');
  assert.equal(L.ladderClass('dev-notes/DECISIONS.md', 'x\n'.repeat(300), 9000).reason, 'index-only');
  assert.equal(L.ladderClass('data/x.json', 'x\n'.repeat(300), 9000).reason, 'keys-only');
  assert.equal(L.ladderClass('test/a.test.mjs', code(100), 9000).reason, 'tests');
  assert.equal(L.ladderClass('package-lock.json', 'x\n'.repeat(300), 90000).tier, 'none');
  assert.equal(L.ladderClass('src/big.ts', code(320), 20000).tier, 't2');
  assert.equal(L.ladderClass('src/mid.ts', code(70), 4000).tier, 't1');
  assert.equal(L.ladderClass('docs/x.md', ('line of prose\n').repeat(210), 9000).tier, 't2');
});

test('sectionSha ignores whitespace', () => {
  assert.equal(L.sectionSha('a  b\n c'), L.sectionSha('a b c '));
  assert.notEqual(L.sectionSha('a b'), L.sectionSha('a c'));
});

test('sectionsOf covers regions and chunks with unique names', () => {
  const reg = `// #region alpha: first\n${code(5)}\n// #endregion\n// #region beta: second\n${code(5)}\n// #endregion\n`;
  const s = L.sectionsOf(reg, 'App.tsx');
  assert.deepEqual(s.map(x => x.name), ['alpha', 'beta']);
  const c = L.sectionsOf(code(900), 'x.ts');
  assert.ok(c.length >= 2 && new Set(c.map(x => x.name)).size === c.length);
  for (let i = 1; i < c.length; i++) assert.ok(c[i].start > c[i - 1].end - 1 && c[i].start <= c[i - 1].end + 1);
  const md = L.sectionsOf('# T\nintro\n## One\n' + 'a\n'.repeat(20) + '## Two\n' + 'b\n'.repeat(20), 'a.md');
  assert.ok(md.some(x => x.name === 'One'));
  assert.equal(c[0].symbols[0].exported, true);
  assert.equal(c[0].symbols[0].params, 2);
});

test('anchors expand with path:line; unknown ones are removed and reported', () => {
  const sk = L.skeleton(code(10), 'src/m.ts', 500);
  const r = L.expandAnchors('It uses {fn:fn3} and {fn:nope}.', sk);
  assert.match(r.text, /fn3 \(src\/m\.ts:4\)/);
  assert.deepEqual(r.bad, ['{fn:nope}']);
  assert.ok(!r.text.includes('nope'));
});

test('regenerate vs refine vs reuse rules', () => {
  assert.equal(L.gistDecision({ fileLines: 1000, changedLines: 20, exportsChanged: false }), 'keep');
  assert.equal(L.gistDecision({ fileLines: 1000, changedLines: 40, exportsChanged: false }), 'regen');
  assert.equal(L.gistDecision({ fileLines: 100, changedLines: 15, exportsChanged: false }), 'regen');
  assert.equal(L.gistDecision({ fileLines: 1000, changedLines: 1, exportsChanged: true }), 'regen');
  assert.equal(L.sectionDecision({ secLines: 200, changedLines: 0, refines: 0, shaSame: true }), 'reuse');
  assert.equal(L.sectionDecision({ secLines: 200, changedLines: 10, refines: 0, shaSame: false }), 'refine');
  assert.equal(L.sectionDecision({ secLines: 200, changedLines: 10, refines: 3, shaSame: false }), 'regen');
  assert.equal(L.sectionDecision({ secLines: 200, changedLines: 45, refines: 0, shaSame: false }), 'regen');
  assert.equal(L.sectionDecision({ secLines: 100, changedLines: 25, refines: 0, shaSame: false }), 'regen');
  assert.equal(L.churnHeld(3), true);
  assert.equal(L.churnHeld(2), false);
});

test('stale labels', () => {
  assert.equal(L.staleLabel({ kind: 'fresh' }), 'fresh');
  assert.equal(L.staleLabel({ kind: 'gist', sha7: 'abc1234', lines: 12 }), 'gist from abc1234, 12 lines changed');
  assert.equal(L.staleLabel({ kind: 'sec', anchor: 'a.ts:3-9' }), 'stale: section changed, read a.ts:3-9');
  assert.equal(L.staleLabel({ kind: 'claim', agent: 'x' }), 'pointer: claimed by x');
});

const SK = { path: 'a.ts', sections: [{ name: 'core', symbols: [{ name: 'runIt', kind: 'function', exported: false, params: 2 }, { name: 'pub', kind: 'function', exported: true, params: 1 }] }] };
const TXT = 'function runIt(a, b) { const retryCount = 3; }\nexport function pub(x) {}';

test('verifyNote drops only the bad sentence', () => {
  const r = V.verifyNote('This guards the retry loop. It calls `fooBar` somewhere. Callers see {fn:pub}.', { sectionText: TXT, sk: SK });
  assert.equal(r.kept.length, 2);
  assert.equal(r.dropped.length, 1);
  assert.match(r.dropped[0].reason, /fooBar/);
});

test('verifyNote: unknown anchor drops, contradictions flag', () => {
  const a = V.verifyNote('See {fn:ghost} for the loop. The loop is simple.', { sectionText: TXT, sk: SK });
  assert.deepEqual(a.anchorsBad, ['{fn:ghost}']);
  assert.equal(a.kept.length, 1);
  const b = V.verifyNote('{fn:runIt} is exported for callers. {fn:runIt} takes 3 arguments. {fn:pub} is plain.', { sectionText: TXT, sk: SK });
  assert.equal(b.flagged.length, 2);
  assert.equal(b.kept.length, 1);
});

test('capWords and splitSentences', () => {
  assert.equal(V.capWords('One two three. Four five six. Seven eight.', 6), 'One two three. Four five six.');
  assert.equal(V.capWords('a b c d e f g', 3), 'a b c');
  assert.deepEqual(V.splitSentences('First one. Second `a.b` here! Third?'), ['First one.', 'Second `a.b` here!', 'Third?']);
  const t = V.idTokens('Uses fooBar and snake_case in src/x.ts within 40ms but not plain words {fn:keep}.');
  for (const x of ['fooBar', 'snake_case', 'src/x.ts', '40ms']) assert.ok(t.includes(x), x);
  assert.ok(!t.some(x => /keep|plain/.test(x)));
});

test('verifyGist keeps good sentences and caps at 40 words', () => {
  const r = V.verifyGist('Parses config files. Calls madeUpName often.', 'function parse() {}', 'a/cfg.mjs');
  assert.equal(r.ok, true);
  assert.match(r.text, /Parses config files/);
  assert.ok(!/madeUpName/.test(r.text));
  assert.equal(V.verifyGist('Uses zzFoo only.', 'x', 'a.js').ok, false);
});
