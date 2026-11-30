#!/usr/bin/env node
// A/B test of two coder prompts on the local model, on a small fixed task suite with known-good tests.
//
//   node tools/ab/run.mjs --a <prompt> --b <prompt> [--reps 2] [--difficulty easy,medium,hard] [--tasks b1,c1] [--dir <scratch dir>] [--agent ab]
//
// <prompt> is a prompt file path, or git:<ref>:<path> (e.g. git:HEAD:prompts/coder-v5.md, the committed version of a prompt you
// are editing). Both arms run at the same time against the same tasks, each lc process told which prompt to use through
// LC_CODER_PROMPT (loop v5 only), so nothing global is swapped and an interrupted run leaves no state to restore.
// Nothing is applied to any repo: tasks run in a scratch git repo built from tools/ab/suite. See tools/ab/README.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------- pure helpers (unit-tested) ----------

/** Parse `lc status <wave>` output into one row per task. */
export function parseStatus(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^(\S+?)(?:\.md)?\s+(PASS|ESCALATE|FAIL|ERROR|TRUNCATED|NO_EDITS|BLOCKED|\(not run\))/);
    if (!m) continue;
    const d = line.match(/\+(\d+)\/-(\d+)/);
    const tok = line.match(/(\d+) local tok/), secs = line.match(/,\s*(\d+)s[,)]/);
    rows.push({ id: m[1], status: m[2] === '(not run)' ? 'NOT_RUN' : m[2], add: d ? +d[1] : null, del: d ? +d[2] : null, tok: tok ? +tok[1] : null, secs: secs ? +secs[1] : null });
  }
  return rows;
}

