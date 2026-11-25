// Human-only globs and budget caps of the improve pipeline (hand-written after the local model failed twice).
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reviewRun, applyProposal, listProposals, setImproveRunner, setRenderHook, addSuggestion } from '../bin/improve.mjs';

let home;
const LEAD = 'Rules for leads.\nWait only with lc wait.\nKeep briefs short and precise. Report only at the end of the work.\n';
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-imp-b1-'));
  fs.mkdirSync(path.join(home, 'skill/local-coder/ref'), { recursive: true });
  fs.mkdirSync(path.join(home, 'docs/history'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skill/local-coder/LEAD.md'), LEAD);
  fs.writeFileSync(path.join(home, 'skill/local-coder/ref/LOOP.md'), 'Loop notes.\nWait only with lc wait.\nMore loop text for the file.\n');
  fs.writeFileSync(path.join(home, 'skill/local-coder/ref/OTHER.md'), 'Other notes.\nWait only with lc wait.\nMore other text for the file.\n');
  fs.writeFileSync(path.join(home, 'docs/history/CHANGELOG.md'), '');
  setRenderHook(() => ({ ok: true }));
});
afterEach(() => { setRenderHook(null); setImproveRunner(null); fs.rmSync(home, { recursive: true, force: true }); });

const seed = (target, text) => ['a1', 'a2'].forEach(agent => addSuggestion(home, { from: 'lead', agent, target, kind: 'tokens', text, evidence: 'chat x shows 12 polls in lead-core transcript' }));
function mock(calls, verdict = 'APPLY') {
  return ({ role, prompt }) => {
    calls.push(role);
    if (prompt.includes('analyse how the lc coding harness')) return { ok: true, text: '[]' };
    if (prompt.includes('You are the REFINER')) return { ok: true, text: JSON.stringify({ edits: [{ search: 'Wait only with lc wait.', replace: 'Wait only with lc wait; never poll.' }], reasoning: 'r', expected: 'e', measure: 'm', objective: 'efficiency' }) };
    if (prompt.includes('You are the JUDGE')) return { ok: true, text: JSON.stringify([...prompt.matchAll(/PROPOSAL (p[0-9a-f]+)/g)].map(m => ({ id: m[1], verdict, reasons: 'ok' }))) };
    return { ok: true, text: '[]' };
  };
}

test('human-only glob blocks auto apply; --human applies', async () => {
  const cfg = { improve: { humanOnly: ['skill/**'] } };
  seed('skill:LEAD.md', 'Agents poll lc wait repeatedly; say never poll.');
  setImproveRunner(mock([]));
  await reviewRun(home, cfg, { chats: [] });
  assert.equal(fs.readFileSync(path.join(home, 'skill/local-coder/LEAD.md'), 'utf8'), LEAD);
  const p = listProposals(home).find(x => x.status === 'needs-human');
  assert.ok(p, 'proposal needs-human');
  const r1 = applyProposal(home, p.id, cfg, {});
  assert.equal(r1.ok, false); assert.match(r1.error, /human/);
  const r2 = applyProposal(home, p.id, cfg, { human: true });
  assert.equal(r2.ok, true);
  assert.match(fs.readFileSync(path.join(home, 'skill/local-coder/LEAD.md'), 'utf8'), /never poll/);
});

test('budget: one checker call when maxCheckerCallsPerRun is 1', async () => {
  const calls = [];
  setImproveRunner(mock(calls));
  const rep = await reviewRun(home, { improve: { maxCheckerCallsPerRun: 1 } }, { chats: [] });
  assert.equal(calls.filter(c => c === 'checker').length, 1);
  assert.ok(rep.notes.some(n => /budget/.test(n)));
});

test('budget: maxRefinerCalls 1 gives one refiner call for three clusters', async () => {
  const calls = [];
  setImproveRunner(mock(calls));
  seed('skill:LEAD.md', 'Agents poll lc wait repeatedly; say never poll.');
  seed('skill:ref/LOOP.md', 'Workers reread source files again and again; use lc ask.');
  seed('skill:ref/OTHER.md', 'Briefs paste code blocks; point at functions instead.');
  await reviewRun(home, { improve: { maxRefinerCalls: 1 } }, { chats: [] });
  assert.equal(calls.filter(c => c === 'lead').length, 1);
});
