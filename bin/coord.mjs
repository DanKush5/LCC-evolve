// Coordination for many agents on one machine:
//  - per-repo CLAIMS (which agent owns which files / named regions) + the living .lc/WORKBOARD.md
//  - a MACHINE-WIDE cap on local worker tasks in flight (one llama-server serves every repo)
//  - short per-file write locks for `lc apply`
// State is plain JSON guarded by lock files (O_EXCL), so concurrent `lc` processes cannot corrupt it.
import fs from 'node:fs';
import path from 'node:path';
import * as vmpool from './vmpool.mjs';
import { claimPinned } from './park.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toISOString();

// ---------- locks ----------
export async function withLock(lockPath, fn, { waitMs = 20000, staleMs = 30000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const t0 = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
      break;
    } catch (e) {
      // Windows: a lock file that another process is deleting ("delete pending") answers EPERM/EBUSY/EACCES; retry
      if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      try { if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) { fs.rmSync(lockPath, { force: true }); continue; } } catch {}
      if (Date.now() - t0 > waitMs) throw new Error(`could not get lock ${lockPath}`);
      await sleep(40 + Math.random() * 60);
    }
  }
  try { return await fn(); } finally { fs.rmSync(lockPath, { force: true }); }
}

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
// Atomic write. On Windows rename can fail with EPERM/EBUSY/EACCES while a reader (or AV scanner) has the target
// open; retry with a short backoff using a unique tmp name, then fall back to a direct write.
let _wjSeq = 0;
const _spin = ms => { const sab = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(sab, 0, 0, ms); };
const writeJson = (f, v) => {
  const tmp = f + '.tmp' + process.pid + '_' + (_wjSeq++);
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, f); return; }
    catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
      if (i >= 8) {
        try { fs.writeFileSync(f, JSON.stringify(v, null, 2)); } finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
        return;
      }
      _spin(10 * (i + 1));
    }
  }
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// ---------- machine-wide worker queue ----------
// FIFO tickets. A queued ticket starts when a slot is free AND it is among the first eligible tickets in
// arrival order. Fair share: while OTHER agents are waiting, one agent may hold at most `share` running
// slots; an agent alone on the machine may use every slot. State: { entries: [...], durations: [sec...] }.
export function slotPaths(home) {
  const dir = path.join(home, 'state');
  return { file: path.join(dir, 'queue.json'), lock: path.join(dir, 'queue.lock') };
}
const readQueue = f => { const q = readJson(f, null); return q && Array.isArray(q.entries) ? q : { entries: [], durations: [] }; };
// Queued tickets are polled every second by their waiter, which stamps `seen`. A queued ticket that nobody polls
// (its waiter threw or was abandoned while the process lives on) is a ghost: it would take a grant and block real
// waiters. Drop it after QUEUED_STALE_MS (tickets from older lc versions without `seen`: after LEGACY_STALE_MS of
// queueing). A live waiter whose ticket was dropped re-adds itself on its next poll (acquireSlot) - FIFO by chain kept.
const QUEUED_STALE_MS = 60000, LEGACY_STALE_MS = 10 * 60000;
function pruneQ(q, maxAgeMs) {
  const t = Date.now();
  q.entries = q.entries.filter(e => {
    if (!alive(e.pid) || t - Date.parse(e.state === 'running' ? e.started : e.enq) >= maxAgeMs) return false;
    if (e.state !== 'queued') return true;
    return e.seen ? t - Date.parse(e.seen) < QUEUED_STALE_MS : t - Date.parse(e.enq) < LEGACY_STALE_MS;
  });
  return q;
}

