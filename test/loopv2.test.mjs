// lc loop v2: combined review, triage (Haiku, mocked), patch limit, ledger column, summary, fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../bin/config.mjs';
import * as lv2 from '../bin/loopv2.mjs';
import * as coord from '../bin/coord.mjs';
import { triageTask, HOOKS, settleSummary, applyTask, auditAgent, specFailBlock, checkCommands, setArchCfg, digestWave } from '../bin/lc.mjs';

setArchCfg({ chatArchive: { enabled: false } });
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcv2-')));
const O = { ...lv2.TRIAGE_DEFAULTS };

test('review checklist comes from Fixed / Done when, else the goal', () => {
  const brief = '# Task\nGoal: add X\n\n## Fixed\n- name is `foo`\n- returns number\n\n## Done when\n- `npm run sim foo` passes\n\n## Notes\nnothing';
  const c = lv2.reviewChecklist(brief);
  assert.match(c, /name is `foo`/); assert.match(c, /npm run sim foo/); assert.doesNotMatch(c, /nothing/);
  assert.match(lv2.reviewChecklist('Intro line about the goal.\n\nSecond paragraph'), /^Intro line/);
  assert.match(lv2.reviewChecklist('## Goal\nmake it fast\n## Other\nx'), /make it fast/);
});

test('combined review fills both lenses; one verdict without sections applies to both', () => {
  const txt = '## SPEC\nVERDICT: FAIL\nFINDINGS:\n- [high] a.ts:1 missing Y\n## BUGS\nVERDICT: PASS\nFINDINGS: none\nSUMMARY: x';
  const p = lv2.parseCombinedReview(txt);
  assert.equal(p.sections, true); assert.equal(p.spec.verdict, 'FAIL'); assert.equal(p.bugs.verdict, 'PASS');
  assert.deepEqual(p.spec.findings, ['[high] a.ts:1 missing Y']); assert.deepEqual(p.bugs.findings, []);
  // the spec guard of lc apply still works on the shaped result
  assert.match(specFailBlock({ checks: { spec: p.spec, bugs: p.bugs } }), /spec review FAIL/);
  const one = lv2.parseCombinedReview('VERDICT: FAIL\n- [medium] b.ts:2 bad');
  assert.equal(one.sections, false); assert.equal(one.spec.verdict, 'FAIL'); assert.equal(one.bugs.verdict, 'FAIL');
  assert.equal(lv2.parseCombinedReview('no verdict').spec.verdict, 'UNCLEAR');
});

test('sign-off line is deterministic only for sandbox PASS (not BLIND) + review PASS', () => {
  const ok = { status: 'OK', verify: { pass: true, results: [{ exit: 0 }], focus: 'done-when command' }, checks: { spec: { verdict: 'PASS' }, bugs: { verdict: 'PASS' } } };
  assert.equal(lv2.cleanForSignoff(ok), true);
  assert.match(lv2.signoffLine(ok), /sandbox PASS \(done-when command\), review PASS/);
  assert.equal(lv2.cleanForSignoff({ ...ok, verify: { pass: true, results: [{ exit: 1, preexisting: true }] } }), false); // BLIND
  assert.equal(lv2.cleanForSignoff({ ...ok, verify: undefined }), false);
  assert.equal(lv2.cleanForSignoff({ ...ok, checks: { spec: { verdict: 'PASS' }, bugs: { verdict: 'FAIL' } } }), false);
});

test('focused check: Done when command joins the defaults; focus label says what ran', () => {
  const dw = lv2.doneWhenCommands('## Done when\n- `npm run sim foo` prints OK\n- `npm run dev`\n- node tools/x.cjs --fast\n## Next\n`npm run other`');
  assert.deepEqual(dw, ['npm run sim foo', 'node tools/x.cjs --fast']);
  const repo = tmp();
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc' } }));
  assert.deepEqual(checkCommands({ _doneWhen: ['npm run sim foo'] }, repo), ['npm run typecheck', 'npm run sim foo']);
  assert.equal(lv2.focusLabel({ _doneWhen: ['npm run sim foo'] }, ['npm run typecheck', 'npm run sim foo'], ['npm run typecheck']), 'done-when command');
  assert.equal(lv2.focusLabel({}, ['npm run typecheck'], ['npm run typecheck']), 'default checks only (no focused check)');
  assert.equal(lv2.focusLabel({}, ['npm run typecheck'], []), 'typecheck only (no focused check)');
  assert.equal(lv2.focusLabel({ check: 'npm run x' }, ['npm run x'], []), 'check: front matter');
});

