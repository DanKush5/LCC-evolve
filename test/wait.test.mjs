// lc wait: wave completion derived from the wave folder + queue, however the wave was started.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ws from '../bin/waitstate.mjs';
import { needsTriage } from '../bin/loopv2.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const LC = process.env.LC_BIN || path.join(BIN, 'lc.mjs');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcw-')));
const wave = (names, status = 'OK') => {
  const root = tmp(), dir = path.join(root, '.lc', 'w1');
  fs.mkdirSync(dir, { recursive: true });
  for (const n of names) {
    fs.writeFileSync(path.join(dir, n + '.md'), '---\nrole: coder\n---\nx\n');
    if (status) fs.writeFileSync(path.join(dir, n + '.result.json'), JSON.stringify({ task: path.join(dir, n + '.md'), role: 'coder', status, files: [{ rel: 'a.js' }] }));
  }
  return { root, dir };
};
const q = (dir, task, agent, state = 'running', root) => ({ id: task, pid: process.pid, state, agent, task, root, ...(dir ? { dir } : {}) });

test('finished wave without any runner record is done', () => {
  const { dir } = wave(['01-a', '02-b']);
  const s = ws.waveState(dir, { entries: [], settle: true, needsTriage });
  assert.equal(s.done, true);
  assert.equal(s.finished, 2);
});

test('missing result or own queued/running task -> not done; other agents/waves do not hold it up', () => {
  const { root, dir } = wave(['01-a', '02-b']);
  fs.unlinkSync(path.join(dir, '02-b.result.json'));
  assert.equal(ws.waveState(dir, { entries: [] }).done, false);
  fs.writeFileSync(path.join(dir, '02-b.result.json'), JSON.stringify({ role: 'coder', status: 'OK' }));
  const other = [q(path.join(root, '.lc', 'w2'), '01-a', 'lead-x', 'running', root), q(null, 'zzz', 'lead-y', 'queued', 'C:/other'), q(null, '01-a', 'lead-z', 'queued', 'C:/other/repo')];
  assert.equal(ws.waveState(dir, { entries: other, repo: root }).done, true);
  const mine = [...other, q(dir, '01-a.r1', 'lead-me', 'queued', root)];
  const s = ws.waveState(dir, { entries: mine, repo: root });
  assert.equal(s.done, false);
  assert.equal(s.queued, 1);
  // a review sub-task in checks/ of this wave counts (dir match under the wave folder)
  assert.equal(ws.waveState(dir, { entries: [q(path.join(dir, 'checks'), '01-a.review', 'x', 'running', root)] }).done, false);
  // old-style entries without dir match by task name + repo
  assert.equal(ws.waveState(dir, { entries: [q(null, '01-a', 'x', 'running', root)], repo: root }).done, false);
});

test('live phase marker (review/triage/Haiku in flight) blocks done; dead marker with missing results = RUNNER DIED', () => {
  const { dir } = wave(['01-a']);
  ws.writePhase(dir, 'triage/autofix');
  const s = ws.waveState(dir, { entries: [], settle: true });
  assert.equal(s.done, false);
  assert.match(s.why, /triage/);
  ws.clearPhase(dir);
  assert.equal(ws.waveState(dir, { entries: [] }).done, true);
  // dead runner
  const w2 = wave(['01-a', '02-b']);
  fs.unlinkSync(path.join(w2.dir, '02-b.result.json'));
  fs.writeFileSync(path.join(w2.dir, ws.PHASE_FILE), JSON.stringify({ pid: 2 ** 22 + 12345, phase: 'running tasks' }));
  const d = ws.waveState(w2.dir, { entries: [] });
  assert.equal(d.done, true);
  assert.equal(d.died, true);
});

