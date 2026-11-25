// Brief 182: attempt history, audit attribution, auto librarian, fair share, under-fill note, citation measure.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as coord from '../bin/coord.mjs';
import * as lib from '../bin/library.mjs';
import * as libt from '../bin/libtools.mjs';
import * as v4 from '../bin/loopv4.mjs';
import { auditAgent, attemptChain, readAttempts, recordAttempt, setFrontKey } from '../bin/lc.mjs';

const OPTS = { cap: 6, share: 3, claimTtlMin: 120, maxAgeMs: 3600e3, noTaskWarnMin: 5 };
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc182-')));

test('attempt history: runs, retries and re-submissions share one chain; budget from front matter', () => {
  const wave = tmp(); fs.mkdirSync(path.join(wave, 'retry'));
  const t = path.join(wave, '07-sim-deny.md');
  fs.writeFileSync(t, '---\nrole: coder\n---\nbrief\n');
  const r1 = path.join(wave, 'retry', '07-sim-deny.r1.md'), v2 = path.join(wave, 'retry', '07-sim-deny.r1.v2.md');
  assert.equal(attemptChain(r1).file, attemptChain(t).file);
  assert.equal(attemptChain(v2).id, attemptChain(t).id);
  assert.deepEqual(readAttempts(t), []);
  let a = recordAttempt(t, { status: 'ESCALATE', v3: { note: 'WRONG: x' } }, {});
  assert.equal(a.n, 1); assert.equal(a.max, 3);
  fs.writeFileSync(r1, '---\nrole: coder\n---\nr1\n');
  a = recordAttempt(r1, { status: 'ESCALATE', note: 'again' }, {});
  assert.equal(a.n, 2);
  a = recordAttempt(t, { status: 'OK' }, {}); // PASS does not count
  assert.equal(a.n, 2); assert.equal(a.total, 3);
  const hist = readAttempts(r1);
  assert.equal(hist.length, 3);
  assert.equal(v4.attemptBudget({}, hist.concat([{ result: 'FAIL' }])).exhausted, true);
  setFrontKey(t, 'attempts', 6);
  assert.match(fs.readFileSync(t, 'utf8'), /attempts: 6/);
  assert.equal(recordAttempt(t, { status: 'FAIL' }, {}).max, 6);
  setFrontKey(t, 'attempts', 2);
  assert.equal((fs.readFileSync(t, 'utf8').match(/attempts:/g) || []).length, 1);
});

test('audit: other leads lc-applied lines on a shared file are not hand-written, even after their release', async () => {
  const root = tmp(), home = tmp();
  fs.mkdirSync(path.join(root, 'src'));
  const f = path.join(root, 'src', 'App.tsx');
  fs.writeFileSync(f, 'export const A = 1;\n');
  await coord.updateBoard(root, home, OPTS, b => coord.claimIn(b, 'lead-a', ['src/App.tsx#a']));
  coord.snapshot(root, 'lead-a', ['src/App.tsx']);
  await new Promise(r => setTimeout(r, 20));
  // lead-b applies 5 lines through lc, then releases everything (ledger deleted, claims gone)
  fs.appendFileSync(f, 'const b1 = 1;\nconst b2 = 2;\nconst b3 = 3;\nconst b4 = 4;\nconst b5 = 5;\n');
  await coord.updateBoard(root, home, OPTS, b => { b.applyLog = [{ t: new Date().toISOString(), agent: 'lead-b', rel: 'src/App.tsx', n: 5 }]; });
  // lead-a applies 3 lines through lc
  fs.appendFileSync(f, 'const a1 = 1;\nconst a2 = 2;\nconst a3 = 3;\n');
  await coord.updateBoard(root, home, OPTS, b => { const l = coord.ledgerOf(b, 'lead-a'); l.run++; l.applied++; l.lc['src/App.tsx'] = 3; });
  const board = JSON.parse(fs.readFileSync(coord.boardPaths(root).json, 'utf8'));
  // lead-a still holds its region claim: shared path
  assert.equal(auditAgent(root, board, 'lead-a').handLines, 0);
  assert.equal(auditAgent(root, board, 'lead-a').lcLines, 3);
  // claim released (non-shared path), and a real hand edit by lead-a still shows
  board.claims = [];
  assert.equal(auditAgent(root, board, 'lead-a').handLines, 0);
  fs.appendFileSync(f, 'const h1 = 1;\nconst h2 = 2;\n');
  assert.equal(auditAgent(root, board, 'lead-a').handLines, 2);
});

