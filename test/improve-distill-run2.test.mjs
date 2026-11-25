import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHome, makeRun, makeProbe, readFile, writeFile, exists, readJsonl, OLD_SENTENCE, NEW_SENTENCE, SKILL_TEXT, benchTasks } from "../tools/check/distill-fixture.mjs";
import * as D from "../bin/improve-distill.mjs";
import * as L from "../bin/improve-ledger.mjs";
import { setRenderHook } from "../bin/improve.mjs";

setRenderHook(() => ({ ok: true }));

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-distill-')));
const cleanup = (home) => { fs.rmSync(home, { recursive: true, force: true }); };

test('25% is not notLocal', async (t) => {
  const home = makeHome();
  const run = makeRun();
  const probe = makeProbe({ base: [0, 0], cand: (i) => i === 0 ? [1, 1] : [0, 0] });
  const report = await D.runDistill(home, {}, "testing", { deps: { run, probe } });
  assert.equal(report.outcome, 'applied');
  cleanup(home);
});

test('judge REJECT: base [1,1], cand [3,3]', async (t) => {
  const home = makeHome();
  const run = makeRun({ verdict: 'REJECT' });
  const probe = makeProbe({ base: [1, 1], cand: [3, 3] });
  const report = await D.runDistill(home, {}, "testing", { deps: { run, probe } });
  assert.equal(report.outcome, 'rejected');
  assert.equal(exists(home, 'state/improve/proposals/' + report.proposal + '.json'), true);
  const proposal = JSON.parse(readFile(home, 'state/improve/proposals/' + report.proposal + '.json'));
  assert.equal(proposal.status, 'rejected');
  assert.equal(exists(home, 'state/lessons/testing.json'), false);
  cleanup(home);
});

test('held-out must improve across iterations', async (t) => {
  const home = makeHome();
  const run = makeRun();
  const probe = makeProbe({ base: [1, 1], cand: (i) => [[2, 2], [3, 3], [3, 3]][i] });
  const report = await D.runDistill(home, {}, "testing", { deps: { run, probe } });
  assert.equal(report.outcome, 'applied');
  assert.equal(report.iterations[0].accepted, true);
  assert.equal(report.iterations[1].accepted, true);
  assert.equal(report.iterations[2].accepted, undefined);
  cleanup(home);
});
