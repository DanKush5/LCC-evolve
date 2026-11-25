// Shared fixtures for the runDistill tests: temp home, bench, fake agent and fake probe (no cloud, no local model).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as L from '../../bin/improve-ledger.mjs';

export const OLD_SENTENCE = 'Keep every test file small and focused on one behaviour.';
export const NEW_SENTENCE = 'Write one assertion per behaviour and name each test after the behaviour it checks.';
export const SKILL_TEXT = `# Testing guide\n\nThis guide explains how to write tests for the project.\n${OLD_SENTENCE}\nRun the test command after every change and read the failing output before editing.\nPrefer literal expected values over computed ones.\nNever weaken a test to make it pass.\n`;

export const writeFile = (home, rel, text) => { const p = path.join(home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
export const readFile = (home, rel) => fs.readFileSync(path.join(home, rel), 'utf8');
export const exists = (home, rel) => fs.existsSync(path.join(home, rel));
export const readJsonl = (home, rel) => fs.readFileSync(path.join(home, rel), 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));

export const benchTasks = () => Array.from({ length: 8 }, (_, i) => ({ id: 't' + (i + 1), split: i < 4 ? 'train' : 'heldout', brief: 'brief ' + (i + 1), check: 'node --test t' + (i + 1) + '.test.mjs' }));

// category: bench + (optional) skill file; returns the home path.
export function makeHome({ category = 'testing', skillRel = `skill/local-coder/ref/${category.toUpperCase()}.md`, bench = true, lessons = 2, suggestion = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-'));
  fs.mkdirSync(path.join(home, 'docs', 'history'), { recursive: true });
  if (skillRel) writeFile(home, skillRel, SKILL_TEXT);
  if (bench) writeFile(home, `tools/bench/${category}/manifest.json`, JSON.stringify({ tasks: benchTasks() }));
  for (let i = 0; i < lessons; i++) L.addLesson(home, { role: 'lead', text: `distinct lesson number ${i} about ${category} habits alpha${i}`, category, topic: '', evidence: '' });
  if (suggestion) L.addSuggestion(home, { from: 'checker', agent: 'a1', target: 'lesson', kind: 'friction', text: `suggestion about ${category} handling`, evidence: '', repo: '', category });
  return home;
}

// Fake agent runner. opts: rewrite(prompt) -> object|string (default: one valid edit), verdict ('APPLY'|'REJECT'), draft, text (new skill).
export function makeRun(opts = {}) {
  const calls = [];
  const run = async args => {
    calls.push({ ...args });
    const p = args.prompt;
    let out;
    if (p.includes('You are the REWRITER')) out = opts.rewrite ? opts.rewrite(p, calls.length) : { edits: [{ search: OLD_SENTENCE, replace: NEW_SENTENCE }], reasoning: 'r', expected: 'e' };
    else if (p.includes('You are the JUDGE')) { const id = (/PROPOSAL (p[0-9a-f]+)/.exec(p) || [])[1]; out = [{ id, verdict: opts.verdict || 'APPLY', reasons: 'ok' }]; }
    else if (p.includes('Draft a small benchmark')) out = opts.draft;
    else if (p.includes('Draft a compact skill file')) out = opts.skill;
    else out = { skip: 'unexpected prompt' };
    return { ok: true, text: typeof out === 'string' ? out : JSON.stringify(out) };
  };
  run.calls = calls; return run;
}

// Fake probe: rates = { base: [heldoutPass, trainPass], cand: [heldoutPass, trainPass] | (n)=>[..] } out of 4. Baseline = no skillText.
export function makeProbe({ base = [1, 1], cand = [3, 3] } = {}) {
  let n = 0; const seen = [];
  return { seen, validate: async () => [], run: async ({ split, skillText }) => {
    seen.push({ split, cand: !!skillText });
    let r = base;
    if (skillText) r = typeof cand === 'function' ? cand(n) : cand; // n = index of the candidate iteration (0-based)
    if (skillText && split === 'heldout') n++; // one held-out run per iteration, after its train run
    return { pass: split === 'heldout' ? r[0] : r[1], total: 4, traces: ['trace: failed ' + split] };
  } };
}