test('triage JSON parsing validates every action', () => {
  assert.equal(lv2.parseTriage('garbage'), null);
  assert.equal(lv2.parseTriage('{"action":"fly","reason":"x"}'), null);
  const p = lv2.parseTriage('```json\n{"action":"patch","reason":"null check","patch":"FILE: a.ts\\n<<<<<<< SEARCH\\nx\\n=======\\ny\\n>>>>>>> REPLACE"}\n```');
  assert.equal(p.action, 'patch'); assert.match(p.patch, /SEARCH/);
  assert.equal(lv2.parseTriage('{"action":"patch","reason":"x","patch":"no blocks"}'), null);
  assert.equal(lv2.parseTriage('{"action":"retry","reason":"r","retry":"do it again"}').retry, 'do it again');
  assert.equal(lv2.parseTriage('{"action":"retry","reason":"r"}'), null);
  const sp = lv2.parseTriage('{"action":"split","reason":"big","split":[{"name":"01-a","role":"coder","allow":["a.ts"],"body":"do a"},{"name":"../bad","role":"coder","allow":["b"],"body":"x"}]}');
  assert.deepEqual(sp.split.map(s => s.name), ['01-a']);
  assert.equal(lv2.parseTriage('{"action":"escalate","reason":"brief wrong","escalate":"contradiction"}').escalate, 'contradiction');
  assert.equal(lv2.extractJson('text {"a":{"b":"}"}} tail').a.b, '}');
});

test('needsTriage triggers and patch size limit', () => {
  const base = { role: 'coder', status: 'OK', verify: { pass: true, results: [] }, checks: { spec: { verdict: 'PASS' }, bugs: { verdict: 'PASS' } } };
  assert.equal(lv2.needsTriage(base), '');
  for (const st of ['TRUNCATED', 'NO_EDITS', 'FAIL', 'PARTIAL']) assert.equal(lv2.needsTriage({ ...base, status: st }), st);
  assert.equal(lv2.needsTriage({ role: 'coder', status: 'ERROR', error: 'CONTEXT-OVERFLOW (~130k)' }), 'CONTEXT-OVERFLOW');
  assert.equal(lv2.needsTriage({ role: 'coder', status: 'ERROR', error: 'boom' }), '');
  assert.equal(lv2.needsTriage({ ...base, verify: { pass: false, results: [{ exit: 1 }] } }), 'sandbox FAIL');
  assert.equal(lv2.needsTriage({ ...base, verify: { pass: false, results: [{ exit: 1, preexisting: true }] } }), '');
  assert.equal(lv2.needsTriage({ ...base, checks: { spec: { verdict: 'FAIL' }, bugs: { verdict: 'PASS' } } }), 'review FAIL');
  assert.equal(lv2.patchLimit(50, O), 20); assert.equal(lv2.patchLimit(400, O), 60);
  assert.equal(lv2.patchLines([{ file: 'a.ts', search: 'a\nb', replace: 'a\nc\nd' }, { file: 'b.ts', search: 'x', replace: 'y' }]).total, 5);
});

// A staged task with one file, as runTaskInner leaves it.
function stageTask(root, name, o = {}) {
  const wave = path.join(root, '.lc', 'w1');
  fs.mkdirSync(wave, { recursive: true });
  const task = path.join(wave, name + '.md');
  fs.writeFileSync(task, '---\nrole: coder\nallow: src/a.ts\n---\n## Fixed\n- export f\n## Done when\n- `npm run sim x`\n');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const orig = 'export function f(x) {\n  return x.y;\n}\n';
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), orig);
  const cur = 'export function f(x) {\n  return x.y + 1;\n}\nexport const g = 1;\n';
  const stagedRel = `${name}.work/b/src/a.ts`;
  fs.mkdirSync(path.join(wave, `${name}.work/b/src`), { recursive: true });
  fs.writeFileSync(path.join(wave, stagedRel), cur);
  fs.writeFileSync(path.join(wave, `${name}.diff`), '--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-  return x.y;\n+  return x.y + 1;\n');
  fs.writeFileSync(path.join(wave, `${name}.conv.json`), '[]');
  const r = { task, root, role: 'coder', allow: ['src/a.ts'], status: 'OK', add: 2, del: 1, blocks: 1, notes: '', repairs: 1,
    verify: { pass: false, rounds: 2, fixRounds: 1, focus: 'done-when command', results: [{ command: 'npm run sim x', exit: 1, preexisting: false, tail: 'x', newErrors: ['assert failed: x.y undefined'] }] },
    checks: { spec: { verdict: 'PASS', findings: [] }, bugs: { verdict: 'PASS', findings: [] } },
    files: [{ rel: 'src/a.ts', existed: true, staged: stagedRel }],
    edits: [{ file: 'src/a.ts', search: '  return x.y;', replace: '  return x.y + 1;' }, { file: 'src/a.ts', search: '}\n', replace: '}\nexport const g = 1;\n' }], applied: false, ...o };
  fs.writeFileSync(path.join(wave, `${name}.result.json`), JSON.stringify(r));
  return { wave, task, r };
}
const patchAnswer = (search, replace) => JSON.stringify({ action: 'patch', reason: 'missing null check', patch: `FILE: src/a.ts\n<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE` });
const passAll = async (cfg, rs) => { for (const r of rs) r.checks = { spec: { verdict: 'PASS', findings: [] }, bugs: { verdict: 'PASS', findings: [] } }; };

