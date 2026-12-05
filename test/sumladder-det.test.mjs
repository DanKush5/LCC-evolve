import test from 'node:test';
import assert from 'node:assert/strict';
import { detSection, renderDet, skipProse, r6Sections, r6ProseEligible, serveDet } from '../bin/sumladder-det.mjs';
import { sectionsOf } from '../bin/sumladder.mjs';
import { est } from '../bin/summaries.mjs';

// ---------- FIXTURES ----------

const APP_REL = 'src/App.tsx';
const APP = `import React from 'react';
import { formatDate } from './util';

// #region header
/**
 * Renders the top header.
 * Keeps the title in sync with the route.
 */
export function Header(props) {
  return props.title;
}
// #endregion

// #region counter
// why: the counter must survive hot reload so the user keeps D12 progress.
// brief 283 owns the persistence rule.
// because the reducer is shared with the sidebar
export function useCounter(initial) {
  const [n, setN] = useState(initial);
  return { n, setN, label: formatDate(n) };
}
// #endregion
`;

const PLAN_REL = 'docs/PLAN.md';
const PLAN = `# Plan

Intro paragraph for the plan.

## Goals

We ship the deterministic view first. It is cheap and exact.

## Risks

- Token drift
- Stale anchors
`;

const BIG_TS = [
  "import { est } from './summaries.mjs';",
  '',
  'export interface Row {',
  '  id: number;',
  '}',
  '',
  ...Array.from({ length: 36 }, (_, i) => [
    `export function fn${i}(a, b) {`,
    `  const x = est(a) + ${i};`,
    '  if (x > b) return x;',
    '  return b;',
    '}',
    '',
  ]).flat(),
].join('\n');

const HUGE = Array.from({ length: 300 }, (_, i) => [
  `// why: keep handler${i} idempotent because replays happen (brief ${100 + i})`,
  `export function handler${i}(req, res) {`,
  `  // D${i} tracks the retry budget for handler${i}`,
  `  return req.body.value${i} + res.status;`,
  '}',
  '',
]).flat().join('\n');

// ---------- helpers ----------

const secNamed = (text, rel, re) => {
  const s = sectionsOf(text, rel).find(x => re.test(x.name));
  assert.ok(s, `no section matching ${re}`);
  return s;
};

const stubCommits = () => ['feat: x', 'fix: y'];

// ---------- detSection ----------

test('detSection anchor is rel/slash:start-end', () => {
  const sec = secNamed(APP, APP_REL, /counter/);
  const d = detSection(APP, APP_REL, sec);
  assert.equal(d.anchor, `src/App.tsx:${sec.start}-${sec.end}`);
  const dw = detSection(APP, 'src\\App.tsx', sec);
  assert.ok(dw.anchor.startsWith('src/App.tsx:'));
});

test('detSection symbols hold the first line verbatim (trimmed, <=160 chars)', () => {
  const sec = secNamed(APP, APP_REL, /header/);
  const d = detSection(APP, APP_REL, sec);
  assert.ok(d.symbols.includes('export function Header(props) {'));
  for (const s of d.symbols) assert.ok(s.length <= 160);
});

test('detSection imports mirror the section imports', () => {
  const sec = secNamed(APP, APP_REL, /counter/);
  const d = detSection(APP, APP_REL, sec);
  assert.ok(Array.isArray(d.imports));
  assert.deepEqual(d.imports, sec.imports);
});

test('detSection docs include JSDoc and why-comments, at most 3', () => {
  const header = detSection(APP, APP_REL, secNamed(APP, APP_REL, /header/));
  assert.ok(header.docs.some(d => d.includes('Renders the top header')));

  const counter = detSection(APP, APP_REL, secNamed(APP, APP_REL, /counter/));
  assert.ok(counter.docs.length <= 3);
  assert.ok(counter.docs.some(d => d.includes('hot reload')));

  const md = detSection(PLAN, PLAN_REL, secNamed(PLAN, PLAN_REL, /Goals/), {});
  assert.ok(md.docs.some(d => d.includes('deterministic view')));

  const lines = Array.from({ length: 5 }, (_, i) => `// why: reason ${i} because it matters`);
  const synth = [...lines, 'export const z = 1;'].join('\n');
  const sec = { name: 'z', start: 1, end: 6, symbols: [{ line: 6 }], imports: [] };
  const ds = detSection(synth, 'x.ts', sec);
  assert.ok(ds.docs.length <= 3);
});

test('detSection ids collect D-numbers and brief numbers', () => {
  const d = detSection(APP, APP_REL, secNamed(APP, APP_REL, /counter/));
  assert.ok(d.ids.includes('D12'));
  assert.ok(d.ids.includes('brief 283'));
  assert.ok(d.ids.length <= 8);
});

test('detSection commits come from the option, capped at 3', () => {
  const sec = secNamed(APP, APP_REL, /counter/);
  const d = detSection(APP, APP_REL, sec, { commits: ['a', 'b', 'c', 'd'] });
  assert.deepEqual(d.commits, ['a', 'b', 'c']);
  const none = detSection(APP, APP_REL, sec);
  assert.deepEqual(none.commits, []);
});

// ---------- renderDet ----------

test('renderDet omits empty fields', () => {
  const out = renderDet({ name: 'x', anchor: 'a.ts:1-2', symbols: [], imports: [], docs: [], ids: [], commits: [] });
  assert.equal(out.split('\n').length, 1);
  assert.ok(out.startsWith('## x'));
  for (const tag of ['defines:', 'imports:', 'doc:', 'ids:', 'commit:']) assert.ok(!out.includes(tag));
});