test('fair share: 4 leads keep their share, a lone lead fills all 6 slots', () => {
  const E = (id, agent, state, seq) => ({ id, agent, state, seq, enq: new Date(1000 + seq).toISOString() });
  const lone = [...Array(8)].map((_, i) => E('x' + i, 'lead-a', 'queued', i));
  assert.equal(coord.grantable(lone, 6, 3).length, 6);
  // a holds 1 running with a deep queue; three more leads have one queued task each: all get a slot
  const ents = [E('r1', 'a', 'running', 1), ...[3, 4, 5, 6, 7].map(i => E('qa' + i, 'a', 'queued', i)), E('qb', 'b', 'queued', 8), E('qc', 'c', 'queued', 9), E('qd', 'd', 'queued', 10)];
  const g = coord.grantable(ents, 6, 3);
  for (const x of ['qb', 'qc', 'qd']) assert.ok(g.includes(x), x);
  // work-conserving (2026-11-24): 5 free slots, the 3 other leads need 3 -> a fills the 2 spare ones (no idle slot)
  assert.equal(g.length, 5);
  assert.equal(g.filter(x => x.startsWith('qa')).length, 2);
});

test('under-fill note after 5 minutes of < 4 running, nothing queued, claims held', () => {
  const home = tmp(), t0 = Date.now();
  const a = { running: 2, queued: 0, claims: 1 };
  assert.equal(coord.underfillCheck(home, { ...a, t: t0 }), '');
  assert.equal(coord.underfillCheck(home, { ...a, t: t0 + 4 * 60000 }), '');
  assert.match(coord.underfillCheck(home, { ...a, t: t0 + 5.5 * 60000 }), /under-filled/);
  assert.equal(coord.underfillCheck(home, { ...a, queued: 1, t: t0 + 6 * 60000 }), '');
  assert.equal(coord.underfillCheck(home, { ...a, t: t0 + 7 * 60000 }), ''); // restarted
});

test('auto librarian: starts at >= 8 pending, once per gap, never throws', () => {
  const root = tmp(), home = tmp();
  const cfg = { library: { autoLibrarian: true, librarianMinPending: 8, librarianMinGapMin: 30 } };
  const calls = [];
  const spawn = (cmd, args, o) => calls.push({ args, log: o.logFile });
  assert.equal(libt.maybeAutoLibrarian(root, cfg, { home, spawn }).started, false);
  lib.withLib(root, home, l => { for (let i = 0; i < 8; i++) l.pending.push({ pid: 'p-' + i, p: { when: 'w' + i, rule: 'r' + i }, support: 1, cards: [], sources: [], repos: [] }); });
  const now = Date.now();
  assert.equal(libt.maybeAutoLibrarian(root, { library: { autoLibrarian: false } }, { home, spawn, now }).started, false);
  assert.equal(libt.maybeAutoLibrarian(root, cfg, { home, spawn, now }).started, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].log.endsWith('librarian.log'));
  assert.ok(calls[0].args.includes('review'));
  assert.equal(libt.maybeAutoLibrarian(root, cfg, { home, spawn, now: now + 10 * 60000 }).started, false);
  assert.equal(libt.maybeAutoLibrarian(root, cfg, { home, spawn, now: now + 31 * 60000 }).started, true);
  assert.equal(libt.maybeAutoLibrarian(root, cfg, { home, spawn: () => { throw new Error('boom'); }, now: now + 99 * 60000 }).started, false);
});

test('citation measure: per rule and topic, only episodes with a citation line', () => {
  const root = tmp(), home = tmp();
  lib.withLib(root, home, l => { l.rules.push({ ...lib.newRule({ when: 'editing react hooks inside loops', rule: 'never call hooks in loops', topic: 'react/hooks' }, l.ids()), shelf: 'repo' }); });
  const id = lib.loadLib(root, home).rules[0].id;
  const dir = lib.episodesDir(root); fs.mkdirSync(dir, { recursive: true });
  const ep = (n, x) => fs.writeFileSync(path.join(dir, n + '.json'), JSON.stringify({ v: 1, t: new Date().toISOString(), task: n, retrieved: [id], cited: [], ...x }));
  ep('a', { citeLine: true, cited: [id] });
  ep('b', { citeLine: true });
  ep('c', { citeLine: true, cited: [id], harm: [{ rule: id, why: 'x' }] });
  ep('d', { citeLine: false, cited: [id] });
  const m = libt.citationMeasure(root, { home });
  assert.equal(m.withCitations, 3);
  assert.deepEqual([m.rules[0].shown, m.rules[0].followed, m.rules[0].violated], [3, 2, 1]);
  assert.equal(m.topics[0].key, 'react/hooks');
});