// Which queued tickets may start now (pure; exported for tests).
// adm = { budget, reserve } (tokens): KV admission control. Every running task counts at max(its measured context,
// reserve); a queued task starts only if that sum plus its own reserve stays within budget (one task may always run).
export function kvUsed(entries, reserve) { return entries.filter(e => e.state === 'running').reduce((a, e) => a + Math.max(e.ctx || 0, reserve || 0), 0); }
// Dynamic fair share (pure): the number of tasks an agent may hold while others wait. `nAgents` counts agents with tickets
// plus the caller; the configured share is the upper limit. Fill tickets do not make an agent count.
export function dynShare(cap, share, nAgents) { return Math.min(share, Math.max(1, Math.ceil(cap / Math.max(1, nAgents)))); }
// Manager capacity view (pure): per agent in flight (running + queued, fill tickets listed apart), leads below `min` in flight
// are flagged LOW (the manager may give them work or add a lead), plus idle slots machine-wide. Leads never read this.
export function capacityView(entries, cap, min = 2) {
  const per = {};
  for (const e of entries) { const a = (per[e.agent] ||= { running: 0, queued: 0, fill: 0 }); if (e.prio === 'fill') a.fill++; else a[e.state === 'running' ? 'running' : 'queued']++; }
  const agents = Object.entries(per).map(([agent, v]) => ({ agent, ...v, inFlight: v.running + v.queued, low: v.running + v.queued < min }));
  const running = entries.filter(e => e.state === 'running').length;
  const idle = Math.max(0, cap - running);
  const text = `idle slots ${idle}/${cap}; in flight: ${agents.length ? agents.map(a => `${a.agent} ${a.inFlight}${a.fill ? `+${a.fill} fill` : ''}${a.low ? ' LOW(<' + min + ')' : ''}`).join(', ') : 'none'}`;
  return { agents, idle, text };
}
// Attribution: --agent flag, then LC_AGENT, else 'main' plus a hint for callers that forgot to name themselves.
export function resolveAgent(flagVal, env = process.env) {
  const agent = flagVal || env.LC_AGENT || 'main';
  return { agent, hint: !flagVal && !env.LC_AGENT ? 'hint: no --agent given, so this shows as "main" on the board; pass --agent <your-name> (or set LC_AGENT)' : '' };
}
// pool = { vms: [{ name, key }] } ready pool VMs: a ticket with `pool: true` (browser card, `vm: pool`) is granted only when an idle
// ready pool VM with its key exists; the VM is returned in out.assign[id] (the caller stamps it on the ticket as `vm`).
export function grantable(entries, cap, share, adm, pool) {
  const running = entries.filter(e => e.state === 'running');
  let free = cap - running.length;
  let used = adm ? kvUsed(entries, adm.reserve) : 0, nrun = running.length;
  const per = {};
  // fill class (priority: fill): granted only when no normal ticket is waiting; never counts against any agent's share
  const isFill = e => e.prio === 'fill';
  for (const e of running) if (!isFill(e)) per[e.agent] = (per[e.agent] || 0) + 1;
  // oldest chain first (loop v3: a follow-up call keeps its chain's start time); plain tasks: first come, first served
  const age = e => Date.parse(e.chain || e.enq) || 0;
  const allQueued = entries.filter(e => e.state === 'queued').sort((a, b) => age(a) - age(b) || a.seq - b.seq);
  const queued = allQueued.filter(e => !isFill(e));
  const fills = allQueued.filter(isFill);
  const out = []; Object.defineProperty(out, 'assign', { value: {}, enumerable: false }); // id -> lent pool VM (non-enumerable: deepEqual on the id list still works)
  // Browser scheduling (loop v5, T2): a ticket with kind 'browser' (browsertest in a leased VM) never takes more than ONE slot machine-wide while
  // coder tasks wait; when only browser tasks are queued, more may run, at most one per VM (a VM runs one browser task at a time).
  const isBr = e => e.kind === 'browser';
  const coderWaiting = queued.some(e => !isBr(e));
  let brRunning = running.filter(isBr).length;
  const vmBusy = new Set(running.filter(e => isBr(e) && e.vm).map(e => e.vm));
  // dynamic fair share: with N agents on the machine nobody is held below ceil(cap/N) (4 leads on 6 slots keep 1-2 each,
  // 2 agents 3 each; the configured share is the upper limit); a lone agent (nobody else waiting) fills every slot.
  const nAgents = new Set(entries.filter(e => !isFill(e)).map(e => e.agent)).size;
  share = dynShare(cap, share, nAgents);
  const todo = queued.slice();
  for (const e of [...todo, ...fills]) {
    if (isFill(e) && todo.some(o => !out.includes(o.id))) break; // a normal ticket still waits: hold every fill ticket
    if (free <= 0) break;
    if (isBr(e)) {
      if (coderWaiting && brRunning >= 1) continue;
      if (e.vm && vmBusy.has(e.vm)) continue;
      if (e.pool) {
        const v = (pool?.vms || []).find(x => !vmBusy.has(x.name) && (!e.poolKey || x.key === e.poolKey));
        if (!v) continue; // no idle prepared pool VM: wait (vmpool.tick opens one when the ticket has waited long enough)
        out.assign[e.id] = v.name;
      }
    }
    // work-conserving fair share: over its share an agent is held back only while the OTHER agents' waiting tickets
    // could use the free slots; spare slots nobody else can fill go to whoever has work (no idle GPU slots)
    const othersNeed = queued.filter(o => o.agent !== e.agent && !out.includes(o.id)).length;
    if (!isFill(e) && othersNeed > 0 && (per[e.agent] || 0) >= share && free <= othersNeed) continue;
    if (adm && nrun > 0 && used + adm.reserve > adm.budget) break; // FIFO: do not let smaller later tasks overtake
    if (adm) { used += adm.reserve; nrun++; }
    out.push(e.id); if (!isFill(e)) per[e.agent] = (per[e.agent] || 0) + 1; free--;
    if (isBr(e)) { brRunning++; if (e.vm) vmBusy.add(e.vm); else if (out.assign[e.id]) vmBusy.add(out.assign[e.id]); }
  }
  return out;
}