test('triage patch: staged result patched, re-checked, linked, ledgered separately', async () => {
  const root = tmp();
  const { wave, task, r } = stageTask(root, '01-a');
  const prompts = [];
  lv2.setClaudeRunner(async p => { prompts.push(p); return { ok: true, text: patchAnswer('  return x.y + 1;', '  return (x?.y ?? 0) + 1;'), cost: 0.01 }; });
  HOOKS.review = passAll; HOOKS.verify = async () => ({ pass: true, rounds: 1, fixRounds: 0, focus: 'done-when command', results: [{ command: 'npm run sim x', exit: 0, preexisting: false }] });
  try {
    const res = await triageTask({}, r, root, 'lead-t', 2, O);
    assert.equal(res.fallback, false);
    assert.match(prompts[0], /assert failed: x\.y undefined/); // exact failing assertion lines reach triage
    assert.match(prompts[0], /missing the null|Staged diff/);
    assert.equal(r.triage.length, 1);
    assert.equal(r.triage[0].action, 'patch'); assert.equal(r.triage[0].outcome, 'clean'); assert.ok(r.triage[0].patchLines >= 2);
    assert.equal(r.autofix.task, 'retry/01-a.t1.md'); assert.equal(r.autofix.via, 'triage');
    const t1 = JSON.parse(fs.readFileSync(path.join(wave, 'retry', '01-a.t1.result.json'), 'utf8'));
    assert.equal(t1.edits.length, 3); assert.ok(t1.claudePatch['src/a.ts'] >= 2);
    assert.match(fs.readFileSync(path.join(wave, 'retry', '01-a.t1.diff'), 'utf8'), /x\?\.y \?\? 0/);
    // apply the patched task: ledger credits Claude lines in their own column, not local, not hand-written
    const msg = await applyTask({}, path.join(wave, 'retry', '01-a.t1.md'), false, 'lead-t');
    assert.match(msg, /applied src\/a\.ts/);
    const board = await coord.updateBoard(root, os.tmpdir(), {}, b => b);
    const led = board.ledger['lead-t'];
    const total = coord.lineDelta('export function f(x) {\n  return x.y;\n}\n', fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).total;
    assert.equal(led.claudePatch['src/a.ts'], t1.claudePatch['src/a.ts']);
    assert.equal(led.lc['src/a.ts'] + led.claudePatch['src/a.ts'], total);
    const a = auditAgent(root, board, 'lead-t');
    assert.equal(a.claudePatchLines, t1.claudePatch['src/a.ts']); assert.equal(a.handLines, 0);
    const md = coord.renderBoard(root, board, [], {}, os.tmpdir());
    assert.match(md, /Claude patch lines/);
  } finally { lv2.setClaudeRunner(null); HOOKS.review = HOOKS.verify = HOOKS.run = null; }
});

test('triage patch over the size limit or not anchoring becomes a retry (then escalates without a conversation)', async () => {
  const root = tmp();
  const { wave, r } = stageTask(root, '02-b');
  fs.rmSync(path.join(wave, '02-b.conv.json'));
  const big = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n');
  lv2.setClaudeRunner(async () => ({ ok: true, text: patchAnswer('  return x.y + 1;', big) }));
  HOOKS.review = passAll;
  try {
    await triageTask({}, r, root, 'lead-t', 2, O);
    assert.match(r.triage[0].outcome, /rejected: patch \d+ lines > limit 20, sent as retry/);
    assert.equal(r.triage.at(-1).action, 'escalate');
    const r2 = stageTask(root, '03-c').r;
    lv2.setClaudeRunner(async () => ({ ok: true, text: patchAnswer('not in the file', 'x') }));
    await triageTask({}, r2, root, 'lead-t', 2, O);
    assert.match(r2.triage[0].outcome, /does not anchor on the staged code/);
  } finally { lv2.setClaudeRunner(null); HOOKS.review = null; }
});

