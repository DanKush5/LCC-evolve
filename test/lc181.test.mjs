// Brief 181: citer parsing + evidence, absolute new-file / Done-when checks, attempt budget, tiny-edit routing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as v4 from '../bin/loopv4.mjs';
import * as c3 from '../bin/chainv3.mjs';
import * as lib from '../bin/library.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc181-')));

test('parseCiter: strict JSON, fences, unknown ids, shown set, violated wins', () => {
  const shown = ['r-1', 'r-2', 'r-3'];
  assert.deepEqual(v4.parseCiter('{"followed":["r-1"],"violated":["r-2"]}', shown), { ok: true, followed: ['r-1'], violated: ['r-2'] });
  assert.deepEqual(v4.parseCiter('```json\n{"followed":["r-1","r-9"],"violated":[]}\n```', shown), { ok: true, followed: ['r-1'], violated: [] });
  assert.deepEqual(v4.parseCiter('{"followed":["r-1","r-2"],"violated":["r-2","r-2"]}', shown), { ok: true, followed: ['r-1'], violated: ['r-2'] });
  for (const bad of ['', 'no json here', '{not json}', '{"x":1}', '[1,2]', null]) assert.equal(v4.parseCiter(bad, shown).ok, false);
  assert.deepEqual(v4.parseCiter('{"followed":["r-7"]}', shown), { ok: true, followed: [], violated: [] });
  assert.match(v4.citerTaskText({ brief: 'b', diff: 'd', rules: '1. r-1 rule' }), /role: judge[\s\S]*r-1 rule/);
});

test('applyEvidence: violated is negative evidence; imports and citeLine:false excluded', () => {
  const mkLib = () => ({ rules: [lib.newRule({ id: 'r-aaaa', shelf: 'repo', when: 'When changing food reserves in the economy', rule: 'Call adjustFood instead of setting it.', scope: { areas: [] }, refs: [] }), lib.newRule({ id: 'r-bbbb', shelf: 'repo', when: 'When writing sims in tools', rule: 'Print PASS and FAIL lines.', scope: { areas: [] }, refs: [] })], get(id) { return this.rules.find(r => r.id === id); } });
  const ep = o => ({ v: 1, retrieved: ['r-aaaa', 'r-bbbb'], cited: ['r-bbbb'], violated: ['r-aaaa', 'r-zzzz'], exchanges: [], candidates: [{ n: 1, checks: 'pass', picked: true }], outcome: 'PASS', ...o });
  let l = mkLib(), e = ep({}), out = lib.applyEvidence(l, e);
  assert.equal(l.get('r-aaaa').ev.neg, 1); assert.equal(l.get('r-aaaa').ev.cited, 1); assert.equal(l.get('r-aaaa').ev.pos, 0);
  assert.equal(l.get('r-bbbb').ev.pos, 1); assert.equal(out.neg, 1);
  assert.ok(e.harm.some(h => h.rule === 'r-aaaa' && /violated/.test(h.why)));
  l = mkLib(); lib.applyEvidence(l, ep({ citeLine: false })); assert.equal(l.get('r-aaaa').ev.neg, 0);
  l = mkLib(); lib.applyEvidence(l, ep({ source: 'import' })); assert.equal(l.get('r-aaaa').ev.neg, 0);
});

test('attemptBudget: default 3, front matter override, PASS entries do not count', () => {
  const f = { result: 'ESCALATE' };
  assert.deepEqual(v4.attemptBudget({}, []), { exhausted: false, attempts: 0, max: 3 });
  assert.deepEqual(v4.attemptBudget({}, undefined), { exhausted: false, attempts: 0, max: 3 });
  assert.equal(v4.attemptBudget({}, [f, f, { result: 'FAIL' }]).exhausted, true);
  assert.equal(v4.attemptBudget({}, [f, f, { result: 'PASS' }]).exhausted, false);
  assert.deepEqual(v4.attemptBudget({ attempts: '5' }, [f, f, f, f]), { exhausted: false, attempts: 4, max: 5 });
  assert.equal(v4.attemptBudget({ attempts: '1' }, [f]).exhausted, true);
  assert.equal(v4.attemptBudget({}, [f, f], { maxAttempts: 2 }).exhausted, true);
  assert.match(v4.budgetNote({ attempts: 3, max: 3 }), /^WRONG: 3 attempts failed[\s\S]*SUGGEST: change approach/);
});

test('isTiny routing', () => {
  assert.equal(v4.isTiny({ tiny: 'true' }, 'x'.repeat(2000)), true);
  assert.equal(v4.isTiny({ tiny: 'false', allow: ['a.ts'] }, 'Rename foo to bar.'), false);
  assert.equal(v4.isTiny({ allow: ['a.ts'] }, 'Rename the function foo to bar in a.ts.'), true);
  assert.equal(v4.isTiny({ allow: ['a.ts', 'b.ts', 'c.ts'] }, 'Rename foo to bar.'), false);
  assert.equal(v4.isTiny({ allow: ['a.ts'] }, 'Rename foo to bar. ' + 'detail '.repeat(100)), false);
  assert.equal(v4.isTiny({ allow: ['a.ts'] }, 'Implement the new market panel with filters.'), false);
  assert.equal(v4.isTiny({ allow: ['a.ts'], continue: 'x.md' }, 'Rename foo to bar.'), false);
  assert.equal(v4.isTiny({ allow: ['a.ts'], careful: 'on' }, 'Rename foo to bar.'), false);
  assert.equal(v4.isTiny({ allow: [] }, 'Rename foo to bar.'), false);
});