const avgDuration = q => (q.durations?.length ? q.durations.reduce((a, b) => a + b, 0) / q.durations.length : 90);
export function estimateWait(q, id, cap) {
  const queued = q.entries.filter(e => e.state === 'queued').sort((a, b) => a.seq - b.seq);
  const pos = id ? queued.findIndex(e => e.id === id) : queued.length;
  return { position: pos + 1, waitSec: Math.round(avgDuration(q) * Math.ceil((pos + 1) / cap)) };
}

// Drain hold (lc server drain-restart / hold): while state/drain.json is present and not expired, NO queued task is
// granted a slot (running tasks finish, new ones wait in the queue instead of failing). Expires by itself.
export const drainPath = home => path.join(home, 'state', 'drain.json');
export function readDrain(home) {
  const d = readJson(drainPath(home), null);
  if (!d || typeof d !== 'object') return null;
  if (d.until && Date.now() > Date.parse(d.until)) return null;
  return d;
}
export function setDrain(home, { reason = 'server maintenance', minutes = 90, by = 'lc' } = {}) {
  fs.mkdirSync(path.dirname(drainPath(home)), { recursive: true });
  const d = { reason, by, pid: process.pid, at: now(), until: new Date(Date.now() + minutes * 60000).toISOString() };
  writeJson(drainPath(home), d);
  return d;
}
export function clearDrain(home) { try { fs.rmSync(drainPath(home), { force: true }); } catch {} }

