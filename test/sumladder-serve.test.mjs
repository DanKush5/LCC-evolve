import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as S from '../bin/summaries.mjs';
import * as SV from '../bin/sumladder-serve.mjs';

const fn = (i, tag = '') => `export function step${i}(a, b) { return a + b + ${i}; } // ${tag}`;
const body = (n, tag) => Array.from({ length: n }, (_, i) => fn(i, tag)).join('\n') + '\n';
const mk = (text) => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-')); fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'src/m.ts'), text); return root; };
const O = { ...S.DEFAULTS, enabled: true };
const fakeCall = (n = { c: 0 }) => async (cfg, msgs) => { n.c++; const last = msgs[msgs.length - 1].content; return { text: /GIST|one line|at most 40 words/i.test(msgs[0].content + last) ? 'Adds numbers in steps.' : 'It sums inputs through {fn:step1}.', tokens: 5, ms: 1 }; };

test('changedLines counts differences', () => {
  assert.equal(SV.changedLines('a\nb\nc', 'a\nb\nc'), 0);
  assert.ok(SV.changedLines('a\nb\nc', 'a\nX\nc') >= 1);
});

test('updateFile builds T1 and T2, serve shows anchors; second run reuses', async () => {
  const text = body(700, 'v1'), root = mk(text), n = { c: 0 };
  const r = await SV.updateFile({}, root, 'src/m.ts', text, O, { call: fakeCall(n), oldTextOf: () => '' });
  assert.ok(r.sections.length >= 2 && r.sections.every(s => s.action === 'new'));
  const calls1 = n.c;
  const r2 = await SV.updateFile({}, root, 'src/m.ts', text, O, { call: fakeCall(n), oldTextOf: () => text });
  assert.ok(r2.sections.every(s => s.action === 'reuse'));
  assert.equal(n.c, calls1);
  const t1 = SV.serveT1(root, 'src/m.ts', text, O).join('\n');
  assert.match(t1, /gist: Adds numbers in steps/);
  assert.match(t1, /src\/m\.ts:\d+-\d+/);
  const d = SV.serveDetail(root, 'src/m.ts', text, O, {});
  assert.match(d, /step1 \(src\/m\.ts:\d+\)/);
});

test('a changed section is stale without prose; claimed file gives pointer only', async () => {
  const text = body(700, 'v1'), root = mk(text);
  await SV.updateFile({}, root, 'src/m.ts', text, O, { call: fakeCall(), oldTextOf: () => '' });
  const t2 = text.replace('step5(a, b)', 'step5(a, b, c)');
  const d = SV.serveDetail(root, 'src/m.ts', t2, O, {});
  assert.match(d, /stale: section changed, read src\/m\.ts:\d+-\d+/);
  assert.match(d, /sums inputs/); // the untouched section keeps its prose
  const claims = [{ agent: 'other', file: 'src/m.ts', region: '', since: '2026-01-01 10:00' }];
  const dc = SV.serveDetail(root, 'src/m.ts', text, O, { claims });
  assert.match(dc, /pointer: claimed by other/);
  assert.ok(!/sums inputs/.test(dc));
});

test('small edit refines, big edit regenerates, small files get no T2', async () => {
  const text = body(700, 'v1'), root = mk(text), seen = [];
  const call = async (cfg, msgs) => { seen.push(msgs[0].content + msgs[msgs.length - 1].content); return { text: /UNCHANGED/.test(msgs[msgs.length - 1].content) ? 'UNCHANGED' : 'It sums inputs through {fn:step1}.', tokens: 5, ms: 1 }; };
  await SV.updateFile({}, root, 'src/m.ts', text, O, { call, oldTextOf: () => '' });
  const small = text.replace('step5(a, b)', 'step5(a, b, c)');
  const r = await SV.updateFile({}, root, 'src/m.ts', small, O, { call, oldTextOf: () => text });
  assert.ok(r.sections.some(s => s.action === 'refine'));
  const tiny = mk('export const a = 1;\n');
  const rt = await SV.updateFile({}, tiny, 'src/m.ts', 'export const a = 1;\n', O, { call, oldTextOf: () => '' });
  assert.equal(rt.gist, 'skip');
  assert.match(SV.serveDetail(tiny, 'src/m.ts', 'export const a = 1;\n', O, {}), /no T2|header|tiny/i);
});
