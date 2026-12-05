import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../bin/sumladder-gen.mjs';
import * as L from '../bin/sumladder.mjs';

const code = Array.from({ length: 30 }, (_, i) => `export function step${i}(a, b) { return a + b + ${i}; }`).join('\n');
const sk = L.skeleton(code, 'src/m.ts', code.length);
const sec = sk.sections[0];
const ctx = { root: '.', rel: 'src/m.ts', text: code, sk, sec, fewshot: [], lessons: '', useWhy: false };
const mk = (...answers) => { const q = [...answers]; const calls = []; return { calls, call: async (cfg, msgs) => { calls.push(msgs); return { text: q.shift() ?? '', tokens: 10, ms: 5 }; } }; };

test('exports exist', () => {
  for (const n of ['PROMPT_VERSION_T2', 'TEMPLATES', 'loadFewshot', 'whySources', 'buildSectionPrompt', 'genSection', 'refineSection', 'genGist']) assert.ok(n in G, n);
  assert.deepEqual(G.loadFewshot('no/such/dir', 'ts-module'), []);
});

test('buildSectionPrompt: two messages, anchor instruction, section code', () => {
  const m = G.buildSectionPrompt({ rel: 'src/m.ts', ftype: 'ts-module', sk, sec, sectionText: code, why: { commits: ['fix thing'], ids: [], comments: [] }, fewshot: [], lessons: 'be brief', useWhy: true });
  assert.equal(m.length, 2);
  assert.match(m[0].content, /\{fn:/);
  assert.match(m[1].content, /step3/);
  assert.match(m[1].content, /fix thing/);
  const n = G.buildSectionPrompt({ rel: 'src/m.ts', ftype: 'ts-module', sk, sec, sectionText: code, why: { commits: ['fix thing'], ids: [], comments: [] }, fewshot: [], useWhy: false });
  assert.ok(!/fix thing/.test(n[1].content));
});

test('genSection drops only the bad sentence, no repair call when clean', async () => {
  const { call, calls } = mk('It adds numbers in steps via {fn:step1}. It also uses `bogusName` internally.');
  const r = await G.genSection({}, ctx, { call });
  assert.match(r.notes, /\{fn:step1\}/);
  assert.ok(!/bogusName/.test(r.notes));
  assert.equal(r.src, 'model');
  assert.equal(r.sha, sec.sha);
  assert.equal(calls.length, 1);
});

test('genSection: nothing survives -> det with empty notes; flagged triggers one repair', async () => {
  const bad = mk('Uses `zzOne` and `zzTwo`.');
  const r = await G.genSection({}, ctx, { call: bad.call });
  assert.equal(r.notes, '');
  assert.equal(r.src, 'det');
  const fl = mk('{fn:step1} takes 5 arguments.', 'It sums its inputs.');
  const r2 = await G.genSection({}, ctx, { call: fl.call });
  assert.equal(fl.calls.length, 2);
  assert.match(r2.notes, /sums its inputs/);
  assert.equal(r2.verify.repaired, true);
});

test('refineSection: UNCHANGED keeps old notes', async () => {
  const { call } = mk('UNCHANGED');
  const r = await G.refineSection({}, { ...ctx, oldNotes: 'Old note here.', sectionDiff: '+x' }, { call });
  assert.equal(r.unchanged, true);
  assert.equal(r.notes, 'Old note here.');
});

test('genGist: sentence drop, det fallback', async () => {
  const a = mk('Adds numbers step by step. Calls weirdThing.');
  const r = await G.genGist({}, '.', 'src/m.ts', code, { call: a.call });
  assert.equal(r.src, 'model');
  assert.ok(!/weirdThing/.test(r.l0));
  const b = mk('Uses qqAlpha.', 'Uses qqBeta.');
  const r2 = await G.genGist({}, '.', 'src/m.ts', code, { call: b.call });
  assert.equal(r2.src, 'det');
  assert.ok(r2.l0.length > 0);
});