export async function acquireSlot(home, opts, info, onWait) {
  const p = slotPaths(home);
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await withLock(p.lock, () => {
    const q = pruneQ(readQueue(p.file), opts.maxAgeMs);
    q.seq = (q.seq || 0) + 1;
    q.entries.push({ id, pid: process.pid, state: 'queued', seq: q.seq, enq: now(), ...info });
    writeJson(p.file, q);
  });
  let told = false;
  for (;;) {
    let r;
    try { r = await withLock(p.lock, () => {
      const q = pruneQ(readQueue(p.file), opts.maxAgeMs);
      let me = q.entries.find(e => e.id === id);
      if (!me) { q.seq = (q.seq || 0) + 1; me = { id, pid: process.pid, state: 'queued', seq: q.seq, enq: now(), ...info }; q.entries.push(me); }
      me.seen = now();
      const hold = readDrain(home) || opts.admissionHold?.();
      const gr = hold ? [] : grantable(q.entries, opts.cap, opts.share, opts.admit, opts.pool ? opts.pool() : undefined);
      if (!hold && gr.includes(id)) {
        const e = q.entries.find(x => x.id === id);
        e.state = 'running'; e.started = now();
        if (gr.assign?.[id]) e.vm = gr.assign[id];
        writeJson(p.file, q);
        return { started: true };
      }
      writeJson(p.file, q);
      let reason = ''; try { reason = ticketWaitReasons(q.entries, { cap: opts.cap, share: opts.share, admit: opts.admit, drain: hold }).find(t => t.id === id)?.reason || ''; } catch {}
      return { started: false, reason, ...estimateWait(q, id, opts.cap), hold: hold ? hold.reason : undefined, kv: opts.admit ? { used: kvUsed(q.entries, opts.admit.reserve), budget: opts.admit.budget } : undefined, running: q.entries.filter(e => e.state === 'running').length };
    }); } catch (e) {
      // never leave a ghost ticket behind: remove ours (best effort), then fail the caller
      try { await withLock(p.lock, () => { const q = readQueue(p.file); q.entries = q.entries.filter(x => x.id !== id); writeJson(p.file, q); }); } catch {}
      throw e;
    }
    if (r.started) return id;
    if (!told && onWait) { onWait(r); told = true; }
    if (opts.onPoll) { try { opts.onPoll(r); } catch {} } // e.g. vmpool.tick for waiting pool tickets (not awaited by the hook)
    await sleep(1000);
  }
}
// Measured context of a running task (tokens: last prompt + completion), for KV admission control.
export async function setSlotCtx(home, id, tokens) {
  const p = slotPaths(home);
  await withLock(p.lock, () => {
    const q = readQueue(p.file);
    const e = q.entries.find(x => x.id === id);
    if (e) { e.ctx = Math.round(tokens); writeJson(p.file, q); }
  });
}
// Continuing work: before a running task sends its next (bigger) request, wait while the pool would go over the hard
// limit. The longest-running task is never held (progress is guaranteed); everyone else waits at most maxWaitMs.
// Pool pressure: the shared KV pool is over the admission budget AND this slot is in the top half of running tasks by
// context size (the largest contexts compact first; smaller ones are left alone).
export function underPressure(run, id, adm) {
  if (!adm) return false;
  const used = run.reduce((a, e) => a + Math.max(e.ctx || 0, adm.reserve || 0), 0);
  const me = run.find(e => e.id === id);
  if (!me || used <= adm.budget) return false;
  return run.filter(e => (e.ctx || 0) > (me.ctx || 0)).length < Math.ceil(run.length / 2);
}
export async function poolGate(home, id, nextTokens, adm, { maxWaitMs = 600000, pollMs = 5000, maxAgeMs = 12 * 3600e3, onWait } = {}) {
  if (!adm || !adm.hard) return 0;
  const t0 = Date.now(); let told = false;
  for (;;) {
    const q = queueState(home, maxAgeMs);
    const run = q.entries.filter(e => e.state === 'running');
    const me = run.find(e => e.id === id);
    if (!me) return Date.now() - t0;
    const oldest = run.reduce((a, e) => (Date.parse(e.started) < Date.parse(a.started) ? e : a), run[0]);
    const used = run.reduce((a, e) => a + (e.id === id ? Math.max(nextTokens, e.ctx || 0) : Math.max(e.ctx || 0, adm.reserve || 0)), 0);
    if (oldest.id === id || used <= adm.hard || Date.now() - t0 > maxWaitMs) return Date.now() - t0;
    if (!told && onWait) { onWait({ used, hard: adm.hard }); told = true; }
    await sleep(pollMs);
  }
}
export async function releaseSlot(home, id) {
  const p = slotPaths(home);
  await withLock(p.lock, () => {
    const q = readQueue(p.file);
    const e = q.entries.find(x => x.id === id);
    if (e?.started) q.durations = [...(q.durations || []), (Date.now() - Date.parse(e.started)) / 1000].slice(-30);
    q.entries = q.entries.filter(x => x.id !== id);
    writeJson(p.file, q);
  });
}
// The ticket of a running task (the scheduler may have stamped a lent pool VM on it as `vm`).
export function slotEntry(home, id) { return readQueue(slotPaths(home).file).entries.find(e => e.id === id) || null; }
export function queueState(home, maxAgeMs) { return pruneQ(readQueue(slotPaths(home).file), maxAgeMs); }
export function activeSlots(home, maxAgeMs) { return queueState(home, maxAgeMs).entries.filter(e => e.state === 'running'); }
// Under-filled server: fewer than `min` tasks running with nothing queued for `minutes` while some agent holds claims.
// Needs repeated checks (lc load / lc wait health line); state in state/underfill.json, a gap > 3x minutes restarts it.
export function underfillCheck(home, { running, queued, claims, min = 4, minutes = 5, t = Date.now() }) {
  const f = path.join(home, 'state', 'underfill.json');
  const st = readJson(f, null);
  const bad = running < min && queued === 0 && claims > 0;
  try {
    if (!bad) { if (st) fs.rmSync(f, { force: true }); return ''; }
    const since = st && t - st.last < minutes * 3 * 60000 ? st.since : t;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ since, last: t }));
    return t - since >= minutes * 60000 ? 'server under-filled: leads may submit more tasks' : '';
  } catch { return ''; }
}
// Per queued ticket: WHY it is not running (pure). Reasons: drain hold, VM (pool/leased VM busy), writer cap (every slot busy),
// KV (admission budget full), fair share (agent at its share while others wait), browser limit, its turn (FIFO position).
// Returns [{ id, agent, task, reason }] in queue order.
export function ticketWaitReasons(entries, { cap, share, admit, drain, pst } = {}) {
  const running = entries.filter(e => e.state === 'running');
  const queued = entries.filter(e => e.state === 'queued').sort((a, b) => (Date.parse(a.chain || a.enq) || 0) - (Date.parse(b.chain || b.enq) || 0) || a.seq - b.seq);
  const isFill = e => e.prio === 'fill';
  const nAgents = new Set(entries.filter(e => !isFill(e)).map(e => e.agent)).size;
  const sh = dynShare(cap, share || cap, nAgents);
  const per = {}; for (const e of running) if (!isFill(e)) per[e.agent] = (per[e.agent] || 0) + 1;
  const kvFull = !!(admit && running.length && kvUsed(entries, admit.reserve) + admit.reserve > admit.budget);
  const normalQ = queued.filter(e => !isFill(e));
  const brRunning = running.filter(e => e.kind === 'browser').length;
  return queued.map(e => {
    let reason;
    if (drain) reason = `drain hold (${drain.reason || 'maintenance'})`;
    else if (isFill(e)) reason = normalQ.length ? 'fill (waits while normal work is queued)' : running.length >= cap ? 'writer cap' : 'its turn';
    else if (e.kind === 'browser' && e.pool) reason = 'VM (' + (pst && pst.reason ? pst.reason : 'no idle pool VM') + ')';
    else if (e.kind === 'browser' && e.vm && running.some(r => r.kind === 'browser' && r.vm === e.vm)) reason = `VM (${e.vm} busy)`;
    else if (running.length >= cap) reason = (per[e.agent] || 0) >= sh && normalQ.some(o => o.agent !== e.agent) ? 'writer cap + fair share' : 'writer cap';
    else if (kvFull) reason = 'KV';
    else if (e.kind === 'browser' && brRunning >= 1 && normalQ.some(o => o.kind !== 'browser')) reason = 'browser limit (one VM task while coders wait)';
    else if ((per[e.agent] || 0) >= sh && normalQ.some(o => o.agent !== e.agent)) reason = 'fair share';
    else reason = 'its turn';
    return { id: e.id, agent: e.agent, task: e.task, reason };
  });
}
// Short reason class (no detail) for statistics.
export const reasonClass = r => /^drain/.test(r) ? 'drain hold' : /^VM/.test(r) || /^browser/.test(r) ? 'VM wait' : /^KV/.test(r) ? 'KV' : /writer cap/.test(r) ? 'writer cap' : /^fair share/.test(r) ? 'fair share' : /^fill/.test(r) ? 'fill' : 'its turn';

