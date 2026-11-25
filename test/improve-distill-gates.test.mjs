import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome, makeRun, makeProbe, readFile, exists, OLD_SENTENCE, NEW_SENTENCE, SKILL_TEXT } from '../tools/check/distill-fixture.mjs';
import * as D from '../bin/improve-distill.mjs';
import * as L from '../bin/improve-ledger.mjs';
import * as I from '../bin/improve.mjs';
import { setRenderHook } from '../bin/improve.mjs';

setRenderHook(() => ({ ok: true }));

test('human-only target: sc category -> needs-human', async () => {
  const home = makeHome({ category: 'sc', skillRel: 'skill/redteam/SCOPE.md' });
  const cfg = { improve: { distill: { skills: { sc: 'skill/redteam/SCOPE.md' } } } };
  const r = await D.runDistill(home, cfg, 'sc', {
    deps: {
      run: makeRun({ rewrite: () => ({ edits: [{ search: OLD_SENTENCE, replace: NEW_SENTENCE }], reasoning: 'r', expected: 'e' }) }),
      probe: makeProbe({ base: [2, 2], cand: [3, 3] })
    }
  });
  assert.equal(r.outcome, 'needs-human');
  const file = readFile(home, 'skill/redteam/SCOPE.md');
  assert.equal(file, SKILL_TEXT);
  const proposals = I.listProposals(home);
  const proposal = proposals.find(p => p.id === r.proposal);
  assert.equal(proposal.status, 'needs-human');
  const lessons = D.lessonsOf(home, 'sc');
  assert.equal(lessons.reduce((n, l) => n + (l.count || 1), 0), 2); // near-duplicate lessons merge into one record (count 2)
  fs.rmSync(home, { recursive: true, force: true });
});

test('human-only target: rt category -> applied', async () => {
  const home = makeHome({ category: 'rt', skillRel: 'skill/redteam/SKILL.md' });
  const cfg = { improve: { distill: { skills: { rt: 'skill/redteam/SKILL.md' } } } };
  const r = await D.runDistill(home, cfg, 'rt', {
    deps: {
      run: makeRun({ rewrite: () => ({ edits: [{ search: OLD_SENTENCE, replace: NEW_SENTENCE }], reasoning: 'r', expected: 'e' }) }),
      probe: makeProbe({ base: [1, 1], cand: [2, 2] })
    }
  });
  assert.equal(r.outcome, 'applied');
  fs.rmSync(home, { recursive: true, force: true });
});

test('gate reasons: no-improvement', async () => {
  const home = makeHome({ category: 'testing', skillRel: 'skill/local-coder/ref/TESTING.md' });
  const cfg = { improve: { distill: { skills: { testing: 'skill/local-coder/ref/TESTING.md' } } } };
  const run = makeRun({ rewrite: () => ({ edits: [{ search: OLD_SENTENCE, replace: 'See https://example.org for details.' }], reasoning: 'r', expected: 'e' }) });
  const probe = makeProbe({ base: [2, 2], cand: [1, 1] });
  const r = await D.runDistill(home, cfg, 'testing', {
    deps: { run, probe }
  });
  assert.equal(r.outcome, 'no-improvement');
  const iterations = r.iterations;
  for (const it of iterations) {
    assert.ok(it.gate && it.gate.length > 0, 'every iteration has gate array');
  }
  const probeSeen = probe.seen.filter(x => x.cand);
  assert.equal(probeSeen.length, 0);
  const runPrompts = run.calls.map(c => c.prompt);
  assert.ok(runPrompts.some(p => p.includes('PREVIOUS ATTEMPT WAS REJECTED')), 'prompt contains rejection note');
  fs.rmSync(home, { recursive: true, force: true });
});

test('diff cap: diff too large', async () => {
  const home = makeHome({ category: 'testing', skillRel: 'skill/local-coder/ref/TESTING.md' });
  const cfg = { improve: { distill: { maxDiffLines: 2 } } };
  const r = await D.runDistill(home, cfg, 'testing', {
    deps: {
      run: makeRun({ rewrite: () => ({ edits: [{ search: OLD_SENTENCE, replace: 'line1\nline2\nline3\nline4\nline5' }], reasoning: 'r', expected: 'e' }) }),
      probe: makeProbe({ base: [2, 2], cand: [3, 3] })
    }
  });
  assert.equal(r.outcome, 'no-improvement');
  const gateReasons = r.iterations.flatMap(it => it.gate || []);
  assert.ok(gateReasons.some(r => r.includes('diff too large')), 'gate reason contains diff too large');
  fs.rmSync(home, { recursive: true, force: true });
});