test('triage retry runs a reply task and stops at maxRounds with an escalation', async () => {
  const root = tmp();
  const { wave, r } = stageTask(root, '04-d');
  let calls = 0;
  lv2.setClaudeRunner(async () => { calls++; return { ok: true, text: JSON.stringify({ action: 'retry', reason: 'redo', retry: 'Rule: guard null. Failing: x.y undefined' }) }; });
  HOOKS.review = async () => {};
  HOOKS.run = async (cfg, tf) => { fs.writeFileSync(tf.replace(/\.md$/, '.conv.json'), '[]'); const res = { task: tf, root, role: 'coder', status: 'OK', files: [], edits: [], verify: { pass: false, results: [{ command: 'c', exit: 1 }] }, checks: {} }; fs.writeFileSync(tf.replace(/\.md$/, '.result.json'), JSON.stringify(res)); return res; };
  try {
    await triageTask({}, r, root, 'lead-t', 2, { ...O, maxRounds: 2 });
    assert.equal(calls, 2);
    assert.deepEqual(r.triage.map(t => t.action), ['retry', 'retry', 'escalate']);
    assert.match(fs.readFileSync(path.join(wave, 'retry', '04-d.r1.md'), 'utf8'), /^---[\s\S]*continue: /);
    assert.match(r.triage.at(-1).reason, /still not clean after 2 triage round/);
  } finally { lv2.setClaudeRunner(null); HOOKS.review = HOOKS.run = null; }
});

test('triage split writes sub-tasks to split/ and runs them; escalate is recorded', async () => {
  const root = tmp();
  const { wave, r } = stageTask(root, '05-e', { status: 'TRUNCATED', files: [], edits: [], add: 0, del: 0 });
  lv2.setClaudeRunner(async () => ({ ok: true, text: JSON.stringify({ action: 'split', reason: 'too big', split: [{ name: '05a', role: 'coder', allow: ['src/a.ts'], body: 'part a' }, { name: '05b', role: 'coder', allow: ['src/b.ts'], body: 'part b' }] }) }));
  HOOKS.review = async () => {};
  HOOKS.run = async (cfg, tf) => { const res = { task: tf, root, role: 'coder', status: 'OK', files: [], verify: { pass: true, results: [] }, checks: { spec: { verdict: 'PASS' }, bugs: { verdict: 'PASS' } } }; fs.writeFileSync(tf.replace(/\.md$/, '.result.json'), JSON.stringify(res)); return res; };
  try {
    await triageTask({}, r, root, 'lead-t', 2, O);
    assert.ok(fs.existsSync(path.join(wave, 'split', '05a.md')));
    assert.match(fs.readFileSync(path.join(wave, 'split', '05b.md'), 'utf8'), /allow: src\/b\.ts/);
    assert.deepEqual(r.splitTasks.map(s => [s.name, s.clean]), [['05a', true], ['05b', true]]);
    lv2.setClaudeRunner(async () => ({ ok: true, text: JSON.stringify({ action: 'escalate', reason: 'brief contradicts', escalate: 'the contract is wrong' }) }));
    const r2 = stageTask(root, '06-f').r;
    await triageTask({}, r2, root, 'lead-t', 2, O);
    assert.equal(r2.triage[0].action, 'escalate'); assert.equal(r2.triage[0].reason, 'the contract is wrong');
  } finally { lv2.setClaudeRunner(null); HOOKS.review = HOOKS.run = null; }
});

test('triage falls back (never blocks) when the claude call fails or answers garbage', async () => {
  const root = tmp();
  const { r } = stageTask(root, '07-g');
  lv2.setClaudeRunner(async () => ({ ok: false, error: 'claude CLI not runnable: ENOENT' }));
  try {
    const res = await triageTask({}, r, root, 'lead-t', 2, O);
    assert.equal(res.fallback, true);
    assert.equal(r.triage[0].action, 'unavailable'); assert.match(r.triage[0].outcome, /autofix/);
    const r2 = stageTask(root, '08-h').r;
    lv2.setClaudeRunner(async () => ({ ok: true, text: 'sorry, cannot help' }));
    assert.equal((await triageTask({}, r2, root, 'lead-t', 2, O)).fallback, true);
  } finally { lv2.setClaudeRunner(null); }
});

