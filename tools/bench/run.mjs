#!/usr/bin/env node
// Distill probe runner: node tools/bench/run.mjs <category> <train|heldout> [--skill <file>]
// Runs each task of the split on the LOCAL model in a throwaway git repo (copy of tools/bench/<category>/),
// with the skill under test appended to the brief, then runs the task's check there.
// Prints ONE JSON line: {"pass":n,"total":n,"traces":["<id>: <why it failed>", ...]}.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const home = path.resolve(here, '..', '..');
const lc = process.env.LC_BIN || path.join(home, 'bin', 'lc.mjs'); // LC_BIN: another lc install (tests)
const [category, split] = process.argv.slice(2);
const si = process.argv.indexOf('--skill');
const skillArg = si > 0 ? process.argv[si + 1] : null;
const fail = (msg) => { process.stderr.write(msg + '\n'); process.exit(2); };

if (!/^[a-z0-9][a-z0-9-]{0,40}$/i.test(category || '') || !/^(train|heldout)$/.test(split || '')) fail('usage: run.mjs <category> <train|heldout> [--skill <file>]');
const root = path.join(here, category);
let manifest;
try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')); } catch { fail(`no bench set: ${root}/manifest.json (lc improve distill drafts it)`); }
const tasks = (manifest.tasks || []).filter(t => t.split === split);
if (!tasks.length) fail(`bench ${category} has no "${split}" tasks`);
let skill = '';
if (skillArg) { try { skill = fs.readFileSync(path.resolve(home, skillArg), 'utf8').slice(0, 8000); } catch { fail(`skill file not readable: ${skillArg}`); } }

const tail = (s, n = 600) => { s = String(s || '').trim(); return s.length > n ? '...' + s.slice(-n) : s; };
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=bench@localhost', '-c', 'user.name=bench', ...a], { cwd, encoding: 'utf8', windowsHide: true });
const runAsync = (args, cwd) => new Promise(res => {
  const p = spawn(process.execPath, args, { cwd, windowsHide: true });
  let out = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
  p.on('close', code => res({ code, out }));
});

async function one(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lc-bench-${category}-`));
  try {
    fs.cpSync(root, dir, { recursive: true, filter: s => path.basename(s) !== 'manifest.json' });
    git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'bench base', '--allow-empty');
    const wave = path.join(dir, '.lc', 'probe', 'w');
    fs.mkdirSync(wave, { recursive: true });
    const id = String(t.id).replace(/[^\w-]/g, '_');
    const body = `---\nrole: coder\ncheck: ${t.check}\nexplore: on\n---\n${t.brief}\n` + (skill ? `\n## Guidance\n${skill}\n` : '');
    fs.writeFileSync(path.join(wave, `${id}.md`), body);
    const r = await runAsync([lc, 'run', wave, '--agent', 'bench-probe', '--no-review', '--settle'], dir);
    const c = spawnSync(t.check, { cwd: dir, shell: true, encoding: 'utf8', timeout: 120000, windowsHide: true });
    if (c.status === 0) return null;
    return `${t.id}: check failed (exit ${c.status})\n${tail((c.stdout || '') + (c.stderr || ''))}\nlc: ${tail(r.out, 300)}`;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

const results = await Promise.all(tasks.map(t => one(t).catch(e => `${t.id}: runner error ${e.message}`)));
const traces = results.filter(Boolean);
console.log(JSON.stringify({ pass: tasks.length - traces.length, total: tasks.length, traces }));