const mean = xs => { const v = xs.filter(x => Number.isFinite(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

/** rows: [{arm, id, status, add, del, tok, secs}], suite: {tasks:[{id,type,difficulty,refLines}]} -> per arm and group summaries. */
export function aggregate(rows, suite) {
  const meta = Object.fromEntries(suite.tasks.map(t => [t.id, t]));
  const groups = {};
  for (const r of rows) {
    const t = meta[r.id]; if (!t) continue;
    for (const key of ['all', 'difficulty:' + t.difficulty, 'type:' + t.type]) {
      const g = ((groups[key] ||= {})[r.arm] ||= { n: 0, pass: 0, lines: [], over: [], tok: [], secs: [] });
      g.n++;
      if (r.status === 'PASS') {
        g.pass++;
        const lines = (r.add ?? 0) + (r.del ?? 0);
        g.lines.push(lines); g.over.push(lines / t.refLines);
      }
      g.tok.push(r.tok); g.secs.push(r.secs);
    }
  }
  const out = {};
  for (const [key, arms] of Object.entries(groups)) {
    out[key] = {};
    for (const [arm, g] of Object.entries(arms)) out[key][arm] = { n: g.n, pass: g.pass, passRate: g.n ? g.pass / g.n : null, meanLines: mean(g.lines), meanOverRef: mean(g.over), meanTok: mean(g.tok), meanSecs: mean(g.secs) };
  }
  return out;
}

const f = (x, d = 1) => (x == null ? '-' : x.toFixed(d));
export function renderReport(summary, meta) {
  const L = [`# A/B report`, '', `A = ${meta.a}`, `B = ${meta.b}`, `${meta.reps} rep(s) of ${meta.tasks.length} task(s) per arm. Only PASS tasks count towards lines.`, '',
    '"x ref" = changed lines (added + removed) divided by the size of the short reference solution; 1.0 is as small as the reference.', ''];
  const order = k => (k === 'all' ? '0' : k.startsWith('difficulty:') ? '1' + ['easy', 'medium', 'hard'].indexOf(k.slice(11)) : '2' + k);
  L.push('| group | arm | pass | lines | x ref | local tok | secs |', '|---|---|---|---|---|---|---|');
  for (const key of Object.keys(summary).sort((x, y) => order(x).localeCompare(order(y)))) {
    for (const arm of ['A', 'B']) {
      const s = summary[key][arm]; if (!s) continue;
      L.push(`| ${key} | ${arm} | ${s.pass}/${s.n} | ${f(s.meanLines)} | ${f(s.meanOverRef, 2)} | ${f(s.meanTok, 0)} | ${f(s.meanSecs, 0)} |`);
    }
  }
  L.push('', 'Small samples are noisy: treat differences under about 10% of lines or two tasks of pass rate as no difference.');
  return L.join('\n') + '\n';
}

// ---------- runner ----------

function arg(name, def) { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : def; }

function promptText(spec, home) {
  if (spec.startsWith('git:')) {
    const [, ref, ...p] = spec.split(':');
    const r = spawnSync('git', ['-C', home, 'show', `${ref}:${p.join(':')}`], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git show failed for ${spec}: ${r.stderr}`);
    return r.stdout;
  }
  return fs.readFileSync(path.resolve(spec), 'utf8');
}

function main() {
  const home = path.resolve(process.env.LC_HOME || path.join(HERE, '..', '..'));
  const a = arg('a'), b = arg('b');
  if (!a || !b) { console.error('usage: node tools/ab/run.mjs --a <prompt> --b <prompt> [--reps 2] [--difficulty easy,medium,hard] [--tasks id,id] [--dir D] [--agent ab]'); process.exit(2); }
  const reps = +arg('reps', 2), agent = arg('agent', 'ab');
  const suite = JSON.parse(fs.readFileSync(path.join(HERE, 'suite', 'suite.json'), 'utf8'));
  const diffs = arg('difficulty', 'easy,medium,hard').split(','), ids = arg('tasks') ? arg('tasks').split(',') : null;
  const tasks = suite.tasks.filter(t => (ids ? ids.includes(t.id) : diffs.includes(t.difficulty)));
  if (!tasks.length) { console.error('no tasks selected'); process.exit(2); }
  const runId = Date.now().toString(36);
  const dir = path.resolve(arg('dir', path.join(os.tmpdir(), 'lc-ab-' + runId)));
  const lc = (args, env = {}) => spawnSync(process.execPath, [path.join(home, 'bin', 'lc.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });

  // 1. scratch repo from the suite (ref/ solutions stay out of it)
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['src', 'test']) fs.cpSync(path.join(HERE, 'suite', d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(HERE, 'suite', 'package.json'), path.join(dir, 'package.json'));
  const nodeCmd = `"${process.execPath.replace(/\\/g, '/')}"`;
  const waves = { A: [], B: [] };
  for (const arm of ['A', 'B']) for (let r = 1; r <= reps; r++) {
    const w = path.join('waves', arm + r); fs.mkdirSync(path.join(dir, w), { recursive: true }); waves[arm].push(w);
    for (const t of tasks) fs.writeFileSync(path.join(dir, w, t.id + '.md'), fs.readFileSync(path.join(HERE, 'suite', 'tasks', t.id + '.md'), 'utf8').replace(/\{\{NODE\}\}/g, nodeCmd));
  }
  for (const c of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=ab', '-c', 'user.email=ab@example.invalid', 'commit', '-qm', 'ab suite']]) spawnSync('git', c, { cwd: dir });

  // 2. the two prompts go into <home>/prompts/ for the duration of the run (removed afterwards)
  const pfile = { A: `prompts/ab-${runId}-a.md`, B: `prompts/ab-${runId}-b.md` };
  fs.writeFileSync(path.join(home, pfile.A), promptText(a, home)); fs.writeFileSync(path.join(home, pfile.B), promptText(b, home));
  try {
    console.log(`A/B ${tasks.length} tasks x ${reps} reps x 2 arms in ${dir}`);
    for (const arm of ['A', 'B']) {
      const r = lc(['run', ...waves[arm], '--chain', '--agent', agent, '--no-learn', '--detach'], { LC_CODER_PROMPT: pfile[arm] });
      if (r.status !== 0) { console.error(`lc run failed for arm ${arm}:\n${r.stdout}${r.stderr}`); process.exit(1); }
    }
    // 3. wait (lc wait returns after at most 30 min; repeat until it says WAIT DONE)
    for (;;) {
      const w = lc(['wait', ...waves.A, ...waves.B]); const out = (w.stdout || '') + (w.stderr || '');
      console.log(out.trim().split('\n').pop());
      if (/WAIT DONE/.test(out)) break;
      if (/WAIT ERROR|RUNNER DIED/.test(out)) { console.error(out); process.exit(1); }
    }
  } finally {
    for (const p of Object.values(pfile)) try { fs.rmSync(path.join(home, p)); } catch {}
  }

  // 4. collect and report
  const rows = [];
  for (const arm of ['A', 'B']) for (const w of waves[arm]) for (const r of parseStatus(lc(['status', w]).stdout)) rows.push({ arm, wave: w, ...r });
  const summary = aggregate(rows, suite);
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ a, b, reps, rows, summary }, null, 2));
  const report = renderReport(summary, { a, b, reps, tasks });
  fs.writeFileSync(path.join(dir, 'report.md'), report);
  console.log('\n' + report + `\nFiles: ${path.join(dir, 'report.md')}, ${path.join(dir, 'results.json')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
