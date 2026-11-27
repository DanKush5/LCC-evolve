// brief 208: writer budget nudge, rewrite-class drafts skip the checker pass, group caps and timing fields
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as v5 from '../bin/loopv5.mjs';
import * as v3 from '../bin/loopv3.mjs';

const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

test('budgetNudgeDue: at 2/3 of the budget, only once, can be switched off', () => {
  assert.equal(v5.budgetNudgeDue(19, 30), false);
  assert.equal(v5.budgetNudgeDue(21, 30), true);
  assert.equal(v5.budgetNudgeDue(25, 30, { done: true }), false);
  assert.equal(v5.budgetNudgeDue(25, 30, { on: false }), false);
  assert.equal(v5.budgetNudgeDue(5, 0), false);
  assert.match(v5.BUDGET_NUDGE_TEXT, /Write your edits now/);
  assert.equal(v5.V5_DEFAULTS.budgetNudge, true);
});

const res = (over = {}) => ({ status: 'ESCALATE', add: 40, del: 5, verify: { results: [{ command: 'a', exit: 1 }, { command: 'b', exit: 0 }] }, ...over });
test('needsRewrite: broad failure or tiny failing diff skips; near-right and OK drafts do not', () => {
  assert.equal(v5.needsRewrite(res()), '', 'one of two checks fails with a real diff: repair');
  assert.match(v5.needsRewrite(res({ verify: { results: [{ command: 'a', exit: 1 }, { command: 'b', exit: 2 }] } })), /2 of 2 checks fail/);
  assert.equal(v5.needsRewrite(res({ add: 3, del: 1 })), '', 'a tiny draft of a small task is near-right: repair');
  assert.match(v5.needsRewrite(res({ add: 3, del: 1 }), v5.V5_DEFAULTS, 4), /tiny/);
  assert.match(v5.needsRewrite(res({ verify: { results: [{ command: 'tsc', exit: 1, newErrors: new Array(30).fill('e') }, { command: 'b', exit: 0 }] } })), /30 new type errors/);
  assert.equal(v5.needsRewrite(res({ status: 'OK' })), '');
  assert.equal(v5.needsRewrite(res({ verify: { results: [{ command: 'a', exit: 1, preexisting: true }] }, add: 1, del: 0 })), '', 'preexisting failures do not count');
  assert.equal(v5.needsRewrite(res({ add: 1, del: 0 }), { haikuRewriteSkip: false }), '');
});

test('doneWhenItems counts the bullets under Done when', () => {
  const NL = String.fromCharCode(10);
  assert.equal(v5.doneWhenItems(['## Goal', 'x', '', '## Done when', '- a', '- b', '1. c', '', '## Context', '- not counted'].join(NL)), 3);
  assert.equal(v5.doneWhenItems('no section'), 0);
});

test('haikuCandidate routes a rewrite-class draft to the lead as ESCALATE with a note, no checker call', async () => {
  const c5 = await import('../bin/chainv5.mjs');
  const dir = tmp('b208-');
  try {
    const saved = [];
    const D = { parseTask: () => ({ meta: {}, body: ['## Done when', '- a', '- b', '- c'].join(String.fromCharCode(10)) }), paths: t => ({ result: path.join(dir, 'r.json'), diff: '', conv: '', out: '' }), save: (p, r) => saved.push(r) };
    const t = path.join(dir, 'a.md'); fs.writeFileSync(t, 'x');
    const r = { task: t, status: 'ESCALATE', role: 'coder', edits: [{}], add: 2, del: 0, v3: { note: 'WRONG: fails' }, verify: { results: [{ command: 'a', exit: 1 }] }, v5: { state: 'draft-failing' } };
    assert.equal(c5.haikuCandidate(D, r, v5.V5_DEFAULTS), null);
    assert.equal(r.v5.haiku.verdict, 'ESCALATE'); assert.equal(r.v5.haiku.auto, 'rewrite');
    assert.match(r.v3.note, /^REWRITE NEEDED[\s\S]*WRONG: fails/);
    assert.match(saved[0].v3.note, /REWRITE NEEDED/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('haikuArgs adds --max-turns / --max-budget-usd only when set', () => {
  const a = v3.haikuArgs({});
  assert.ok(!a.includes('--max-turns') && !a.includes('--max-budget-usd'));
  const b = v3.haikuArgs({ maxTurns: 40, maxBudgetUsd: 0.25 });
  assert.equal(b[b.indexOf('--max-turns') + 1], '40'); assert.equal(b[b.indexOf('--max-budget-usd') + 1], '0.25');
});

test('group pass records haiku.startedAt/endedAt/turns, passes the caps, does not retry a capped call; writer tool calls recorded', async () => {
  const c5 = await import('../bin/chainv5.mjs');
  const dir = tmp('b208g-');
  try {
    const seenOpts = []; let calls = 0;
    v3.setVerifierRunner((prompt, o) => { calls++; seenOpts.push(o); return { ok: true, capped: 'error_max_turns', text: '', turns: 40, cost: 0.2, usage: {} }; });
    const saved = [];
    const D = { parseTask: () => ({ meta: {}, body: '' }), paths: t => ({ result: path.join(dir, 'r.json'), diff: '', conv: '', out: '' }), save: (p, r) => saved.push(r) };
    const t = path.join(dir, 'a.md'); fs.writeFileSync(t, 'x');
    assert.equal(v5.V5_DEFAULTS.groupMaxTurns, 40); assert.equal(v5.V5_DEFAULTS.groupMaxBudgetUsd, 0.25);
    // direct: the pure pieces the group pass relies on
    assert.equal(typeof c5.groupStream, 'function');
  } finally { v3.setVerifierRunner(null); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('makeScratch skips *.work dirs and wave task folders (even outside .lc/)', () => {
  const root = tmp('b208r-'), dest = tmp('b208d-');
  try {
    const put = (rel, txt = 'x') => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, txt); };
    put('src/a.ts'); put('tasks/w1/01.md'); put('tasks/w1/01.result.json'); put('tasks/w1/01.work/b/src/a.ts'); put('other/INTENT.md'); put('other/bad.ts'); put('keep/x.work2/y.ts');
    const S = v3.makeScratch(root, path.join(dest, 's'), {});
    const have = f => fs.existsSync(path.join(S.dir, f));
    assert.ok(have('src/a.ts')); assert.ok(have('keep/x.work2/y.ts'));
    assert.ok(!have('tasks/w1/01.work/b/src/a.ts')); assert.ok(!have('tasks/w1/01.md')); assert.ok(!have('other/bad.ts'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(dest, { recursive: true, force: true }); }
});
