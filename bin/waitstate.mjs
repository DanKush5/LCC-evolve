// Wave completion derived from the wave folder + the machine-wide queue (no runner record needed), used by `lc wait`.
// A wave is DONE when: every top-level task has a result.json, nothing of the wave (tasks, review/retry/split
// sub-tasks) is queued or running in the machine-wide queue, no live runner (detached marker .lc-run.json or phase
// marker .lc-phase.json written by every `lc run`) is still working on it (review/triage/checker/report/learn steps),
// and, with settle, review/triage look finished for runs that left no marker (quiet period heuristic).
import fs from 'node:fs';
import path from 'node:path';

export const PHASE_FILE = '.lc-phase.json';
const norm = p => path.resolve(String(p)).replace(/\\/g, '/').toLowerCase();
// task files only: not worker outputs and not ESCALATE notes (<task>.v3note.md), which have no result.json and made
// `lc wait --settle` hang until its 30-min cap after any escalation (2026-11-22)
export const NOT_TASK_MD = /\.(out|v\dnote|note)\.md$/i;
// INTENT.md (the lead's wave intent, read by the checker group pass) and STEERING.md are wave files, not tasks
export const NOT_TASK_NAME = /^(INTENT|STEERING)\.md$/i;
export const isTaskMd = f => /\.md$/i.test(f) && !NOT_TASK_MD.test(f) && !NOT_TASK_NAME.test(path.basename(f));
// display status: a writer that answered "NOTHING TO CHANGE" is NOOP even in a plain (non-v5) result, never NO_EDITS
export const effStatus = r => (r && r.status === 'NO_EDITS' && r.noop ? 'NOOP' : (r && r.status) || '');
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const resultOf = f => f.replace(/\.md$/i, '.result.json');
export const pidAlive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export function writePhase(dir, phase) {
  try { fs.writeFileSync(path.join(dir, PHASE_FILE), JSON.stringify({ pid: process.pid, phase, at: new Date().toISOString() })); } catch {}
}
export function clearPhase(dir) { try { const f = path.join(dir, PHASE_FILE); if (readJson(f)?.pid === process.pid) fs.unlinkSync(f); } catch {} }

// Same task selection as `lc run <dir>`: top-level *.md except *.out.md. Sub-tasks live in retry/ and checks/.
export function waveTasks(dir) {
  const ls = d => { try { return fs.readdirSync(d).filter(isTaskMd).sort().map(f => path.join(d, f)); } catch { return []; } };
  return { top: ls(dir), sub: [...ls(path.join(dir, 'retry')), ...ls(path.join(dir, 'checks'))] };
}

// Queue entries that belong to this wave: exact folder (entries carry `dir`), else task name + same repo.
export function queueEntriesFor(dir, entries, names, repo) {
  const d = norm(dir);
  return (entries || []).filter(e => {
    if (e.dir) { const x = norm(e.dir); return x === d || x.startsWith(d + '/'); }
    if (repo && e.root && norm(e.root) !== norm(repo)) return false;
    return names.has(e.task);
  });
}

// opts: { entries, repo, settle, needsTriage(res), quietSec, now }
export function waveState(dir, opts = {}) {
  const now = opts.now || Date.now(), quiet = (opts.quietSec ?? 90) * 1000;
  const { top, sub } = waveTasks(dir);
  const name = path.basename(dir);
  const names = new Set([...top, ...sub].map(f => path.basename(f, '.md')));
  const results = top.map(f => ({ f, res: readJson(resultOf(f)) }));
  const finished = results.filter(x => x.res).length;
  const inQueue = queueEntriesFor(dir, opts.entries, names, opts.repo);
  const run = inQueue.filter(e => e.state === 'running').length, queued = inQueue.filter(e => e.state === 'queued').length;
  const runner = readJson(path.join(dir, '.lc-run.json'));
  const phase = readJson(path.join(dir, PHASE_FILE));
  const detachedAlive = !!runner && !runner.done && pidAlive(runner.pid);
  const phaseAlive = !!phase && pidAlive(phase.pid);
  const base = { name, total: top.length, finished, running: run, queued, detached: !!runner };
  const out = (done, why, extra = {}) => ({ ...base, done, why, ...extra });

  if (!top.length) return out(false, 'no tasks');
  if (runner && !runner.done && !detachedAlive && !phaseAlive && finished < top.length && !inQueue.length) return out(true, 'RUNNER DIED', { died: true });
  if (detachedAlive || phaseAlive) return out(false, phaseAlive ? (phase.phase || 'running') : 'running');
  if (inQueue.length) return out(false, `${run} running, ${queued} queued`);
  if (finished < top.length) {
    if (phase && !phaseAlive) return out(true, 'RUNNER DIED', { died: true });
    // some tasks finished, the rest left no result and nothing is running, queued or alive for STALE_MS: they died without writing
    // one: count them done so the caller sees MISSING and can re-run
    if (finished && !(opts.noStale)) {
      const newest = Math.max(...[dir, ...results.map(x => resultOf(x.f))].map(mtime));
      if (now - newest >= (opts.staleSec ?? 300) * 1000) return out(true, 'tasks never produced a result', { stale: true });
    }
    return out(false, finished ? 'tasks missing results' : 'not started');
  }
  if (opts.settle) {
    // run by something that left no marker: look for review/triage still in flight
    const newest = Math.max(...[dir, path.join(dir, 'retry'), path.join(dir, 'checks')].flatMap(d => { try { return fs.readdirSync(d).map(f => mtime(path.join(d, f))); } catch { return [0]; } }));
    const quietOk = now - newest >= quiet;
    for (const { f, res } of results) {
      const b = path.basename(f, '.md');
      const rv = path.join(dir, 'checks', `${b}.review.md`);
      if (fs.existsSync(rv) && !fs.existsSync(resultOf(rv)) && now - mtime(rv) < 30 * 60e3) return out(false, `review of ${b} pending`);
      const nt = opts.needsTriage ? opts.needsTriage(res) : '';
      if (nt && !res.triage && !res.autofix && !quietOk) return out(false, `triage of ${b} may be running (${nt})`);
    }
    // retry/split sub-tasks that were created (not run yet) by a loop that is still going: only while recent
    for (const f of sub) if (!fs.existsSync(resultOf(f)) && /\.(r|t|s)\d+(\.|$)/.test(path.basename(f)) && now - mtime(f) < quiet && !quietOk) return out(false, `${path.basename(f)} not run yet`);
  }
  return out(true, 'done');
}

// Machine-wide / per-agent idle: no running or queued entries (of that agent, if given).
export function idleState(entries, agent) {
  const mine = (entries || []).filter(e => !agent || e.agent === agent);
  return { idle: mine.length === 0, running: mine.filter(e => e.state === 'running').length, queued: mine.filter(e => e.state === 'queued').length };
}