test('newFileRefs: path, basename, stem (npm run sim <name>)', () => {
  const nf = ['tools/sims/wave5_feedback_deny.ts'];
  assert.equal(c3.newFileRefs('npm run sim wave5_feedback_deny', nf).length, 1);
  assert.equal(c3.newFileRefs('npx tsx tools/sims/wave5_feedback_deny.ts', nf).length, 1);
  assert.equal(c3.newFileRefs('npm run sim other_thing', nf).length, 0);
  assert.equal(c3.newFileRefs('npm run typecheck', nf).length, 0);
  assert.equal(c3.newFileRefs('npm run sim wave5_feedback_deny', []).length, 0);
});

// fixture: the 07-sim-deny case. A NEW sim file fails; the same command fails on the base tree (file missing) => used to be BLIND/PASS.
function fixture() {
  const base = tmp(), scr = tmp();
  fs.writeFileSync(path.join(scr, 'sim_deny_x.cjs'), 'console.log("FAIL one"); process.exit(1);');
  fs.writeFileSync(path.join(scr, 'old_sim.cjs'), 'console.log("FAIL two"); process.exit(1);');
  fs.writeFileSync(path.join(base, 'old_sim.cjs'), 'console.log("FAIL two"); process.exit(1);');
  const sem = { run: f => f() };
  const P = { checkSem: sem, o: { checkTimeoutSec: 30 }, baseRuns: new Map(), base: { sc: { dir: base }, p: Promise.resolve({ dir: base }) } };
  const D = { outputDelta: (a, b) => (a === b ? [] : ['delta']), newErrorLines: () => [] };
  return { P, D, S: { dir: scr, newRel: ['sim_deny_x.cjs'] } };
}
const node = `"${process.execPath}"`;
test('runChecks: failing new-file check is FAIL (not BLIND), pre-existing failure stays non-FAIL, Done-when is absolute', async () => {
  const { P, D, S } = fixture();
  const [a] = await c3.runChecks(D, P, S, [`${node} sim_deny_x.cjs`]);
  assert.equal(a.verdict, 'FAIL'); assert.match(a.detail, /NEW file/); assert.equal(c3.gateOk([a]), false);
  const [b] = await c3.runChecks(D, P, { ...S, newRel: [] }, [`${node} old_sim.cjs`]);
  assert.notEqual(b.verdict, 'FAIL'); // fails on the base tree too, same output: pre-existing
  P.baseRuns = new Map(); P.absCmds = new Set([`${node} old_sim.cjs`]);
  const [c] = await c3.runChecks(D, P, { ...S, newRel: [] }, [`${node} old_sim.cjs`]);
  assert.equal(c.verdict, 'FAIL'); assert.match(c.detail, /Done-when/);
  const ok = await c3.runChecks(D, P, S, [`${node} -e "process.exit(0)"`]);
  assert.equal(ok[0].verdict, 'PASS');
});

test('chainv4.runChain: exhausted attempt budget escalates without starting a writer', async () => {
  const c4 = await import('../bin/chainv4.mjs');
  const dir = tmp(), home = tmp(); fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const tf = path.join(dir, '01-x.md'); fs.writeFileSync(tf, '---\nrole: coder\nallow: a.ts\n---\nDo it.\n');
  let saved = null, writers = 0;
  const D = { paths: f => ({ result: f.replace(/\.md$/, '.result.json'), diff: f.replace(/\.md$/, '.diff'), work: f + '.work', conv: f + '.conv', out: f + '.out' }),
    parseTask: raw => ({ meta: { role: 'coder', allow: ['a.ts'] }, body: raw.split('---\n')[2] }), doneWhenCommands: () => [], checkCommands: () => [],
    save: (p, r) => { saved = r; }, runWriter: async () => { writers++; return {}; } };
  const P = { o: { ...{}, maxQwenRounds: 2 }, o4: v4.v4Opts({}), home, root: dir, libP: Promise.resolve(null), learn: [] };
  const hist = [{ result: 'ESCALATE' }, { result: 'FAIL' }, { result: 'ESCALATE' }];
  const res = await c4.runChain(D, {}, tf, dir, 'a', P, { history: hist });
  assert.equal(writers, 0); assert.equal(res.status, 'ESCALATE'); assert.match(res.v3.note, /3 attempts failed/); assert.equal(res.v4.path, 'budget');
  assert.ok(!fs.existsSync(tf.replace(/\.md$/, '.episode.json')));
});
