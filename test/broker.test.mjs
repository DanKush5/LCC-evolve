import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { searchTerms, candidates, brief, more, main } from '../bin/broker.mjs';
import { tokensOf, split } from '../tools/broker-bench/mine.mjs';

function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-broker-'));
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'src', 'tax.ts'), 'export const TAX_RATES = { low: 0.2, high: 0.45 };\nexport function computeTax(gold: number) {\n  return gold * TAX_RATES.low;\n}\n');
  fs.writeFileSync(path.join(d, 'src', 'other.ts'), 'export function unrelated() {\n  return 1;\n}\n');
  return d;
}

test('searchTerms picks identifiers, words and paths', () => {
  const t = searchTerms('where is computeTax defined, see src/tax.ts and TAX_RATES');
  assert.ok(t.ids.includes('computeTax') && t.ids.includes('TAX_RATES'));
  assert.deepEqual(t.paths, ['src/tax.ts']);
});

test('candidates finds the symbol unit without a model (non-git dir)', () => {
  const d = fixture();
  const c = candidates(d, 'where is computeTax defined');
  assert.ok(c.cands.length >= 1);
  assert.equal(c.cands[0].file, 'src/tax.ts');
  assert.ok(c.cands[0].start <= 2 && c.cands[0].end >= 4);
});

test('brief --no-model returns verbatim excerpt, not-found list, and --more works', async () => {
  const d = fixture();
  const r = await brief({ root: d, request: 'computeTax and missingThing_x', budget: 800, noModel: true });
  assert.match(r.text, /2\| export function computeTax/);
  assert.match(r.text, /Not found in repo: missingThing_x/);
  assert.match(more(d, r.id, 1), /exact lines/);
});

test('edit targets are pointers, never excerpts', async () => {
  const d = fixture();
  const r = await brief({ root: d, request: 'computeTax', edit: ['src/tax.ts'], noModel: true });
  assert.match(r.text, /edit target/);
  assert.doesNotMatch(r.text, /return gold \*/);
});

test('model down: deterministic fallback with a note', async () => {
  const d = fixture();
  const r = await brief({ root: d, request: 'computeTax', cfg: { baseUrl: 'http://127.0.0.1:1', apiKey: '' }, timeoutS: 5 });
  assert.match(r.text, /selector unavailable/);
  assert.match(r.text, /computeTax/);
});

test('lc brief is off by default and says how to enable it', async () => {
  const lines = []; const orig = console.log; console.log = s => lines.push(s);
  try { const rc = await main({ cfg: { broker: { enabled: false } }, root: '.', flag: () => undefined, args: ['x'] }); assert.equal(rc, 1); } finally { console.log = orig; }
  assert.match(lines.join('\n'), /lc config set broker\.enabled true/);
});

test('miner helpers: tokensOf and stratified split are deterministic', () => {
  assert.ok(tokensOf('call computeTax in src/tax.ts').has('computeTax'));
  const eps = Array.from({ length: 30 }, (_, i) => ({ id: 'e' + i, kind: i % 3 ? 'code' : 'doc' }));
  const a = split(eps, 5, 10), b = split(eps, 5, 10);
  assert.deepEqual(a.test.map(e => e.id), b.test.map(e => e.id));
  assert.ok(a.dev.length + a.test.length <= 16);
});
