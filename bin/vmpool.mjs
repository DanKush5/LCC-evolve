// Adaptive VM pool for browser cards (design: Phase 1, runs unprivileged inside lc; no daemon).
//  - Pool VMs are named lc-pool-<n>, owned by lc, prepared for one repo (browser-prep; "key" = the repo's deps hash).
//  - A browser ticket with `vm: pool` is granted by the scheduler (coord.grantable) to any idle, started pool VM
//    whose key matches; the VM is lent for the task and returned when the ticket ends.
//  - tick() runs on scheduler events (waiting pool tickets poll it, task end, lc load, the idle watcher) and opens
//    or closes pool VMs. It only REQUESTS: the broker still enforces its own admission and machine ceiling.
//  - Agent-leased VMs are never used or touched. Coder/reviewer/tester/`lc sh` work never needs a VM.
// Pure parts (planPool, waitReasons, poolLine, readyVms) are unit-tested; I/O goes through injected deps.
import fs from 'node:fs';
import path from 'node:path';

export const POOL_DEFAULTS = { enabled: true, max: 0, // 0 = the broker's maxVms
   openAfterSec: 60, idleStopMin: 5, minUpMin: 10, destroyAfterMin: 240 };
export const FALLBACK_MAX = 3; // today's broker ceiling (0.6 / 0.2) when the broker status gives no maxVms
const OPEN_STALE_MS = 20 * 60000, TICK_GAP_MS = 10000;