export function loadSummary(home, opts) {
  const q = queueState(home, opts.maxAgeMs);
  const running = q.entries.filter(e => e.state === 'running'), queued = q.entries.filter(e => e.state === 'queued');
  const by = list => Object.entries(list.reduce((m, e) => ((m[e.agent] = (m[e.agent] || 0) + 1), m), {})).map(([a, n]) => `${a} ${n}`).join(', ');
  const est = estimateWait(q, null, opts.cap);
  const newWait = running.length < opts.cap && !queued.length ? 0 : est.waitSec;
  const hold = readDrain(home);
  const pst = vmpool.readState(home), kvFull = !!(opts.admit && running.length && kvUsed(q.entries, opts.admit.reserve) + opts.admit.reserve > opts.admit.budget);
  const waitTxt = queued.length ? vmpool.waitReasons(q.entries, pst, { kvFull, slotsFull: running.length >= opts.cap }) : '';
  const poolTxt = Object.keys(pst.vms).length || queued.some(e => e.pool) ? vmpool.poolLine(pst) : '';
  const cv = capacityView(q.entries, opts.cap);
  const tickets = queued.length ? ticketWaitReasons(q.entries, { cap: opts.cap, share: opts.share, admit: opts.admit, drain: hold, pst }) : [];
  const ticketTxt = tickets.length ? 'ticket waits: ' + tickets.slice(0, 8).map(t => `${t.task || t.id}[${t.agent}] ${t.reason}`).join('; ') + (tickets.length > 8 ? `; +${tickets.length - 8} more` : '') : '';
  return { tickets, agents: cv.agents, idleSlots: cv.idle, drain: hold ? hold.reason : undefined, kvUsed: opts.admit ? kvUsed(q.entries, opts.admit.reserve) : undefined, kvBudget: opts.admit?.budget, running: running.length, queued: queued.length, cap: opts.cap, share: opts.share, avgTaskSec: Math.round(avgDuration(q)), newTaskWaitSec: newWait,
    text: `${opts.admit ? `KV est ${Math.round(kvUsed(q.entries, opts.admit.reserve) / 1000)}k/${Math.round(opts.admit.budget / 1000)}k tokens | ` : ''}${hold ? `DRAIN HOLD (${hold.reason}; new tasks wait until it is released) | ` : ''}running ${running.length}/${opts.cap}${running.length ? ' (' + by(running) + ')' : ''} | queued ${queued.length}${queued.length ? ' (' + by(queued) + ')' : ''} | a new task would wait ~${newWait}s (avg task ${Math.round(avgDuration(q))}s) | fair share ${opts.share} per agent while others wait${waitTxt ? ' | ' + waitTxt : ''}${ticketTxt ? ' | ' + ticketTxt : ''}${poolTxt ? ' | ' + poolTxt : ''} | ${cv.text}`, waitReasons: waitTxt, poolLine: poolTxt };
}

