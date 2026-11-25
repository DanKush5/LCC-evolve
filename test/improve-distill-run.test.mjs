import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHome, makeRun, makeProbe, exists, OLD_SENTENCE, NEW_SENTENCE, SKILL_TEXT } from '../tools/check/distill-fixture.mjs';
import * as D from '../bin/improve-distill.mjs';
import * as L from '../bin/improve-ledger.mjs';
import { setRenderHook } from '../bin/improve.mjs';

setRenderHook(() => ({ ok: true }));

const cleanup = (home) => { fs.rmSync(home, { recursive: true, force: true }); };
const skillPath = (home) => path.join(home, 'skill', 'local-coder', 'ref', 'TESTING.md');

test('runDistill: noop', async () => {
  const home = makeHome();
  const run = makeRun();
  const probe = makeProbe({ base: [4, 4], cand: [4, 4] });
  try {
    const r = await D.runDistill(home, {}, 'testing', { deps: { run, probe } });

    assert.equal(r.outcome, 'noop');
    assert.equal(fs.readFileSync(skillPath(home), 'utf8'), SKILL_TEXT);
    assert.equal(D.lessonsOf(home, 'testing').length, 1); // fixture's 2 lessons merge (jaccard >= 0.6) into one record
    assert.equal(L.listSuggestions(home, { open: true }).length, 1);
    assert.equal(D.isNotLocal(home, 'testing'), false);
    assert.equal(exists(home, 'state/routing.json'), false);
  } finally {
    cleanup(home);
  }
});

test('runDistill: applied', async () => {
  const home = makeHome();
  const run = makeRun();
  const probe = makeProbe({ base: [1, 1], cand: [3, 3] });
  try {
    const r = await D.runDistill(home, {}, 'testing', { deps: { run, probe } });

    assert.equal(r.outcome, 'applied');
    const skillText = fs.readFileSync(skillPath(home), 'utf8');
    assert.equal(skillText.includes(NEW_SENTENCE), true);
    assert.equal(skillText.includes(OLD_SENTENCE), false);
    assert.equal(D.lessonsOf(home, 'testing').length, 0);
    assert.equal(L.listSuggestions(home, { open: true }).length, 0);
    assert.equal(D.isNotLocal(home, 'testing'), false);
    assert.equal(r.retired, 1); // one merged lesson record retired
    assert.equal(r.baseline, 0.25);
    assert.equal(r.final, 0.75);
    for (const c of run.calls) {
      assert.ok(c.role === 'lead' || c.role === 'architect');
    }
  } finally {
    cleanup(home);
  }
});

test('runDistill: no improvement', async () => {
  const home = makeHome();
  const run = makeRun();
  const probe = makeProbe({ base: [2, 2], cand: [2, 4] });
  try {
    const r = await D.runDistill(home, {}, 'testing', { deps: { run, probe } });

    assert.equal(r.outcome, 'no-improvement');
    const skillText = fs.readFileSync(skillPath(home), 'utf8');
    assert.equal(skillText.includes(NEW_SENTENCE), false);
    assert.equal(skillText.includes(OLD_SENTENCE), true);
    assert.equal(D.lessonsOf(home, 'testing').length, 1); // fixture's 2 lessons merge (jaccard >= 0.6) into one record
    assert.equal(L.listSuggestions(home, { open: true }).length, 1);
    assert.equal(D.isNotLocal(home, 'testing'), false);
    assert.equal(r.proposal, undefined);
    assert.equal(r.baseline, 0.5);
    assert.equal(r.final, 0.5);
    assert.equal(r.retired, undefined);
  } finally {
    cleanup(home);
  }
});

test('runDistill: notLocal', async () => {
  const home = makeHome();
  const run = makeRun();
  const probe = makeProbe({ base: [0, 0], cand: [0, 0] });
  try {
    const r = await D.runDistill(home, {}, 'testing', { deps: { run, probe } });

    assert.equal(r.outcome, 'notLocal');
    const skillText = fs.readFileSync(skillPath(home), 'utf8');
    assert.equal(skillText.includes(NEW_SENTENCE), false);
    assert.equal(skillText.includes(OLD_SENTENCE), true);
    assert.equal(exists(home, 'state/routing.json'), true);
    assert.equal(D.isNotLocal(home, 'testing'), true);
    assert.ok(D.notLocalLine(home).includes('testing'));
    assert.equal(D.lessonsOf(home, 'testing').length, 1); // fixture's 2 lessons merge (jaccard >= 0.6) into one record
    assert.equal(L.listSuggestions(home, { open: true }).length, 1);
    assert.equal(r.final, 0);
    for (const c of run.calls) {
      assert.equal(c.role, 'lead');
    }
  } finally {
    cleanup(home);
  }
});