test('settle: unmarked wave with an unreviewed task or a fresh unresolved failure is not done until quiet', () => {
  const { dir } = wave(['01-a']);
  fs.mkdirSync(path.join(dir, 'checks'));
  fs.writeFileSync(path.join(dir, 'checks', '01-a.review.md'), 'review');
  assert.equal(ws.waveState(dir, { entries: [], settle: true }).done, false); // review task has no result yet
  assert.equal(ws.waveState(dir, { entries: [] }).done, true); // without --settle only results + queue count
  fs.writeFileSync(path.join(dir, 'checks', '01-a.review.result.json'), '{}');
  // failing review, no triage recorded yet, files just written -> triage may still be running
  fs.writeFileSync(path.join(dir, '01-a.result.json'), JSON.stringify({ role: 'coder', status: 'OK', files: [{ rel: 'a' }], checks: { spec: { verdict: 'FAIL' } } }));
  const s = ws.waveState(dir, { entries: [], settle: true, needsTriage, quietSec: 90 });
  assert.equal(s.done, false);
  assert.match(s.why, /triage/);
  assert.equal(ws.waveState(dir, { entries: [], settle: true, needsTriage, quietSec: 90, now: Date.now() + 200e3 }).done, true);
  // triage already recorded -> done at once
  fs.writeFileSync(path.join(dir, '01-a.result.json'), JSON.stringify({ role: 'coder', status: 'OK', files: [{ rel: 'a' }], checks: { spec: { verdict: 'FAIL' } }, triage: [{ round: 1, action: 'escalate' }] }));
  assert.equal(ws.waveState(dir, { entries: [], settle: true, needsTriage }).done, true);
});

test('idle: machine-wide or per agent', () => {
  const es = [q(null, 't1', 'lead-a'), q(null, 't2', 'lead-b', 'queued')];
  assert.equal(ws.idleState(es).idle, false);
  assert.equal(ws.idleState(es, 'lead-c').idle, true);
  const a = ws.idleState(es, 'lead-b');
  assert.equal(a.idle, false);
  assert.equal(a.queued, 1);
  assert.equal(ws.idleState([]).idle, true);
});

test('CLI: lc wait on a wave never started with --detach (no marker) ends with one WAIT DONE line', () => {
  const { root, dir } = wave(['01-a', '02-b']);
  spawnSync('git', ['init', '-q'], { cwd: root });
  const r = spawnSync(process.execPath, [LC, 'wait', dir, '--max', '20', '--root', root], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout.trim(), /^WAIT DONE: w1: 2 OK/);
  assert.equal(r.stdout.trim().split('\n').length, 1);
});

test('CLI: unfinished wave times out with WAIT TIMEOUT exit 4; empty folder is an error', () => {
  const { root, dir } = wave(['01-a', '02-b']);
  fs.unlinkSync(path.join(dir, '02-b.result.json'));
  spawnSync('git', ['init', '-q'], { cwd: root });
  const r = spawnSync(process.execPath, [LC, 'wait', dir, '--max', '1', '--root', root], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stdout, /^WAIT TIMEOUT after \d+s: w1: 1\/2 done/);
  const e = spawnSync(process.execPath, [LC, 'wait', path.join(root, 'nothing'), '--max', '1', '--root', root], { cwd: root, encoding: 'utf8' });
  assert.equal(e.status, 1);
  assert.match(e.stdout, /WAIT ERROR/);
});

test('CLI: never-started wave (only task briefs) fails fast with WAIT ERROR, even with --settle', () => {
  const { root, dir } = wave(['01-a', '02-b'], null);
  spawnSync('git', ['init', '-q'], { cwd: root });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [LC, 'wait', dir, '--settle', '--root', root], { cwd: root, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^WAIT ERROR: wave not started; run it with lc run .*w1 --settle/);
  assert.ok(Date.now() - t0 < 15000);
});

test('settle quiet window never ends a wait while a task of the wave is still running or queued', () => {
  const { root, dir } = wave(['01-a', '02-b']);
  fs.mkdirSync(path.join(dir, 'checks'), { recursive: true });
  const old = new Date(Date.now() - 3600e3);
  for (const f of fs.readdirSync(dir)) try { fs.utimesSync(path.join(dir, f), old, old); } catch {}
  for (const state of ['running', 'queued']) {
    const s = ws.waveState(dir, { entries: [q(dir, '01-a.r1', 'lead-me', state, root)], settle: true, needsTriage, repo: root });
    assert.equal(s.done, false, state);
  }
  assert.equal(ws.waveState(dir, { entries: [], settle: true, needsTriage, repo: root }).done, true);
});

test('help text does not suggest --max for agents; default wait cap is 1800 s', () => {
  const src = fs.readFileSync(LC, 'utf8');
  assert.match(src, /waits at most 1800 s/); assert.doesNotMatch(src, /--max S is optional/); assert.ok(src.includes("|| 1800) * 1000"));
  assert.doesNotMatch(src, /plain "lc wait <wave>" 480/);
  assert.doesNotMatch(src, /flag\('timeout', 480\)/);
});