// ---------- delegation audit (who wrote the code: local model or the agent by hand) ----------
// Line-change size between two texts: multiset difference of non-blank trimmed lines (cheap, order-insensitive;
// the same metric is used for lc-applied changes and for the total, so hand = total - lc is consistent).
export function lineDelta(a, b) {
  const count = t => { const m = new Map(); for (const l of String(t).replace(/\r\n/g, '\n').split('\n')) { const k = l.trim(); if (k) m.set(k, (m.get(k) || 0) + 1); } return m; };
  const A = count(a), B = count(b);
  let add = 0, del = 0;
  for (const [k, n] of B) add += Math.max(0, n - (A.get(k) || 0));
  for (const [k, n] of A) del += Math.max(0, n - (B.get(k) || 0));
  return { add, del, total: add + del };
}
const safeName = s => String(s).replace(/[^\w.-]/g, '_');
export const baselineDir = (root, agent) => path.join(root, '.lc', 'baselines', safeName(agent));

// Snapshot each file the first time an agent claims it (absent files are recorded as absent).
export function snapshot(root, agent, rels) {
  const dir = baselineDir(root, agent);
  for (const rel of rels) {
    const b = path.join(dir, rel), absent = b + '.absent';
    if (fs.existsSync(b) || fs.existsSync(absent)) continue;
    fs.mkdirSync(path.dirname(b), { recursive: true });
    const src = path.join(root, rel);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) fs.copyFileSync(src, b); else fs.writeFileSync(absent, '');
  }
}
export function baselineFiles(root, agent) {
  const dir = baselineDir(root, agent), out = [];
  const walk = (d, rel) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r.replace(/\.absent$/, ''));
  } };
  walk(dir, '');
  return [...new Set(out)];
}
export function ledgerOf(board, agent) {
  board.ledger = board.ledger || {};
  return (board.ledger[agent] = board.ledger[agent] || { run: 0, applied: 0, lc: {} });
}