export const poolCfg = cfg => ({ ...POOL_DEFAULTS, ...(cfg?.vmPool || {}) });
export const isPoolName = n => /^lc-pool-\d+$/.test(String(n || ''));
export const poolVmName = i => `lc-pool-${i}`;
export const statePath = home => path.join(home, 'state', 'vm-pool.json');
export const emptyState = () => ({ vms: {}, opening: null, reason: '', wantKey: null, lastTick: 0 });
export function readState(home) {
  try { const s = JSON.parse(fs.readFileSync(statePath(home), 'utf8')); return s && typeof s === 'object' ? { ...emptyState(), ...s, vms: s.vms || {} } : emptyState(); } catch { return emptyState(); }
}
function writeState(home, st) {
  const f = statePath(home); fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp' + process.pid; fs.writeFileSync(tmp, JSON.stringify(st, null, 2)); fs.renameSync(tmp, f);
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Pool VMs the scheduler may lend now: running, prepared (key known), not the one being opened. [{ name, key }]
export function readyVms(st) {
  return Object.entries(st.vms || {}).filter(([n, m]) => isPoolName(n) && m.ready && m.running && m.key && st.opening?.name !== n).map(([name, m]) => ({ name, key: m.key }));
}

// ---------- the policy (pure) ----------
// inp: { now, cfg (poolCfg), brVms: [{name, state}], vms: state.vms, busy: Set(names), waiting: [{key, waitedSec}],
//        llmFree, admission: {ok, reasons}|null, maxVms, wantKey, opening }
// -> { actions: [{ act: 'stop'|'destroy'|'start'|'create', name, key?, why }], reason }
export function planPool(inp) {
  const { now, cfg, brVms, busy, waiting, llmFree, admission, wantKey } = inp, vms = inp.vms || {};
  const pool = brVms.filter(v => isPoolName(v.name));
  const actions = [], dying = new Set();
  const matches = key => waiting.some(w => w.key === key);
  for (const v of pool) {
    const m = vms[v.name] || {}, running = v.state === 'Running', busyNow = busy.has(v.name);
    if (busyNow || inp.opening?.name === v.name) continue;
    const stale = m.key && wantKey && m.key !== wantKey && !matches(m.key);
    const upMs = now - (m.openedAt || 0);
    if (!m.key) { actions.push({ act: 'destroy', name: v.name, why: 'unprepared pool VM (a failed or abandoned open)' }); dying.add(v.name); continue; }
    if (running) {
      if (matches(m.key)) continue;
      if (upMs < cfg.minUpMin * 60000) continue; // hysteresis: never close within minUpMin of opening
      if (stale) actions.push({ act: 'stop', name: v.name, why: 'prep hash is stale (a new key is wanted)' });
      else if (m.idleSince && now - m.idleSince >= cfg.idleStopMin * 60000) actions.push({ act: 'stop', name: v.name, why: `idle ${cfg.idleStopMin} min` });
    } else if (!matches(m.key)) {
      if (stale) { actions.push({ act: 'destroy', name: v.name, why: 'prep hash is stale' }); dying.add(v.name); }
      else if (m.stoppedAt && now - m.stoppedAt > cfg.destroyAfterMin * 60000) { actions.push({ act: 'destroy', name: v.name, why: `stopped over ${cfg.destroyAfterMin} min` }); dying.add(v.name); }
    }
  }
  // open rule
  let reason = '';
  if (inp.opening) return { actions, reason: `opening ${String(inp.opening.name).replace(/^lc-/, '')}` };
  const idleReady = key => pool.some(v => v.state === 'Running' && vms[v.name]?.ready && vms[v.name]?.key === key && !busy.has(v.name) && !dying.has(v.name));
  const due = waiting.filter(w => w.waitedSec >= cfg.openAfterSec && !idleReady(w.key)).sort((a, b) => b.waitedSec - a.waitedSec)[0];
  if (!due) return { actions, reason };
  if (llmFree <= 0) return { actions, reason: 'no free LLM slot, so no VM is opened' };
  if (!admission || !admission.ok) return { actions, reason: `broker admission: ${(admission?.reasons || ['unknown']).join('; ')}` };
  const stopped = pool.find(v => v.state !== 'Running' && vms[v.name]?.key === due.key && !dying.has(v.name));
  if (stopped) { actions.push({ act: 'start', name: stopped.name, key: due.key, why: `ticket waited ${due.waitedSec}s` }); return { actions, reason: `opening ${stopped.name.replace(/^lc-/, '')}` }; }
  const max = cfg.max || inp.maxVms || FALLBACK_MAX;
  const live = pool.filter(v => !dying.has(v.name));
  if (live.length >= max) return { actions, reason: `pool at max ${max}` };
  const used = new Set(pool.map(v => v.name));
  let i = 1; while (used.has(poolVmName(i))) i++;
  actions.push({ act: 'create', name: poolVmName(i), key: due.key, why: `ticket waited ${due.waitedSec}s` });
  return { actions, reason: `opening ${poolVmName(i).replace(/^lc-/, '')}` };
}

// ---------- visibility (pure) ----------
export function poolLine(st, maxVms) {
  const names = Object.keys(st.vms || {}).filter(isPoolName);
  const up = names.filter(n => st.vms[n].running).length;
  const busy = Object.values(st.vms || {}).filter(m => m.busy).length;
  const max = st.max ?? maxVms ?? FALLBACK_MAX;
  return `vm pool ${up} up / ${busy} busy / max ${max}`;
}
// "2 wait for VM pool (opening pool-3), 1 waits for KV" for the queued tickets. entries = queue entries.
export function waitReasons(entries, st, { kvFull = false, slotsFull = false } = {}) {
  const counts = new Map();
  for (const e of entries.filter(x => x.state === 'queued' && x.prio !== 'fill')) {
    let r;
    if (e.pool) {
      const ready = readyVms(st).filter(v => v.key === e.poolKey || !e.poolKey);
      const detail = st.opening ? `opening ${String(st.opening.name).replace(/^lc-/, '')}` : ready.length ? `all ${ready.length} busy${st.reason ? '; ' + st.reason : ''}` : st.reason || 'no pool VM yet';
      r = `VM pool (${detail})`;
    } else r = kvFull ? 'KV' : slotsFull ? 'a slot' : 'its turn';
    counts.set(r, (counts.get(r) || 0) + 1);
  }
  return [...counts].map(([r, n]) => `${n} ${n === 1 ? 'waits' : 'wait'} for ${r}`).join(', ');
}

// ---------- I/O (injected) ----------
// deps: { withLock, broker: { status(), op({op,name}) }, prep(name, key, ticket) -> {ok, err}, waitReady?(name), now?(), cfg, entries(), llmFree() }
async function mutate(home, deps, fn) {
  const lock = path.join(home, 'state', 'vm-pool.lock');
  return deps.withLock(lock, () => { const st = readState(home); const r = fn(st); writeState(home, st); return r; });
}
export async function tick(home, deps) {
  const now = deps.now ? deps.now() : Date.now();
  const pc = poolCfg(deps.cfg);
  // claim this tick (throttle: at most one per TICK_GAP_MS machine-wide)
  const go = await mutate(home, deps, st => { if (now - (st.lastTick || 0) < (deps.gapMs ?? TICK_GAP_MS)) return false; st.lastTick = now; return true; });
  if (!go) return { skipped: true };
  const entries = deps.entries();
  const waiting = entries.filter(e => e.state === 'queued' && e.pool).map(e => ({ key: e.poolKey || null, waitedSec: Math.max(0, Math.round((now - Date.parse(e.enq)) / 1000)), ticket: e }));
  const running = entries.filter(e => e.state === 'running' && e.vm && isPoolName(e.vm));
  const busy = new Set(running.map(e => e.vm));
  const s = await deps.broker.status();
  if (!s || s.error) { await mutate(home, deps, st => { st.reason = `VM broker: ${s?.error || 'no answer'}`; }); return { error: s?.error || 'no answer' }; }
  const brVms = (s.vms || []).filter(v => isPoolName(v.name)).map(v => ({ name: v.name, state: v.state }));
  const maxVms = s.limits?.maxVms ?? s.maxVms ?? null;
  const plan = await mutate(home, deps, st => {
    if (st.opening && (!alive(st.opening.pid) || now - st.opening.at > OPEN_STALE_MS)) st.opening = null;
    const newest = [...running, ...waiting].map(x => x.poolKey || x.key).filter(Boolean).pop();
    if (newest) st.wantKey = newest;
    const names = new Set(brVms.map(v => v.name));
    for (const n of Object.keys(st.vms)) if (!names.has(n)) delete st.vms[n]; // destroyed elsewhere
    for (const v of brVms) {
      const m = (st.vms[v.name] ||= {});
      m.running = v.state === 'Running'; m.busy = busy.has(v.name);
      if (m.running && !m.busy) m.idleSince ||= now; else delete m.idleSince;
      if (!m.running) m.stoppedAt ||= now; else delete m.stoppedAt;
    }
    st.max = pc.max || maxVms || FALLBACK_MAX;
    const p = planPool({ now, cfg: pc, brVms, vms: st.vms, busy, waiting, llmFree: deps.llmFree(), admission: s.admission || null, maxVms, wantKey: st.wantKey, opening: st.opening });
    st.reason = p.reason;
    const open = p.actions.find(a => a.act === 'start' || a.act === 'create');
    if (open) st.opening = { name: open.name, at: now, pid: process.pid };
    return p;
  });
  const done = [];
  for (const a of plan.actions) {
    if (a.act === 'stop' || a.act === 'destroy') {
      const r = await deps.broker.op({ op: a.act, name: a.name });
      await mutate(home, deps, st => { if (r.ok) { if (a.act === 'destroy') delete st.vms[a.name]; else { const m = st.vms[a.name] || {}; m.running = false; m.stoppedAt = now; delete m.idleSince; } } else st.reason = `${a.act} ${a.name} failed: ${String(r.err || r.out || '').slice(0, 160)}`; });
      done.push(`${a.act} ${a.name}${r.ok ? '' : ' FAILED'}`);
      continue;
    }
    // start / create (+ prep) = the "opening" step; the claim in state.opening keeps a second process out
    const ticket = waiting.find(w => w.key === a.key)?.ticket || null;
    let ok = false, err = '';
    try {
      const r = await deps.broker.op({ op: a.act, name: a.name });
      if (!r.ok) err = r.refused ? `broker refused: ${r.err}` : `${a.act} failed: ${r.err || r.out || ''}`;
      else if (a.act === 'create') { const p = await deps.prep(a.name, a.key, ticket); ok = !!p?.ok; if (!ok) err = `prep failed: ${p?.err || ''}`; }
      else { if (deps.waitReady) ok = (await deps.waitReady(a.name)) !== false; else ok = true; if (!ok) err = 'guest did not answer'; }
    } catch (e) { err = String(e.message || e); }
    if (!ok && a.act === 'create') { try { await deps.broker.op({ op: 'destroy', name: a.name }); } catch {} }
    await mutate(home, deps, st => {
      st.opening = null;
      if (ok) { const m = (st.vms[a.name] ||= {}); Object.assign(m, { key: a.key, ready: true, running: true, openedAt: Date.now(), busy: false }); delete m.stoppedAt; m.idleSince = Date.now(); st.reason = ''; }
      else { if (a.act === 'create') delete st.vms[a.name]; st.reason = err.slice(0, 200); }
    });
    done.push(`${a.act} ${a.name}${ok ? '' : ' FAILED: ' + err}`);
  }
  return { plan, done };
}