test('settle summary: one block per task with label, tests, history; list for the lead', async () => {
  const root = tmp();
  const dir = path.join(root, '.lc', 'w9');
  fs.mkdirSync(dir, { recursive: true });
  const mk = (name, r) => { fs.writeFileSync(path.join(dir, name + '.md'), '---\nrole: coder\n---\nx'); fs.writeFileSync(path.join(dir, name + '.result.json'), JSON.stringify({ task: path.join(dir, name + '.md'), role: 'coder', ...r })); };
  const okv = { pass: true, focus: 'done-when command', results: [{ command: 'npm run sim x', exit: 0 }] };
  const pass = { spec: { verdict: 'PASS' }, bugs: { verdict: 'PASS' } };
  mk('01-clean', { status: 'OK', files: [{ rel: 'a' }], add: 5, del: 1, verify: okv, checks: pass, applied: true });
  mk('02-patched', { status: 'OK', files: [{ rel: 'a' }], add: 9, del: 0, verify: okv, checks: pass, repairs: 1, applied: true,
    triage: [{ round: 1, action: 'patch', patchLines: 6, reason: 'missing null check', outcome: 'clean', cost: 0.01 }] });
  mk('03-esc', { status: 'OK', files: [{ rel: 'a' }], add: 3, del: 0, verify: { pass: false, results: [{ command: 'npm run typecheck', exit: 1, newErrors: ['error TS2322: bad'] }] }, checks: pass,
    triage: [{ round: 1, action: 'escalate', reason: 'brief contradicts contract', outcome: 'escalated to lead', cost: 0.01 }] });
  mk('04-open', { status: 'OK', files: [{ rel: 'a' }], add: 2, del: 0, verify: okv, checks: pass });
  const txt = settleSummary(dir, { '04-open.md': '04-open.md: spec review FAIL, refusing: x' }, { full: [] });
  assert.match(txt, /\[APPLIED\] 01-clean/);
  assert.match(txt, /\[PATCHED \(6 lines\)\] 02-patched/);
  assert.match(txt, /history: worker 1 repair round; triage patch 6 lines: missing null check -> clean; review spec PASS\/bugs PASS/);
  assert.match(txt, /\[ESCALATED: brief contradicts contract\] 03-esc/);
  assert.match(txt, /! error TS2322: bad/);
  assert.match(txt, /\[NOT APPLIED: spec review FAIL, refusing: x\] 04-open/);
  assert.match(txt, /focus: done-when command/);
  assert.match(txt, /FOR YOU[\s\S]*03-esc: READ FULLY[\s\S]*04-open:/);
  assert.match(txt, /checker triage: 2 call\(s\)/);
  assert.ok(txt.split('\n').length < 60);
  // digest shows triage lines and escalations in READ FULLY
  const d = digestWave(dir, {});
  assert.match(d, /triage r1: patch 6 lines/); assert.match(d, /READ FULLY:.*03-esc \(ESCALATED by triage/);
});

test('every role resolves a prompt (file, else built-in); review/triage prompts load from prompts/', () => {
  const home = path.resolve(path.dirname(decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/(\w:)/, '$1')), '..');
  const cfg = resolveConfig({ home });
  for (const role of Object.keys(cfg.roles)) assert.ok(lv2.rolePrompt(home, cfg, role).trim().length > 20, role);
  for (const role of Object.keys(lv2.BUILTIN_ROLE)) assert.ok(lv2.rolePrompt(home, { roles: {} }, role).length > 20, role);
  const empty = tmp(); // no prompts dir: built-in fallback
  assert.equal(lv2.rolePrompt(empty, { roles: { coder: { prompt: 'prompts/coder.md' } } }, 'coder'), lv2.BUILTIN_ROLE.coder);
  assert.equal(lv2.loadPrompt(empty, 'triage', lv2.TRIAGE_INSTRUCTIONS_BUILTIN), lv2.TRIAGE_INSTRUCTIONS_BUILTIN);
  assert.match(lv2.loadPrompt(home, 'triage', 'x'), /triage step/);
  assert.match(lv2.loadPrompt(home, 'review-lenses', 'x'), /TWO lenses/);
  // lessons reach the triage prompt
  assert.match(lv2.buildTriagePrompt({ lessons: 'never use x.y unguarded', round: 1, maxRounds: 2, trigger: 't', status: 'OK', brief: 'b', checks: {} }), /Lessons from earlier work[\s\S]*never use x\.y unguarded/);
});