// ---------- per-repo claims ----------
// A claim path is `file`, `folder/` (everything under it) or `file#region` (a named part of a big file).
export function normClaim(p) {
  let [file, region] = String(p).replace(/\\/g, '/').replace(/^\.\//, '').split('#');
  file = file.trim(); region = region?.trim() || null;
  if (!file || file.startsWith('/') || /^[A-Za-z]:/.test(file) || file.split('/').includes('..')) throw new Error(`bad claim path: ${p}`);
  return { file, region };
}
const isDir = c => c.file.endsWith('/');
// Labeled sections (`// #region name`) make region claims real line ranges: two differently named regions of one
// file overlap when their ranges overlap (a section and its sub-section). lc sets the resolver; the board's repo
// root is remembered by updateBoard.
let regionRange = null, boardRoot = null;
export function setRegionResolver(fn) { regionRange = fn; }
export function overlaps(a, b) {
  const af = a.file.toLowerCase(), bf = b.file.toLowerCase();
  if (isDir(a) || isDir(b)) return isDir(a) && isDir(b) ? af.startsWith(bf) || bf.startsWith(af) : isDir(a) ? bf.startsWith(af) : af.startsWith(bf);
  if (af !== bf) return false;
  if (!a.region || !b.region || a.region.toLowerCase() === b.region.toLowerCase()) return true;
  if (regionRange && boardRoot) {
    try {
      const x = regionRange(boardRoot, a.file, a.region), y = regionRange(boardRoot, b.file, b.region);
      if (x && y) return x.start <= y.end && y.start <= x.end;
    } catch {}
  }
  return false;
}
export const claimText = c => c.file + (c.region ? '#' + c.region : '');

export function boardPaths(root) {
  const dir = path.join(root, '.lc');
  return { json: path.join(dir, 'workboard.json'), md: path.join(dir, 'WORKBOARD.md'), lock: path.join(dir, 'workboard.lock') };
}

function liveClaims(board, ttlMin) {
  const keep = [], expired = [];
  for (const c of board.claims) (!claimPinned(c) && Date.now() - Date.parse(c.lastSeen) > ttlMin * 60000 ? expired : keep).push(c); // parked claims never expire (D50)
  return { keep, expired };
}

export async function updateBoard(root, home, opts, fn) {
  boardRoot = root;
  const p = boardPaths(root);
  fs.mkdirSync(path.dirname(p.json), { recursive: true });
  return withLock(p.lock, () => {
    const board = readJson(p.json, { claims: [], events: [] });
    const entries = queueState(home, opts.maxAgeMs).entries;
    const activeOwners = new Set(entries.filter(e=>e.root && path.resolve(e.root)===path.resolve(root)).map(e=>e.agent));
    for (const c of board.claims) if (activeOwners.has(c.agent)) c.lastSeen=now();
    const { keep, expired } = liveClaims(board, opts.claimTtlMin);
    board.claims = keep;
    for (const c of expired) board.events.push({ t: now(), text: `claim expired (no activity ${opts.claimTtlMin} min): ${c.agent} ${claimText(c)}` });
    const out = fn(board);
    board.events = board.events.slice(-40);
    writeJson(p.json, board);
    fs.writeFileSync(p.md, renderBoard(root, board, entries, opts, home));
    return out;
  });
}

// Claim paths for an agent. Refuses (claims nothing) if any path overlaps another agent's live claim.
export function claimIn(board, agent, paths, note) {
  const want = paths.map(normClaim);
  const conflicts = [];
  for (const w of want) for (const c of board.claims) if (c.agent !== agent && overlaps(w, c)) conflicts.push(`${claimText(w)} is held by ${c.agent} (${claimText(c)}${c.note ? ': ' + c.note : ''})`);
  if (conflicts.length) return { ok: false, conflicts };
  for (const w of want) {
    const mine = board.claims.find(c => c.agent === agent && claimText(c).toLowerCase() === claimText(w).toLowerCase());
    if (mine) { mine.lastSeen = now(); if (note) mine.note = note; continue; }
    board.claims.push({ agent, file: w.file, region: w.region, note: note || '', since: now(), lastSeen: now() });
    board.events.push({ t: now(), text: `${agent} claimed ${claimText(w)}${note ? ' (' + note + ')' : ''}` });
  }
  return { ok: true, conflicts: [] };
}

export function releaseIn(board, agent, paths) {
  const want = paths?.length ? paths.map(normClaim) : null;
  const gone = board.claims.filter(c => c.agent === agent && (!want || want.some(w => claimText(w).toLowerCase() === claimText(c).toLowerCase())));
  board.claims = board.claims.filter(c => !gone.includes(c));
  for (const c of gone) board.events.push({ t: now(), text: `${agent} released ${claimText(c)}` });
  return gone.length;
}

// Files a task may edit must not overlap ANOTHER agent's claim. Free files are auto-claimed for this agent.
export function checkAndClaimFiles(board, agent, files, note) {
  const holders = [];
  for (const f of files) {
    const w = normClaim(f);
    for (const c of board.claims) if (c.agent !== agent && overlaps(w, c)) holders.push(`${f} is held by ${c.agent} (${claimText(c)})`);
  }
  if (holders.length) return { ok: false, holders };
  const unowned = files.filter(f => !board.claims.some(c => c.agent === agent && overlaps(normClaim(f), c)));
  if (unowned.length) claimIn(board, agent, unowned, note);
  for (const c of board.claims) if (c.agent === agent) c.lastSeen = now();
  return { ok: true, holders: [] };
}

export function renderBoard(root, board, entries, opts, home) {
  const inRepo = e => path.resolve(e.root || '') === path.resolve(root);
  const active = entries.filter(e => e.state === 'running');
  const queued = entries.filter(e => e.state === 'queued').sort((a, b) => a.seq - b.seq);
  const repoActive = active.filter(inRepo);
  const short = t => t.replace('T', ' ').slice(0, 16);
  const load = home ? loadSummary(home, opts).text : '';
  const lines = [
    '# Workboard',
    '',
    'Living record of who is working on what in this repository. Generated by `lc` on every claim, release, run and apply; do not edit by hand (use `lc claim` / `lc release`, view with `lc board`).',
    '',
    `Updated: ${short(now())} | Local workers running: ${active.length}/${opts.cap} machine-wide, ${repoActive.length} in this repo, ${queued.length} queued machine-wide | Claims expire after ${opts.claimTtlMin} min without activity`,
    ...(load ? ['', `Load: ${load}`] : []),
    '',
    '## Claims (files / regions being worked on)',
    '',
  ];
  if (!board.claims.length) lines.push('_none_');
  else {
    lines.push('| Agent | File / region | Note | Since | Last activity |', '|---|---|---|---|---|');
    for (const c of [...board.claims].sort((a, b) => a.agent.localeCompare(b.agent))) lines.push(`| ${c.agent} | \`${claimText(c)}\` | ${c.note || ''} | ${short(c.since)} | ${short(c.lastSeen)} |`);
  }
  lines.push('', '## Local worker tasks running now (this repo)', '');
  if (!repoActive.length) lines.push('_none_');
  else { lines.push('| Agent | Task | Started |', '|---|---|---|'); for (const a of repoActive) lines.push(`| ${a.agent} | ${a.task} | ${short(a.started)} |`); }
  const agentsHere = [...new Set([...board.claims.map(c => c.agent), ...Object.keys(board.ledger || {})])].sort();
  lines.push('', '## Delegation per agent (local model use; `lc audit` adds hand-written line counts)', '');
  if (!agentsHere.length) lines.push('_none_');
  else {
    lines.push('| Agent | Local tasks run | Applied | Claude patch lines | Claimed for | Flag |', '|---|---|---|---|---|---|');
    for (const a of agentsHere) {
      const led = board.ledger?.[a] || { run: 0, applied: 0 };
      const mine = board.claims.filter(c => c.agent === a);
      const mins = mine.length ? Math.round((Date.now() - Math.min(...mine.map(c => Date.parse(c.since)))) / 60000) : 0;
      const flag = !led.run && mins >= (opts.noTaskWarnMin ?? 5) ? `NO LOCAL TASKS after ${mins} min` : '';
      const cpl = Object.values(led.claudePatch || {}).reduce((x, y) => x + y, 0);
      lines.push(`| ${a} | ${led.run} | ${led.applied} | ${cpl} | ${mine.length ? mins + ' min' : '-'} | ${flag} |`);
    }
  }
  const repoQueued = queued.map((e, i) => ({ ...e, pos: i + 1 })).filter(inRepo);
  lines.push('', '## Queued local worker tasks (this repo; position is machine-wide)', '');
  if (!repoQueued.length) lines.push('_none_');
  else { lines.push('| Position | Agent | Task | Queued since |', '|---|---|---|---|'); for (const e of repoQueued) lines.push(`| ${e.pos} | ${e.agent} | ${e.task} | ${short(e.enq)} |`); }
  lines.push('', '## Recent events', '');
  for (const e of board.events.slice(-15).reverse()) lines.push(`- ${short(e.t)} ${e.text}`);
  return lines.join('\n') + '\n';
}