test('unusable rewrite: not json', async () => {
  const home = makeHome({ category: 'testing', skillRel: 'skill/local-coder/ref/TESTING.md' });
  const r = await D.runDistill(home, {}, 'testing', {
    deps: {
      run: makeRun({ rewrite: () => 'not json' }),
      probe: makeProbe({ base: [2, 2], cand: [3, 3] })
    }
  });
  assert.equal(r.outcome, 'no-improvement');
  fs.rmSync(home, { recursive: true, force: true });
});

test('token budget: no improvement', async () => {
  const home = makeHome({ category: 'testing', skillRel: 'skill/local-coder/ref/TESTING.md' });
  const r = await D.runDistill(home, { improve: { distill: { tokenBudget: 1 } } }, 'testing', {
    deps: {
      run: makeRun({ rewrite: () => ({ edits: [{ search: OLD_SENTENCE, replace: NEW_SENTENCE }], reasoning: 'r', expected: 'e' }) }),
      probe: makeProbe({ base: [2, 2], cand: [1, 1] })
    }
  });
  assert.equal(r.outcome, 'no-improvement');
  const leadCalls = r.calls.filter(c => c === 'lead');
  assert.equal(leadCalls.length, 1);
  assert.ok(r.tokens > 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('dry run', async () => {
  const home = makeHome({ category: 'testing', skillRel: 'skill/local-coder/ref/TESTING.md' });
  const r = await D.runDistill(home, {}, 'testing', { dryRun: true, deps: { run: makeRun(), probe: makeProbe() } });
  assert.equal(r.outcome, 'dry-run');
  assert.equal(r.dryRun, true);
  assert.equal(r.calls.length, 0);
  const stateFile = path.join(L.improveDir(home), 'distill-state.json');
  assert.equal(fs.existsSync(stateFile), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('no skill file and not newSkill', async () => {
  const home = makeHome({ category: 'testing', skillRel: null });
  const r = await D.runDistill(home, {}, 'testing', { deps: { run: makeRun(), probe: makeProbe() } });
  assert.equal(r.outcome, 'error');
  assert.ok(r.error && r.error.includes('newskill'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('auto distill: first run', async () => {
  const home = makeHome({ lessons: 5, suggestion: false });
  const r = await D.autoDistill(home, {}, { deps: { run: makeRun(), probe: makeProbe({ base: [2, 2], cand: [1, 1] }) } });
  assert.equal(r.ran, true);
  assert.equal(r.action, 'distill');
  assert.equal(r.category, 'testing');
  assert.equal(r.outcome, 'no-improvement');
  fs.rmSync(home, { recursive: true, force: true });
});

test('auto distill: second identical call', async () => {
  const home = makeHome({ lessons: 5, suggestion: false });
  await D.autoDistill(home, {}, { deps: { run: makeRun(), probe: makeProbe({ base: [2, 2], cand: [1, 1] }) } });
  const r = await D.autoDistill(home, {}, { deps: { run: makeRun(), probe: makeProbe({ base: [2, 2], cand: [1, 1] }) } });
  assert.equal(r.ran, false);
  assert.ok(r.why && r.why.includes('last distill run'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('auto distill: fresh home with dry run and hint', async () => {
  const home = makeHome({ lessons: 0, suggestion: false, skillRel: null, bench: false });
  const r = await D.autoDistill(home, {}, { dryRun: true, hint: { action: 'newskill', category: 'zzz' } });
  assert.equal(r.action, 'newskill');
  assert.equal(r.ran, false);
  D.markNotLocal(home, 'zzz', {});
  const r2 = await D.autoDistill(home, {}, { dryRun: true, hint: { action: 'newskill', category: 'zzz' } });
  assert.equal(r2.action, 'none');
  fs.rmSync(home, { recursive: true, force: true });
});

test('CLI: routing output', async () => {
  const home = makeHome();
  let out = '';
  await D.distillMain(['routing'], { home, out: (s) => { out += s; } });
  assert.ok(out.includes('(no category marked notLocal)'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('CLI: mark not local and list', async () => {
  const home = makeHome();
  let out = '';
  D.markNotLocal(home, 'ui', { heldout: 0.1 });
  await D.distillMain(['routing'], { home, out: (s) => { out += s; } });
  assert.ok(out.includes('ui'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('CLI: distill usage', async () => {
  const home = makeHome();
  let out = '';
  const code = await D.distillMain(['distill'], { home, out: (s) => { out += s; } });
  assert.equal(code, 2);
  assert.ok(out.includes('usage'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('CLI: distill dry run', async () => {
  const home = makeHome({ category: 'testing', skillRel: 'skill/local-coder/ref/TESTING.md' });
  let out = '';
  const code = await D.distillMain(['distill', 'testing', '--dry-run'], { home, out: (s) => { out += s; }, cfg: {} });
  assert.equal(code, 0);
  assert.ok(out.includes('dry-run'));
  fs.rmSync(home, { recursive: true, force: true });
});