test('renderDet renders every non-empty field', () => {
  const out = renderDet({
    name: 'x', anchor: 'a.ts:1-2', symbols: ['export const a = 1;'], imports: ['./b'],
    docs: ['why: c'], ids: ['D1'], commits: ['feat: y'],
  });
  for (const tag of ['defines: ', 'imports: ', 'doc: ', 'ids: ', 'commit: ']) assert.ok(out.includes(tag));
});

// ---------- skipProse ----------

test('skipProse skips sections with no symbols (why no-symbols)', () => {
  const text = 'plain prose only\nsecond line\n';
  const r = skipProse(text, { start: 1, end: 2 }, 'notes.ts');
  assert.equal(r.skip, true);
  assert.equal(r.why, 'no-symbols');
});

test('skipProse skips short type-only sections (why types-only)', () => {
  const text = 'export interface Opts {\n  a: number;\n}\n';
  const r = skipProse(text, { start: 1, end: 3 }, 'opts.ts');
  assert.equal(r.skip, true);
  assert.equal(r.why, 'types-only');
});

test('skipProse skips import-only sections', () => {
  const text = "import { a } from './a';\nexport { b } from './b';\n";
  const r = skipProse(text, { start: 1, end: 2 }, 'barrel.ts');
  assert.equal(r.skip, true);
  assert.ok(['no-symbols', 'imports-only'].includes(r.why));
});

test('skipProse does not skip a real function body', () => {
  const text = 'export function add(a, b) {\n  return a + b;\n}\n';
  const r = skipProse(text, { start: 1, end: 3 }, 'add.ts');
  assert.equal(r.skip, false);
  assert.equal(r.why, '');
});

// ---------- r6ProseEligible ----------

test('r6ProseEligible: true for a small non-skipped section, false otherwise', () => {
  const fn = 'export function add(a, b) {\n  return a + b;\n}\n';
  assert.equal(r6ProseEligible(fn, { start: 1, end: 3 }, 'add.ts'), true);

  const prose = 'plain prose only\nsecond line\n';
  assert.equal(r6ProseEligible(prose, { start: 1, end: 2 }, 'notes.ts'), false);

  const long = Array.from({ length: 90 }, (_, i) =>
    i === 0 ? 'export function big() {' : i === 89 ? '}' : `  const v${i} = ${i};`).join('\n');
  assert.equal(r6ProseEligible(long, { start: 1, end: 90 }, 'big.ts'), false);

  const edge = Array.from({ length: 80 }, (_, i) =>
    i === 0 ? 'export function big() {' : i === 79 ? '}' : `  const v${i} = ${i};`).join('\n');
  assert.equal(r6ProseEligible(edge, { start: 1, end: 80 }, 'edge.ts'), true);
});

// ---------- r6Sections ----------

test('r6Sections: every section is at most 80 lines', () => {
  const secs = r6Sections(BIG_TS, 'lib/big.ts');
  assert.ok(secs.length >= 2);
  for (const s of secs) assert.ok(s.end - s.start + 1 <= 80, `${s.name} too long`);
});

test('r6Sections: chunks cover the file contiguously', () => {
  const secs = r6Sections(BIG_TS, 'lib/big.ts');
  const raw = sectionsOf(BIG_TS, 'lib/big.ts');
  assert.equal(secs[0].start, raw[0].start);
  assert.equal(secs[secs.length - 1].end, raw[raw.length - 1].end);
  for (let i = 1; i < secs.length; i++) assert.equal(secs[i].start, secs[i - 1].end + 1);
});

// ---------- serveDet ----------

test('serveDet uses the injected commitsOf and never touches git', () => {
  const calls = [];
  const out = serveDet('/repo', APP_REL, APP, {
    commitsOf: (root, rel, start, end, n) => { calls.push([root, rel, start, end, n]); return stubCommits(); },
  });
  assert.ok(calls.length > 0);
  assert.ok(calls.every(c => c[0] === '/repo' && c[1] === APP_REL && c[4] === 3));
  assert.ok(out.includes('commit: feat: x'));
});

test('serveDet reports an unknown section with the section list', () => {
  const out = serveDet('/repo', APP_REL, APP, { section: 'nope', commitsOf: () => [] });
  assert.ok(out.includes('no section "nope"'));
  assert.ok(out.includes('sections:'));
});

test('serveDet with a known section name returns that section only', () => {
  const name = r6Sections(APP, APP_REL).find(s => /counter/.test(s.name)).name;
  const out = serveDet('/repo', APP_REL, APP, { section: `## ${name}`, commitsOf: () => [] });
  assert.ok(out.startsWith(APP_REL));
  assert.ok(out.includes(`## ${name}`));
});

test('serveDet is deterministic', () => {
  const opts = { commitsOf: stubCommits };
  const a = serveDet('/repo', APP_REL, APP, opts);
  const b = serveDet('/repo', APP_REL, APP, opts);
  assert.equal(a, b);
});

test('serveDet stays within the 1500-token cap on a huge fixture', () => {
  const out = serveDet('/repo', 'src/handlers.ts', HUGE, {
    commitsOf: () => ['x'.repeat(120), 'y'.repeat(120), 'z'.repeat(120)],
  });
  assert.ok(est(out) <= 1500);
  assert.ok(out.length <= 6200);
  assert.match(out, /\(capped\)/);
});

test('serveDet returns a string and writes nothing (missing root, no git)', () => {
  const out = serveDet('Z:/definitely/missing/root', APP_REL, APP);
  assert.equal(typeof out, 'string');
  assert.ok(out.startsWith(APP_REL));
});