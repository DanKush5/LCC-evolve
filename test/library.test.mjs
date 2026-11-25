// Library v2: filter, support merge, evidence + flags, op validation, retrieval, staleness, importer, migration, version switch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as lib from '../bin/library.mjs';
import * as lt from '../bin/libtools.mjs';
import { loadConfig } from '../bin/lc.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcl-')));
const mk = () => { const root = tmp(), home = tmp(); fs.mkdirSync(path.join(root, 'systems'), { recursive: true }); fs.writeFileSync(path.join(root, 'systems', 'food.ts'), 'export function adjustFood() {}\n'); return { root, home }; };
const exists = (r) => !/missing/i.test(r);
const cfg = { library: { autoReview: false } };
const put = (e, f) => lib.withLib(e.root, e.home, l => f(l));
const rule = (o = {}) => lib.newRule({ shelf: 'repo', when: 'When changing food reserves in the economy', rule: 'Call `adjustFood` instead of setting the stockpile directly.', scope: { areas: ['systems/food.ts'] }, ...o });
const episode = (o = {}) => ({ v: 1, task: 't1', session: 's', wave: 'w1', repo: '', t: new Date().toISOString(), brief: 'change food reserves', allow: ['systems/food.ts'], role: 'coder', kind: 'fix', retrieved: [], cited: [], candidates: [{ n: 1, checks: 'pass', findings: 0, rounds: 1, picked: true }], exchanges: [], outcome: 'PASS', ...o });
const writeEp = (e, ep) => { const f = path.join(e.root, `ep-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify(ep)); return f; };
const goodProposal = { when: 'When adding a tunable value in a new table', rule: 'Register every new tuning table in the settings module so it can be changed at runtime.', shelf: 'repo', scope: { kinds: ['fix'] } };
const builderAns = o => '```json\n' + JSON.stringify({ card: { mistake: 'm', cause: 'c', fix: 'f', proof: 'p' }, proposals: [goodProposal], notes: [], ...o }) + '\n```';

test('filter: length, code, when, missing refs, global with repo paths moves to repo', () => {
  const e = mk(), l = new lib.Lib(e.root, e.home).load(), env = { root: e.root, exists };
  const f = p => lib.filterProposal(p, env, l);
  assert.equal(f({ ...goodProposal, rule: 'x'.repeat(301) }).ok, false);
  assert.equal(f({ ...goodProposal, rule: 'Use this:\n```ts\nfoo()\n```' }).ok, false);
  assert.equal(f({ ...goodProposal, when: '' }).ok, false);
  assert.match(f({ ...goodProposal, rule: 'Call `missingThing` first.' }).reason, /ref does not exist/);
  const g = f({ when: 'When editing food code', rule: 'See `systems/food.ts` for the helper.', shelf: 'global' });
  assert.equal(g.ok, true); assert.equal(g.p.shelf, 'repo'); assert.equal(g.moved, true);
  assert.equal(f({ when: 'When writing edit blocks', rule: 'Keep each SEARCH block short and unique in the file.', shelf: 'global' }).p.shelf, 'global');
});

test('near-duplicates merge into pending (support +1, card attached) and into active rules', () => {
  const e = mk(), l = new lib.Lib(e.root, e.home).load();
  const src = { repo: e.root, task: 'a', episode: 'x' };
  const p1 = lib.filterProposal(goodProposal, { root: e.root, exists }, l).p;
  assert.equal(lib.enqueue(l, p1, { mistake: '1' }, src).how, 'added');
  assert.equal(lib.enqueue(l, p1, { mistake: '2' }, { ...src, task: 'b' }).how, 'merged-pending');
  assert.equal(l.pending.length, 1); assert.equal(l.pending[0].support, 2); assert.equal(l.pending[0].cards.length, 2);
  l.rules.push(rule({ when: 'When writing a long process rule about unrelated widgets', rule: 'Widgets must always frobnicate the gadgets before sprocket assembly starts.' }));
  const act = l.rules[0];
  const p2 = { when: act.when, rule: act.rule, shelf: 'repo', scope: {} };
  assert.equal(lib.enqueue(l, p2, null, src).how, 'merged-active'); assert.equal(act.support, 2);
});

test('evidence: shown/cited/pos, invalid citations ignored, harm -> neg + episode.harm', () => {
  const e = mk();
  put(e, l => { l.rules.push(rule({ id: 'r-aaaa' }), rule({ id: 'r-bbbb', when: 'When writing unrelated interface layout code', rule: 'Keep layouts fluid.', scope: { areas: [] }, refs: [] })); });
  const ep = episode({ retrieved: ['r-aaaa', 'r-bbbb', 'r-zzzz'], cited: ['r-aaaa', 'r-nope'] });
  const l = lib.loadLib(e.root, e.home); const out = lib.applyEvidence(l, ep);
  assert.deepEqual([out.shown, out.cited, out.pos, out.neg], [2, 1, 1, 0]);
  assert.equal(l.get('r-aaaa').ev.pos, 1); assert.equal(l.get('r-bbbb').ev.cited, 0);
  const ep2 = episode({ retrieved: ['r-aaaa'], cited: ['r-aaaa'], exchanges: [{ cand: 1, round: 1, source: 'check', flagged: 'typecheck failed in systems/food.ts:4' }], candidates: [{ n: 1, checks: 'fail', picked: true }] });
  const o2 = lib.applyEvidence(l, ep2);
  assert.equal(o2.neg, 1); assert.equal(ep2.harm[0].rule, 'r-aaaa'); assert.equal(l.get('r-aaaa').ev.neg, 1);
});

test('flags: should-have-prevented, retrieval-miss, useless, bad', () => {
  const e = mk(); const l = new lib.Lib(e.root, e.home).load();
  l.rules.push(rule({ id: 'r-shp' }), rule({ id: 'r-miss', when: 'When adding pottery kiln glaze recipes to the catalogue', rule: 'Glaze recipes go in the catalogue table.', scope: {}, refs: [] }), rule({ id: 'r-use', when: 'When doing something else entirely about menus', rule: 'Menus need titles.', scope: {}, refs: [] }), rule({ id: 'r-bad', when: 'When touching bad rule zone', rule: 'Be bad.', scope: {}, refs: [] }));
  l.get('r-use').ev = { shown: 15, cited: 0, pos: 0, neg: 0 }; l.get('r-bad').ev = { shown: 8, cited: 7, pos: 0, neg: 4 };
  const ep = episode({ retrieved: ['r-shp', 'r-use', 'r-bad'], cited: ['r-shp'], exchanges: [{ cand: 1, round: 1, source: 'review', flagged: '[medium] pottery kiln glaze recipes were put in the wrong table; food reserves in the economy changed wrongly' }] });
  lib.applyEvidence(l, ep);
  const has = (id, t) => l.get(id).flags.some(f => f.type === t);
  assert.ok(has('r-shp', 'refine')); assert.ok(has('r-miss', 'rescope')); assert.ok(has('r-use', 'retire')); assert.ok(has('r-bad', 'refine'));
  l.get('r-bad').revisions = 2; lib.applyEvidence(l, episode({ retrieved: ['r-bad'] })); assert.ok(has('r-bad', 'retire'));
});

test('ops: accept/merge/reject validated; illegal ops refused; revision cap; global shelf rejects repo paths', () => {
  const e = mk(); const l = new lib.Lib(e.root, e.home).load(); const env = { exists };
  const src = [{ repo: e.root, task: 'a', episode: 'x' }];
  l.pending.push({ pid: 'p-1', p: { ...goodProposal, scope: lib.newRule({ scope: {} }).scope }, support: 2, cards: [], sources: src, repos: [e.root] }, { pid: 'p-2', p: { ...goodProposal, scope: {} }, support: 1, cards: [], sources: src }, { pid: 'p-3', p: { ...goodProposal, scope: {} }, support: 1, cards: [], sources: src });
  const r = lib.applyOps(l, [
    { op: 'accept', pid: 'p-1', rule: 'Register new tuning tables in the settings module.', when: 'When adding a tuning table', shelf: 'repo', scope: { areas: ['systems/food.ts'] } },
    { op: 'accept', pid: 'p-2', rule: 'Edit `systems/food.ts` always.', when: 'When editing', shelf: 'global' },
    { op: 'accept', pid: 'p-2', rule: 'y'.repeat(400), when: 'x', shelf: 'repo' },
    { op: 'accept', pid: 'p-nope' }, { op: 'bogus' }, 'str',
    { op: 'reject', pid: 'p-3', reason: 'one-off' },
  ], env);
  assert.equal(r.applied.length, 2); assert.equal(r.rejected.length, 5);
  assert.match(r.rejected[0].reason, /global rule names repo path/);
  const act = l.active()[0]; assert.equal(act.support, 2); assert.equal(act.shelf, 'repo');
  assert.equal(l.pending.length, 1);
  assert.equal(lib.applyOps(l, [{ op: 'refine', id: act.id, rule: 'New text about tuning tables.' }], env).rejected.length, 1, 'no refine flag');
  lib.addFlag(act, 'refine', 'x');
  assert.equal(lib.applyOps(l, [{ op: 'refine', id: act.id, rule: 'Register tuning tables in settings, then document them.' }], env).applied.length, 1);
  assert.equal(act.revisions, 1); assert.equal(act.ev.cited, 0);
  lib.addFlag(act, 'refine', 'x'); lib.applyOps(l, [{ op: 'refine', id: act.id, rule: 'Register tuning tables in settings, second revision.' }], env);
  lib.addFlag(act, 'refine', 'x');
  const cap = lib.applyOps(l, [{ op: 'refine', id: act.id, rule: 'Third revision must not pass.' }], env);
  assert.match(cap.rejected[0].reason, /revision cap/);
  assert.equal(lib.applyOps(l, [{ op: 'retire', id: act.id, reason: 'cap' }], env).applied.length, 1); assert.equal(act.status, 'retired');
});

test('ops: promote needs repos or general, merge of rules, rescope needs flag, reorganize', () => {
  const e = mk(); const l = new lib.Lib(e.root, e.home).load(); const env = { exists };
  const r1 = rule({ id: 'r-1', rule: 'Keep each SEARCH block short and unique.', when: 'When writing SEARCH blocks', scope: {}, refs: [], sources: [{ repo: 'a' }] }), r2 = rule({ id: 'r-2', rule: 'SEARCH blocks must be unique.', when: 'When writing SEARCH blocks', scope: {}, refs: [] });
  l.rules.push(r1, r2);
  assert.match(lib.applyOps(l, [{ op: 'promote', id: 'r-1', rule: 'Keep SEARCH blocks short and unique.', when: 'When writing SEARCH blocks' }], env).rejected[0].reason, />= 2 repos/);
  const p = lib.applyOps(l, [{ op: 'promote', id: 'r-1', general: true, rule: 'Keep SEARCH blocks short and unique.', when: 'When writing SEARCH blocks' }], env);
  assert.equal(p.applied.length, 1); assert.equal(l.rules.find(x => x.shelf === 'global').status, 'active'); assert.equal(r1.status, 'retired');
  assert.equal(lib.applyOps(l, [{ op: 'rescope', id: 'r-2', when: 'When writing edit blocks' }], env).rejected.length, 1);
  lib.addFlag(r2, 'rescope', 'miss');
  assert.equal(lib.applyOps(l, [{ op: 'rescope', id: 'r-2', when: 'When writing edit blocks' }], env).applied.length, 1);
  const gid = l.rules.find(x => x.shelf === 'global').id;
  assert.equal(lib.applyOps(l, [{ op: 'reorganize', ids: [gid], scope: { areas: ['a/'] } }], env).rejected.length, 1);
  assert.equal(lib.applyOps(l, [{ op: 'reorganize', ids: ['r-2'], scope: { areas: ['systems/'] } }], env).applied.length, 1);
  l.rules.push(rule({ id: 'r-3', when: 'When writing SEARCH blocks twice', rule: 'Blocks unique.', scope: {}, refs: [] }));
  assert.equal(lib.applyOps(l, [{ op: 'merge', ids: ['r-2', 'r-3'], rule: 'Blocks must be unique.' }], env).applied.length, 1);
  assert.equal(l.get('r-3').status, 'retired');
});

test('learnFromEpisode: mock builder -> pending with card; idempotent; builder skipped without exchanges', async () => {
  const e = mk(); let calls = 0;
  const builderRunner = async () => { calls++; return builderAns(); };
  const ex = [{ cand: 1, round: 1, source: 'review', flagged: '[high] tunable table not registered', fixDiff: '+registerTuningTable(X)', before: 'a', after: 'b' }];
  const f = writeEp(e, episode({ exchanges: ex }));
  const r = await lib.learnFromEpisode(e.root, f, cfg, { home: e.home, builderRunner, exists });
  assert.equal(r.proposals.added, 1); assert.equal(calls, 1);
  const l = lib.loadLib(e.root, e.home); assert.equal(l.pending.length, 1); assert.equal(l.pending[0].cards[0].mistake, 'm');
  assert.equal((await lib.learnFromEpisode(e.root, f, cfg, { home: e.home, builderRunner, exists })).skipped, 'already applied');
  const clean = writeEp(e, episode({ task: 't2' }));
  const r2 = await lib.learnFromEpisode(e.root, clean, cfg, { home: e.home, builderRunner, exists });
  assert.equal(calls, 1); assert.match(r2.builder, /skipped/);
  assert.ok((await lib.learnFromEpisode(e.root, path.join(e.root, 'nope.json'), cfg, { home: e.home })).error, 'never throws');
});

test('verifier RULE: lines go to pending with support 2', async () => {
  const e = mk();
  const f = writeEp(e, episode({ haiku: { called: true, notes: 'verifier fixed X', rules: ['RULE: Always register the tuning table in the settings module.'] } }));
  await lib.learnFromEpisode(e.root, f, cfg, { home: e.home, exists });
  const l = lib.loadLib(e.root, e.home); assert.equal(l.pending[0].support, 2); assert.equal(l.active().length, 0);
});

test('librarian batch with mock runner: ops applied, logged; failure changes nothing; auto librarian at 40 pending (detached)', async () => {
  const e = mk();
  const f = writeEp(e, episode({ exchanges: [{ cand: 1, round: 1, source: 'review', flagged: '[high] x', fixDiff: '' }] }));
  await lib.learnFromEpisode(e.root, f, cfg, { home: e.home, builderRunner: async () => builderAns(), exists });
  const pid = lib.loadLib(e.root, e.home).pending[0].pid;
  let seen = '';
  const ok = await lib.runLibrarian(e.root, cfg, { home: e.home, exists, runner: async p => { seen = p; return { ok: true, text: JSON.stringify({ ops: [{ op: 'accept', pid, rule: 'Register new tuning tables in the settings module.', when: 'When adding a tuning table', shelf: 'repo', scope: {} }, { op: 'retire', id: 'r-none' }] }) }; } });
  assert.equal(ok.applied.length, 1); assert.equal(ok.rejected.length, 1); assert.match(seen, /LIBRARIAN/); assert.match(seen, new RegExp(pid));
  const l = lib.loadLib(e.root, e.home); assert.equal(l.active().length, 1); assert.equal(l.pending.length, 0);
  assert.ok(fs.readFileSync(path.join(lib.repoDir(e.root), 'oplog.jsonl'), 'utf8').includes('accept'));
  assert.ok(fs.readFileSync(path.join(lib.repoDir(e.root), 'INDEX.md'), 'utf8').includes('Register new tuning'));
  assert.equal((await lib.runLibrarian(e.root, cfg, { home: e.home, runner: async () => { throw new Error('must not be called'); } })).note, 'nothing to review');
  put(e, l2 => { for (let i = 0; i < 40; i++) l2.pending.push({ pid: 'p-x' + i, p: { ...goodProposal, scope: {} }, support: 1, cards: [], sources: [], repos: [] }); });
  const f2 = writeEp(e, episode({ task: 'auto' }));
  let spawned = 0;
  lib.setLibrarianRunner(async () => ({ ok: true, text: '{"ops":[]}' }));
  const r = await lib.learnFromEpisode(e.root, f2, { library: { autoReview: true, autoLibrarian: true } }, { home: e.home, exists, spawn: () => { spawned++; } });
  lib.setLibrarianRunner(null);
  assert.ok(r.review && r.review.started === true && spawned === 1, 'librarian started detached');
  let n = 0;
  const r3 = await lib.runLibrarian(e.root, cfg, { home: e.home, maxBatches: 1, runner: async () => { n++; return { ok: false, error: 'boom' }; } });
  assert.equal(n, 1); assert.equal(r3.errors[0], 'boom'); assert.equal(lib.loadLib(e.root, e.home).pending.length >= 25, true);
});

const addRules = (e, rs) => put(e, l => { l.rules.push(...rs); });
test('retrieval: quotas, specificity, numbering, citation parsing, kind filter', () => {
  const e = mk();
  const mkr = (id, o) => rule({ id, refs: [], ...o });
  const rs = [];
  for (let i = 0; i < 6; i++) rs.push(mkr('r-f' + i, { when: `When changing food reserves variant${i}`, rule: `File rule ${i} about food reserves and stockpile.`, scope: { areas: ['systems/food.ts'] } }));
  for (let i = 0; i < 6; i++) rs.push(mkr('r-a' + i, { when: 'When changing food reserves in systems', rule: `Area rule ${i} about food reserves and stockpile.`, scope: { areas: ['systems/'] } }));
  for (let i = 0; i < 4; i++) rs.push(mkr('r-g' + i, { when: 'When changing food reserves anywhere', rule: `General rule ${i} about food reserves stockpile.`, scope: {} }));
  for (let i = 0; i < 6; i++) rs.push(mkr('r-G' + i, { shelf: 'global', when: 'When changing food reserves with typescript', rule: `Global rule ${i} food reserves stockpile.`, scope: { langs: ['typescript'] } }));
  rs.push(mkr('r-py', { shelf: 'global', when: 'When changing food reserves', rule: 'Python only food reserves rule.', scope: { langs: ['python'] } }));
  rs.push(mkr('r-test', { when: 'When changing food reserves tests', rule: 'Test kind food reserves rule.', scope: { kinds: ['test'] } }));
  rs.push(mkr('r-other', { when: 'When changing food reserves elsewhere', rule: 'Other area food reserves.', scope: { areas: ['ui/'] } }));
  addRules(e, rs);
  const profile = { langs: ['typescript'], frameworks: [] };
  const out = lib.retrieveForTask(e.root, { allow: ['systems/food.ts#region'], brief: 'fix food reserves stockpile bug', kind: 'fix', home: e.home, profile, exists: () => true });
  const cnt = p => out.ids.filter(i => i.startsWith(p)).length;
  const Q = lib.LIB_DEFAULTS.quotas; assert.equal(cnt('r-f') >= Math.min(3, Q.repoFile), true); assert.ok(cnt('r-f') <= Q.repoFile + Q.explore, 'file quota plus at most the exploration slot');
  assert.ok(!out.ids.includes('r-py') && !out.ids.includes('r-test') && !out.ids.includes('r-other'));
  assert.ok(cnt('r-a') >= 4 && cnt('r-g') >= 2 && cnt('r-G') >= 4, JSON.stringify(out.stats.fill));
  assert.ok(out.text.startsWith('1. ')); assert.ok(out.text.length <= 4000);
  assert.deepEqual(lib.parseCitations('done\nRULES USED: 1, 3, 99, r-f0', out.ids), [out.ids[0], out.ids[2], 'r-f0'].filter((x, i, a) => a.indexOf(x) === i));
  const tk = lib.retrieveForTask(e.root, { allow: ['systems/food.ts'], brief: 'tests for food reserves', kind: 'test', home: e.home, profile, exists: () => true });
  assert.ok(tk.ids.includes('r-test'));
});

test('retrieval: file-specific rule outranks equal general rule; char budget; no match -> nothing', () => {
  const e = mk();
  addRules(e, [rule({ id: 'r-file', refs: [], when: 'When changing food reserves', rule: 'File specific food reserves rule.' }), rule({ id: 'r-gen', refs: [], when: 'When changing food reserves', rule: 'General food reserves rule.', scope: {} }), rule({ id: 'r-big', refs: [], when: 'When changing food reserves', rule: 'z'.repeat(290), scope: {} })]);
  const o = lib.retrieveForTask(e.root, { allow: ['systems/food.ts'], brief: 'food reserves', home: e.home, exists: () => true });
  assert.ok(o.ids.indexOf('r-file') < o.ids.indexOf('r-gen'));
  const small = lib.retrieveForTask(e.root, { allow: ['systems/food.ts'], brief: 'food reserves', home: e.home, exists: () => true, cfg: { library: { maxPromptChars: 80 } } });
  assert.ok(small.text.length <= 100);
  assert.equal(lib.retrieveForTask(e.root, { allow: [], brief: 'completely unrelated words', home: e.home, exists: () => true }).ids.length, 0);
});

test('staleness: rule with missing refs is skipped and flagged', () => {
  const e = mk();
  addRules(e, [rule({ id: 'r-live', refs: ['adjustFood'] }), rule({ id: 'r-dead', refs: ['goneSymbol'], rule: 'Call `goneSymbol` food reserves.' })]);
  const out = lib.retrieveForTask(e.root, { allow: ['systems/food.ts'], brief: 'food reserves', home: e.home, wave: 'wX', exists: r => r !== 'goneSymbol' });
  assert.deepEqual(out.ids, ['r-live']); assert.equal(out.stats.stale, 1);
  assert.ok(lib.loadLib(e.root, e.home).get('r-dead').flags.some(f => f.type === 'stale'));
});

test('importer builds episodes from v2/v3 artefacts; migration of old .lcmem; version switch', () => {
  const e = mk(); const wd = path.join(e.root, '.lc', 'job-1', 'w1'); fs.mkdirSync(path.join(wd, 'retry'), { recursive: true });
  fs.writeFileSync(path.join(wd, '01-a.md'), '---\nrole: coder\nallow: systems/food.ts\n---\n# Task\nFix the food bug with a new sim test.\n');
  fs.writeFileSync(path.join(wd, '01-a.result.json'), JSON.stringify({ role: 'coder', status: 'OK', allow: ['systems/food.ts'], add: 10, del: 1, files: [{ rel: 'systems/food.ts' }], memUsed: ['m-abcdef'], checks: { spec: { verdict: 'FAIL', findings: ['[high] systems/food.ts:4 adjustFood not used'] }, bugs: { verdict: 'PASS', findings: [] } }, verify: { pass: true, rounds: 2, log: [{ kind: 'check', command: 'npm run typecheck', exit: 1, version: 1 }], results: [] }, triage: [{ round: 1, action: 'retry', reason: 'bad edit', outcome: 'ok' }] }));
  fs.writeFileSync(path.join(wd, 'retry', '01-a.r1.md'), '---\nrole: coder\n---\nTwo independent reviewers checked your change and reported these problems:\n- [high] use adjustFood');
  fs.writeFileSync(path.join(wd, 'retry', '01-a.r1.diff'), '+adjustFood(1)');
  fs.writeFileSync(path.join(wd, 'retry', '01-a.r1.result.json'), JSON.stringify({ status: 'OK' }));
  fs.writeFileSync(path.join(wd, '01-clean.md'), 'Do a thing\n'); fs.writeFileSync(path.join(wd, '01-clean.result.json'), JSON.stringify({ status: 'OK' }));
  fs.writeFileSync(path.join(wd, '01-a.bugs.md'), 'review'); fs.writeFileSync(path.join(wd, '01-a.out.md'), 'out');
  const mdir = path.join(e.root, '.lcmem', 'files'); fs.mkdirSync(mdir, { recursive: true }); fs.mkdirSync(path.join(e.root, '.lcmem', 'playbook'));
  fs.writeFileSync(path.join(mdir, 'systems__food.ts.md'), '# Notes\n\n- [m-abcdef] Use `adjustFood` for reserves. <!-- h:2 x:0 u:5 -->\n');
  fs.writeFileSync(path.join(e.root, '.lcmem', 'playbook', 'testing.md'), '# Playbook\n\n- [m-111111] Sims live in tools/sims. <!-- h:0 x:0 u:1 -->\n');
  const mg = lt.migrateMemory(e.root, { home: e.home }); assert.equal(mg.migrated, 2);
  assert.equal(lt.migrateMemory(e.root, { home: e.home }).migrated, 0, 'idempotent');
  const rules = lib.loadLib(e.root, e.home).rules; assert.equal(rules.every(r => r.status === 'active' && r.ev.cited === 0), true);
  assert.deepEqual(rules.find(r => r.legacy.id === 'm-abcdef').scope.areas, ['systems/food.ts']); assert.deepEqual(rules.find(r => r.legacy.id === 'm-111111').scope.kinds, ['test']);
  const s = lt.importEpisodes(e.root, { home: e.home, loopLog: path.join(e.root, 'none.jsonl') });
  assert.equal(s.episodes, 2); assert.equal(s.withExchanges, 1);
  const eps = lt.loadEpisodes(e.root).map(x => x.ep); const a = eps.find(x => x.task === '01-a');
  assert.equal(a.v, 1); assert.equal(a.outcome, 'PASS'); assert.equal(a.exchanges.some(x => x.source === 'review' && x.fixDiff.includes('adjustFood')), true);
  assert.ok(a.exchanges.some(x => x.source === 'check') && a.exchanges.some(x => x.source === 'haiku'));
  assert.equal(a.retrieved.length, 1); assert.equal(a.retrieved[0], rules.find(r => r.legacy.id === 'm-abcdef').id);
  assert.equal(eps.find(x => x.task === '01-clean').exchanges.length, 0);
  assert.ok(lib.retrieveForTask(e.root, { allow: ['systems/food.ts'], brief: 'adjustFood reserves', home: e.home, exists: () => true }).ids.length >= 1);
  const rr = lt.recallReplay(e.root, { home: e.home, cut: '2000-01-01', exists: () => true }); assert.equal(rr.episodes, 1); assert.ok(rr.exchanges >= 1);
  assert.equal(lib.memoryVersion({}), 1); assert.equal(lib.memoryVersion({ memory: { version: 2 } }), 2);
  assert.ok([1, 2].includes(loadConfig().memory.version), 'config selects a known memory version'); assert.equal(lib.memoryVersion({ memory: {} }), 1, 'default without a version is the old path');
});

test('measure: synthetic 2000-rule library stays bounded and fast', () => {
  const e = mk();
  const m = lt.measureRetrieval(e.root, { home: e.home, synthetic: 2000, exists: () => true });
  assert.equal(m.synthetic.rules, 2000);
  const t = m.synthetic.topicBriefs;
  { const Q = lib.LIB_DEFAULTS.quotas; assert.ok(t.picked.max <= Q.repoFile + Q.repoArea + Q.repoGeneral + Q.global + Q.explore); } assert.ok(t.chars.max <= 4000); assert.ok(t.ms.p95 < 1500, 'p95 ms ' + t.ms.p95);
});

test('memory.version 1: the library writes no old-memory files', () => {
  const e = mk();
  lib.retrieveForTask(e.root, { allow: [], brief: 'x', home: e.home });
  assert.ok(!fs.existsSync(path.join(e.root, '.lcmem', 'playbook')));
});

test('librarian catalogue: whole library when small, most related rules when large', () => {
  const rules = Array.from({ length: 6 }, (_, i) => lib.newRule({ shelf: 'global', when: `situation ${i} about widgets`, rule: `Rule ${i}: do the widget thing ${i}.` }));
  rules.push(lib.newRule({ shelf: 'global', when: 'when writing sims for timing logic', rule: 'Track the first trigger turn and assert after it.' }));
  const fake = { active: () => rules };
  const clusters = [{ p: { when: 'sims with timing thresholds', rule: 'assert after the first trigger turn' } }];
  assert.equal(lib.libraryCatalogue(fake, clusters).length, 7, 'all rules while under the cap');
  const small = lib.libraryCatalogue(fake, clusters, 2);
  assert.equal(small.length, 2);
  assert.match(small[0].when, /timing/, 'most related rule first when over the cap');
  assert.ok('rev' in small[0]);
});

test('topic tree: topic op defines/assigns, retrieval makes topic-matched rules eligible without shared words', () => {
  const { root, home } = mk();
  lib.withLib(root, home, l => { l.rules.push(lib.newRule({ id: 'r-t1', shelf: 'repo', when: 'xyzzy plugh frobnicate', rule: 'Quux the blorf before zorking.' })); });
  const res = lib.withLib(root, home, l => lib.applyOps(l, [{ op: 'topic', set: { repo: { 'testing/sims': 'writing simulation tests with turn timing and grace periods' } }, assign: { 'r-t1': 'testing/sims' } }, { op: 'topic', assign: { 'r-t1': 'nope/undefined' } }], {}));
  assert.equal(res.applied.length, 1); assert.equal(res.rejected.length, 1, 'undefined topic refused');
  const l2 = lib.loadLib(root, home);
  assert.equal(l2.get('r-t1').topic, 'testing/sims'); assert.ok(l2.topics.repo['testing/sims']);
  const got = lib.retrieveForTask(root, { home, brief: 'Add a simulation test for the grace period timing', allow: ['tools/x.ts'] });
  assert.ok(got.ids.includes('r-t1'), 'retrieved through its topic');
  const none = lib.retrieveForTask(root, { home, brief: 'Rename a button label', allow: ['ui/y.tsx'] });
  assert.ok(!none.ids.includes('r-t1'), 'not retrieved for unrelated tasks');
});

test('imported episodes (no citations) do not count shown, so rules are not flagged useless', () => {
  const { root, home } = mk();
  const l = new lib.Lib(root, home); l.rules.push(lib.newRule({ id: 'r-u1', shelf: 'repo', when: 'when x', rule: 'Do y.' }));
  for (let i = 0; i < 20; i++) lib.applyEvidence(l, { v: 1, source: 'import', retrieved: ['r-u1'], cited: [], exchanges: [] });
  assert.equal(l.get('r-u1').ev.shown, 0);
  assert.ok(!(l.get('r-u1').flags || []).some(f => f.type === 'useless'));
  lib.applyEvidence(l, { v: 1, retrieved: ['r-u1'], cited: [], exchanges: [] });
  assert.equal(l.get('r-u1').ev.shown, 1, 'live episodes still count');
});

test('topic tree: rules on a parent node are found through a matching child topic', () => {
  const { root, home } = mk();
  lib.withLib(root, home, l => {
    l.rules.push(lib.newRule({ id: 'r-par', shelf: 'repo', when: 'xyzzy plugh', rule: 'Quux the blorf.' }));
    lib.applyOps(l, [{ op: 'topic', set: { repo: { testing: 'tests of any kind', 'testing/sims': 'simulation tests with turn timing and grace periods' } }, assign: { 'r-par': 'testing' } }], {});
  });
  const got = lib.retrieveForTask(root, { home, brief: 'simulation grace period timing check', allow: ['tools/x.ts'] });
  assert.ok(got.ids.includes('r-par'), 'parent-level rule lifted by the child match');
});
