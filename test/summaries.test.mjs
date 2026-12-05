import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as S from '../bin/summaries.mjs';
import * as Q from '../bin/sumqueue.mjs';

const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sum-'));
  const w = (rel, t) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), t); };
  const big = n => Array.from({ length: n }, (_, i) => `export function fn${i}(a: number) { return a + ${i}; }`).join('\n');
  w('systems/a.ts', `// Alpha rules: pure helpers for the economy.\n${big(80)}\n`);
  w('systems/b.ts', `import { fn1 } from './a';\n// Beta glue.\n${big(70)}\nexport const useA = () => fn1(2);\n`);
  w('docs/x.md', `# Title\nLead sentence here.\n\n## One\n${'text\n'.repeat(40)}\n## Two\n${'more\n'.repeat(40)}\n`);
  w('.env', 'TOKEN=abcdefabcdefabcdefabcdefabcdef\n');
  w('tools/llm-qa/runtime/x.js', 'x');
  for (const a of [['init'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i']]) spawnSync('git', a, { cwd: root });
  return { root, w };
};
const O = { ...S.DEFAULTS };

test('eligibility rules in order', () => {
  assert.equal(S.eligiblePath('a/b.png').ok, false);
  assert.equal(S.eligiblePath('node_modules/x/y.js').ok, false);
  assert.equal(S.eligiblePath('App.before-fire.tsx').ok, false);
  assert.equal(S.eligiblePath('tools/llm-qa/runtime/node_modules/a.js').ok, false);
  assert.equal(S.eligiblePath('tools/llm-qa/runtime/z.js').ok, false);
  assert.equal(S.eligiblePath('.env.local').ok, false);
  assert.equal(S.eligiblePath('x/signing.pem').ok, false);
  assert.equal(S.eligiblePath('systems/a.ts').ok, true);
  assert.equal(S.eligible('a.ts', Buffer.from('ab\0cd')).ok, false);
  assert.equal(S.eligible('a.ts', 'AKIAABCDEFGHIJKLMNOP\n' + 'y\n'.repeat(80)).reason, 'secret pattern in content');
  assert.equal(S.eligible('small.ts', 'export const a = 1;\n').cls, 'tiny');
  const data = Array.from({ length: 200 }, (_, i) => `  { "id": ${i}, "name": "n${i}" },`).join('\n');
  assert.equal(S.eligible('t.ts', 'export const T = [\n' + data + '\n];\n').cls, 'data');
});

test('deterministic indexes: headings, regions, symbols', () => {
  const md = S.mdSections('# T\n```\n# not\n```\n## A\nx\n### A1\ny\n## B\nz\n');
  assert.deepEqual(md.map(e => [e.name, e.start, e.end]), [['T', 1, 10], ['A', 5, 8], ['A1', 7, 8], ['B', 9, 10]]);
  const rg = S.regions('a\n// #region foo: does foo\nx\n// #region bar\ny\n// #endregion\n// #endregion\n');
  assert.deepEqual(rg.map(e => [e.name, e.start, e.end, e.desc]), [['foo', 2, 7, 'does foo'], ['bar', 4, 6, '']]);
  const ix = S.indexOf('export function foo() {\n  return 1;\n}\nexport const bar = 2;\n', 'a.ts');
  assert.ok(ix.some(e => e.name === 'foo' && e.start === 1));
  assert.match(S.detL0('// Alpha rules.\nexport function foo() {}\n', 'a.ts'), /Alpha rules.*exports foo/);
});

test('verifier: invented names fail, real ones pass; one repair then deterministic fallback', async () => {
  const text = 'export function adjustFood() {}\n'.repeat(3);
  assert.equal(S.verifyL0('Adjusts food reserves via `adjustFood`.', text, 'systems/a.ts').ok, true);
  const bad = S.verifyL0('Calls makeSoup_now twice.', text, 'systems/a.ts');
  assert.equal(bad.ok, false); assert.deepEqual(bad.bad, ['makeSoup_now']);
  let n = 0;
  const call = async () => ({ text: ++n === 1 ? 'Uses makeSoup_now.' : 'Food adjustment helper.', tokens: 10, ms: 5 });
  const r = await S.genL0({}, '/x', 'systems/a.ts', text, { call });
  assert.equal(r.src, 'model'); assert.equal(r.verify.repaired, true); assert.equal(r.calls, 2); assert.equal(r.l0, 'Food adjustment helper.');
  const r2 = await S.genL0({}, '/x', 'systems/a.ts', text, { call: async () => ({ text: 'Uses makeSoup_now.', tokens: 1, ms: 1 }) });
  assert.equal(r2.src, 'det'); assert.equal(r2.verify.fellBack, true);
  await assert.rejects(() => S.genL0({}, '/x', 'a.ts', text, { call: async () => { throw new Error('down'); } }), /model call failed/);
});

test('store: fresh, stale marking, claims withhold the summary', async () => {
  const { root, w } = mk();
  const rel = 'systems/a.ts', text = fs.readFileSync(path.join(root, rel), 'utf8');
  S.putRec(root, rel, await S.genL0({}, root, rel, text, { call: async () => ({ text: 'Alpha economy helpers.', tokens: 1, ms: 1 }) }));
  let v = S.view(root, rel, O);
  assert.equal(v.state, 'fresh'); assert.equal(v.l0, 'Alpha economy helpers.');
  w(rel, text + '// more\n');
  v = S.view(root, rel, O); assert.equal(v.state, 'stale'); assert.match(v.l0, /\(stale: from [0-9a-f]{7}\)$/);
  assert.match(S.viewText(S.view(root, rel, O, { useCache: false })), /\[deterministic\]/);
  const cl = [{ agent: 'lead-x', file: rel, since: '2026-12-04T01:02:00Z', lastSeen: new Date().toISOString() }];
  v = S.view(root, rel, O, { claims: cl });
  assert.match(S.viewText(v), /CLAIMED by lead-x since 01:02: summary withheld; read systems\/a\.ts/);
  assert.doesNotMatch(S.viewText(v), /Alpha economy/);
  assert.equal(S.claimFor([{ agent: 'z', file: 'systems/' }], 'systems/a.ts').agent, 'z');
});

test('pack: named files + importers, claimed -> pointer only, within budget', () => {
  const { root } = mk();
  const cl = [{ agent: 'lead-y', file: 'systems/b.ts', since: '2026-12-04T01:00:00Z', lastSeen: new Date().toISOString() }];
  const p = S.buildPack(root, 'Edit systems/a.ts and systems/b.ts; see docs/x.md', O, { useCache: false, claims: cl });
  assert.match(p.text, /systems\/a\.ts \(81 l\)/);
  assert.match(p.text, /systems\/b\.ts  POINTER CLAIMED by lead-y/);
  assert.match(p.text, /docs\/x\.md/);
  assert.ok(p.tokens <= 2000);
  const small = S.buildPack(root, 'systems/a.ts docs/x.md', O, { useCache: false, budget: 120 });
  assert.ok(small.tokens <= 130, 'budget respected, got ' + small.tokens);
  const g = S.importGraph(root, S.trackedFiles(root));
  assert.deepEqual([...g.get('systems/a.ts')], ['systems/b.ts']);
  const m = S.mapDir(root, 'systems', O, { useCache: false });
  assert.match(m.text, /^systems\/: 2 files/);
});

test('queue: priority order, debounce, claims, hourly refresh, drop vanished, retry cap', () => {
  const { root } = mk();
  const now = Date.now() + 3600e3 * 2; // files look older than the debounce
  Q.enqueue(root, 'systems/b.ts', 5, { now }); Q.enqueue(root, 'systems/a.ts', 3, { now }); Q.enqueue(root, 'docs/x.md', 1, { now });
  Q.enqueue(root, '.env', 1); Q.enqueue(root, 'gone.ts', 2, { now });
  assert.equal(Q.readQueue(root).items.some(i => i.path === '.env'), false);
  assert.equal(Q.pickNext(root, O, { now }).path, 'docs/x.md');
  assert.equal(Q.pickNext(root, O, { now, claims: [{ agent: 'a', file: 'docs/x.md', lastSeen: new Date(now).toISOString() }] }).path, 'systems/a.ts');
  assert.equal(Q.readQueue(root).items.some(i => i.path === 'gone.ts'), false);
  assert.equal(Q.pickNext(root, O, { now: Date.now() }).path, 'docs/x.md', 'P1 ignores debounce');
  Q.done(root, 'docs/x.md');
  assert.equal(Q.pickNext(root, O, { now: Date.now() }), null, 'P3/P5 wait for the 10 min debounce');
  S.putRec(root, 'systems/a.ts', { path: 'systems/a.ts', blobSha: 'f'.repeat(40), l0: 'x', src: 'det', createdAt: new Date(now).toISOString(), level: 0 });
  assert.equal(Q.pickNext(root, O, { now: now + 60e3 }).path, 'systems/b.ts', 'refreshed within the hour is skipped (P3)');
  for (let i = 0; i < 3; i++) Q.fail(root, 'systems/b.ts');
  assert.equal(Q.pickNext(root, O, { now }), null);
});

test('gates: idle slots only, max fill, KV, alert, budget, server', () => {
  const run = (n, prio) => Array.from({ length: n }, (_, i) => ({ id: String(prio) + i, state: 'running', prio, ctx: 10000 }));
  const base = { up: true, entries: [], cap: 8, pool: 183000, reserve: 20000, alerts: [], spentSlotSec: 0 };
  assert.equal(Q.gates(base, O).ok, true);
  assert.match(Q.gates({ ...base, up: false }, O).why, /server down/);
  assert.match(Q.gates({ ...base, entries: [{ state: 'queued' }] }, O).why, /normal ticket/);
  assert.match(Q.gates({ ...base, entries: run(8, undefined) }, O).why, /no idle slot/);
  assert.match(Q.gates({ ...base, entries: run(4, 'fill') }, O).why, /max 4/);
  assert.equal(Q.gates({ ...base, entries: [{ state: 'queued', prio: 'fill' }] }, O).ok, true, 'fill tickets do not block fill');
  assert.match(Q.gates({ ...base, entries: run(7, undefined) }, O).why, /KV headroom/);
  assert.match(Q.gates({ ...base, alerts: [{ key: 'vram-rise', ts: Date.now() }] }, O).why, /alert/);
  assert.equal(Q.gates({ ...base, alerts: [{ key: 'vram-info', ts: Date.now() }] }, O).ok, true);
  assert.equal(Q.gates({ ...base, alerts: [{ key: 'throttle' }] }, O).ok, true);
  assert.match(Q.gates({ ...base, spentSlotSec: 2 * 3600 }, O).why, /daily budget/);
});

test('watcher activity: fill entries are excluded; fill window masks server signals only briefly', () => {
  const entries = [{ state: 'running', prio: 'fill' }, { state: 'queued', prio: 'fill' }, { state: 'running' }];
  assert.equal(Q.normalEntries(entries).length, 1);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sumhome-'));
  assert.equal(Q.fillActive(home), false);
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.writeFileSync(Q.stateFiles(home).act, JSON.stringify({ running: 0, at: 1000 }));
  assert.equal(Q.fillActive(home, 90000, 1000 + 60000), true);
  assert.equal(Q.fillActive(home, 90000, 1000 + 120000), false);
});

test('poll: new file enqueues P2; summaries default off', () => {
  const { root, w } = mk();
  Q.pollRepo(root, O);
  w('systems/new.ts', 'export const a = 1;\n');
  const r = Q.pollRepo(root, O);
  assert.ok(r.added >= 1);
  assert.equal(Q.readQueue(root).items.find(i => i.path === 'systems/new.ts').prio, 2);
  assert.equal(S.sumOpts({}).enabled, false);
});
