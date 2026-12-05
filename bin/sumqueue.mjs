// Fill queue for background summaries (brief 303, BACKGROUND-SUMMARIES D114/D118). OFF unless summaries.enabled.
// Priorities: P1 interactive misses, P2 new files + paths named in queued WAVES.md briefs, P3 changed files, P5 backfill.
// Fill-class tickets (prio:'fill') are granted only when no normal ticket waits and never count as activity for the idle watcher.
// Gates (D118): idle slots only, at most maxFill at once, KV headroom >= 30%, no open KV/VRAM monitor alert, 90 s per call,
// ctx <= 8k, dailySlotHours. Never starts the server; when the server stops, in-flight calls abort and the entries stay queued.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as S from './summaries.mjs';
import * as coord from './coord.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const qFile = root => path.join(S.sumDir(root), 'queue.json');
const stFile = home => path.join(home, 'state', 'sum-stats.json'); // the daily fill budget is machine-wide, not per repo
const today = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const homeDir = () => process.env.LC_HOME || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const stateFiles = home => ({ pid: path.join(home, 'state', 'sumfill.pid'), act: path.join(home, 'state', 'sumfill.json'), repos: path.join(home, 'state', 'sum-repos.json') });

// ---------- queue ----------
export function readQueue(root) { const q = readJ(qFile(root), null); return q && Array.isArray(q.items) ? q : { items: [], lastHead: null }; }
const writeQueue = (root, q) => S.writeJ(qFile(root), q);
export function registerRepo(home, root) { try { const f = stateFiles(home).repos; const l = readJ(f, []); if (!l.includes(root)) { l.push(root); S.writeJ(f, l.slice(-20)); } } catch {} }
// Add / raise a path. Never throws; ineligible paths are ignored.
export function enqueue(root, rel, prio, { rank = 0, now = Date.now(), home } = {}) {
  rel = String(rel).replace(/\\/g, '/');
  if (!S.eligiblePath(rel).ok) return false;
  const q = readQueue(root), it = q.items.find(i => i.path === rel);
  if (it) { if (prio < it.prio) it.prio = prio; } else q.items.push({ path: rel, prio, at: now, rank, tries: 0 });
  writeQueue(root, q); if (home) registerRepo(home, root); return true;
}
// Next item to fill (pure given `ctx`): by prio, then rank, then age. Skips claimed paths, unstable files (mtime < debounce,
// except P1), paths refreshed within the hour (P3+), already-fresh records and `exclude`.
export function pickNext(root, o, { now = Date.now(), claims = [], exclude = new Set() } = {}) {
  const q = readQueue(root), ix = S.readIndex(root), debounce = o.debounceMin * 60000;
  const items = q.items.filter(i => !exclude.has(i.path)).sort((a, b) => a.prio - b.prio || (b.rank || 0) - (a.rank || 0) || a.at - b.at);
  const drop = [];
  let pick = null;
  for (const it of items) {
    if (it.tries >= 3) { drop.push(it.path); continue; }
    if (S.claimFor(claims, it.path)) continue;
    let st; try { st = fs.statSync(path.join(root, it.path)); } catch { drop.push(it.path); continue; }
    if (it.prio > 1 && now - st.mtimeMs < debounce) continue;
    const rec = ix[it.path];
    if (it.prio >= 3 && rec && now - Date.parse(rec.at) < 3600e3) continue;
    pick = it; break;
  }
  if (drop.length) { q.items = q.items.filter(i => !drop.includes(i.path)); writeQueue(root, q); }
  return pick;
}
export function done(root, rel) { const q = readQueue(root); q.items = q.items.filter(i => i.path !== rel); writeQueue(root, q); }
export function fail(root, rel) { const q = readQueue(root), it = q.items.find(i => i.path === rel); if (it) { it.tries = (it.tries || 0) + 1; writeQueue(root, q); } }
// P5 backfill: every eligible model-summarisable file without a fresh record, ordered by import fan-in (most imported first).
export function backfill(root, o, { limit = 100000 } = {}) {
  const files = S.trackedFiles(root), g = S.importGraph(root, files), q = readQueue(root), have = new Set(q.items.map(i => i.path));
  let n = 0;
  for (const f of files) {
    if (n >= limit) break;
    if (have.has(f) || !S.eligiblePath(f, o).ok || !/\.(tsx?|jsx?|mjs|cjs|md|py|ps1|css)$/i.test(f)) continue;
    let info; try { info = S.readFileInfo(root, f, o); } catch { continue; }
    if (!info.ok || info.det) continue;
    const text = info.text; if (S.readRec(root, S.blobSha(info.buf))) continue;
    q.items.push({ path: f, prio: 5, at: Date.now(), rank: (g.get(f)?.size || 0) * 10 + Math.min(9, Math.floor(info.size / 8192)), tries: 0 }); n++;
  }
  writeQueue(root, q); return n;
}

// ---------- repo poll (HEAD / porcelain; also P2 paths named in queued WAVES.md briefs) ----------
const gitOut = (root, args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).stdout || '';
export function pollRepo(root, o, { home, now = Date.now() } = {}) {
  const head = gitOut(root, ['rev-parse', 'HEAD']).trim(); if (!head) return { added: 0 };
  const q = readQueue(root); let added = 0;
  const add = (p, prio) => { if (enqueue(root, p, prio, { now })) added++; };
  if (q.lastHead && q.lastHead !== head) for (const f of gitOut(root, ['diff', '--name-only', q.lastHead, head]).split('\n').filter(Boolean)) add(f, 3);
  for (const l of gitOut(root, ['status', '--porcelain', '-uall']).split('\n').filter(Boolean)) { const f = l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''); add(f, /^\?\?/.test(l) ? 2 : 3); }
  try { // P2: paths named in WAVES.md files under .lc/ (queued briefs, pre-warm before a lead starts)
    const tracked = new Set(S.trackedFiles(root)); let n = 0;
    for (const d of fs.readdirSync(path.join(root, '.lc'), { withFileTypes: true })) {
      if (!d.isDirectory()) continue; const w = path.join(root, '.lc', d.name, 'WAVES.md'); if (!fs.existsSync(w)) continue;
      for (const m of fs.readFileSync(w, 'utf8').matchAll(/(?<![\w./-])((?:[\w.@-]+\/)*[\w.@-]+\.(?:tsx?|mjs|md|json))(?![\w])/g)) { if (n >= 60) break; const p = m[1]; if (tracked.has(p) && !S.readIndex(root)[p]) { add(p, 2); n++; } }
    }
  } catch {}
  const q2 = readQueue(root); q2.lastHead = head; q2.polledAt = now; writeQueue(root, q2);
  if (home) registerRepo(home, root);
  return { added, head };
}

// ---------- gates (pure) ----------
// s: { up, entries, cap, pool (KV pool tokens), reserve, alerts: [{key}], spentSlotSec, now }
import { blocksFill } from './monitor.mjs';
export function gates(s, o) {
  const fillRun = s.entries.filter(e => e.state === 'running' && e.prio === 'fill').length;
  const normRun = s.entries.filter(e => e.state === 'running' && e.prio !== 'fill').length;
  const normQ = s.entries.filter(e => e.state === 'queued' && e.prio !== 'fill').length;
  if (!s.up) return { ok: false, why: 'server down' };
  if (normQ) return { ok: false, why: `${normQ} normal ticket(s) queued` };
  if (normRun + fillRun >= s.cap) return { ok: false, why: 'no idle slot' };
  if (fillRun >= o.maxFill) return { ok: false, why: `${fillRun} fill tasks running (max ${o.maxFill})` };
  if (s.pool) { const used = coord.kvUsed(s.entries.filter(e => e.prio !== 'fill'), s.reserve || 0) + s.entries.filter(e => e.state === 'running' && e.prio === 'fill').reduce((a, e) => a + Math.max(e.ctx || 0, 6000), 0), // fill calls are small (<= 8k ctx): not the 20k admission reserve of a coder task
     head = 100 * (1 - used / s.pool); if (head < o.kvHeadroomPct) return { ok: false, why: `KV headroom ${head.toFixed(0)}% < ${o.kvHeadroomPct}%` }; }
  // Only server-scoped alerts younger than the alert TTL block; stale ones never do. Blocking keys: kv*, spill*, vram-crowding, vram-rise, cuda-error (monitor.blocksFill); vram-info never blocks.
  const nowT = s.now ?? Date.now(), ttl = (s.alertTtlMin ?? 30) * 60000;
  const al = (s.alerts || []).find(a => blocksFill(a.key) && nowT - (a.ts || 0) <= ttl);
  if (al) return { ok: false, why: `open monitor alert ${al.key} (id ${al.id}, ${Math.round((nowT - al.ts) / 60000)} min old): lc monitor resolve ${al.id} --why "<reason>" (or lc sum fill --ignore-alert)` };
  if ((s.spentSlotSec || 0) >= o.dailySlotHours * 3600) return { ok: false, why: `daily budget ${o.dailySlotHours} slot-h spent` };
  return { ok: true, why: '' };
}
export function readStats(home) { const s = readJ(stFile(home), { days: {} }); s.days ||= {}; return s; }
export function addStat(home, add, now = Date.now()) { const s = readStats(home), d = (s.days[today(now)] ||= { slotSec: 0, calls: 0, ok: 0, model: 0, det: 0, failed: 0, tokens: 0 }); for (const [k, v] of Object.entries(add)) d[k] = (d[k] || 0) + v; S.writeJ(stFile(home), s); return d; }

// ---------- runner ----------
async function snapshot(ctx, o, root) {
  const { cfg, home } = ctx, co = ctx.coordOpts(cfg);
  const entries = coord.queueState(home, co.maxAgeMs).entries; let alerts = [];
  try { const mon = await import('./monitor.mjs'); alerts = mon.openAlerts(home); } catch {}
  let alertTtlMin = 30;
  try { alertTtlMin = (await import('./monitor-checks.mjs')).monitorOpts(cfg).alertTtlMin; } catch {}
  return { up: await ctx.isUp(cfg), alertTtlMin, now: Date.now(), entries, cap: co.cap, pool: +cfg.server?.ctx || 0, reserve: co.admit?.reserve || 0, alerts, spentSlotSec: readStats(home).days[today()]?.slotSec || 0 };
}
export function aliveRunner(home) { try { const p = +fs.readFileSync(stateFiles(home).pid, 'utf8'); if (p) { process.kill(p, 0); return p; } } catch {} return 0; }
// Run the fill loop in this process. opts: { once, maxCalls, ignoreAlert, idleExitMin }.
export async function runFill(ctx, root, { once = false, maxCalls = 1e9, ignoreAlert = false, idleExitMin = 20, log = () => {} } = {}) {
  const { cfg, home } = ctx, o = S.sumOpts(cfg), sf = stateFiles(home);
  fs.mkdirSync(path.dirname(sf.pid), { recursive: true });
  const other = aliveRunner(home); if (other && other !== process.pid) return { skipped: `fill runner already running (pid ${other})` };
  fs.writeFileSync(sf.pid, String(process.pid));
  const ac = new AbortController(); const inflight = new Set(); let calls = 0, blockedSince = 0, lastWhy = '';
  const mark = running => { try { S.writeJ(sf.act, { pid: process.pid, running, at: Date.now() }); } catch {} };
  const summary = { calls: 0, ok: 0, model: 0, det: 0, failed: 0, slotSec: 0, blocked: '' };
  try {
    for (;;) {
      const snap = await snapshot(ctx, o, root); if (ignoreAlert) snap.alerts = [];
      if (!snap.up) { ac.abort(); log('server down: stop'); summary.blocked = 'server down'; break; }
      const g = gates(snap, o);
      const claims = S.claimsOf(root, o.claimTtlMin);
      const item = g.ok && calls < maxCalls && inflight.size < o.maxFill ? pickNext(root, o, { claims, exclude: new Set([...inflight].map(i => i.path)) }) : null;
      if (item) {
        blockedSince = 0; calls++;
        const p = (async () => {
          let id = null; const t0 = Date.now();
          try {
            id = await coord.acquireSlot(home, ctx.coordOpts(cfg), { agent: 'sumfill', task: item.path, prio: 'fill', kind: 'sum', ctx: 4000 });
            const info = S.readFileInfo(root, item.path, o);
            if (!info.ok || info.det) { done(root, item.path); return; }
            const rec = await S.genL0(cfg, root, item.path, info.text, { timeoutS: o.callTimeoutS, signal: ac.signal });
            S.putRec(root, item.path, rec); done(root, item.path);
            const slotSec = (Date.now() - t0) / 1000; summary.ok++; summary[rec.src === 'model' ? 'model' : 'det']++; summary.slotSec += slotSec;
            addStat(home, { slotSec, calls: rec.calls, ok: 1, [rec.src === 'model' ? 'model' : 'det']: 1, tokens: rec.tokens });
            log(`${item.path}: ${rec.src} ${slotSec.toFixed(1)}s`);
          } catch (e) { fail(root, item.path); summary.failed++; addStat(home, { slotSec: (Date.now() - t0) / 1000, failed: 1 }); log(`${item.path}: ${e.message}`); }
          finally { if (id) await coord.releaseSlot(home, id).catch(() => {}); }
        })();
        const h = { path: item.path, p }; inflight.add(h); p.finally(() => { inflight.delete(h); mark(inflight.size); }); mark(inflight.size);
        summary.calls++; await sleep(300); continue;
      }
      if (!g.ok) { lastWhy = g.why; }
      if (!inflight.size) {
        if (once) { summary.blocked = g.ok ? 'queue empty (or nothing eligible now)' : g.why; break; }
        if (g.ok && !item && !readQueue(root).items.length) { summary.blocked = 'queue empty'; break; }
        if (!blockedSince) blockedSince = Date.now();
        if (Date.now() - blockedSince > idleExitMin * 60000) { summary.blocked = lastWhy || 'nothing eligible'; break; }
      }
      if (inflight.size) await Promise.race([...[...inflight].map(i => i.p), sleep(1000)]); // saturated: wake when a call finishes
      else await sleep(once ? 500 : 15000);
      if (once && calls >= maxCalls && !inflight.size) break;
    }
    await Promise.allSettled([...inflight].map(i => i.p));
  } finally { try { fs.rmSync(sf.pid, { force: true }); fs.rmSync(sf.act, { force: true }); } catch {} }
  return summary;
}
// Detached runner (like the sectioner): only when enabled, the server is up, the queue has work and none is running.
export function kick(cfg, root, home, { isUpNow = true } = {}) {
  const o = S.sumOpts(cfg); if (!o.enabled || !isUpNow) return false;
  if (aliveRunner(home) || !readQueue(root).items.length) return false;
  const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'lc.mjs'), 'sum', 'fill', '--root', root], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, LC_AGENT: 'sumfill' } });
  child.unref(); return true;
}
// Watcher hook (one line in the watch loop): poll registered repos every `pollMin`, kick the runner. Never throws.
let _lastPoll = 0;
export function watchTick(cfg, home, { serverUp, now = Date.now(), pollMs = 5 * 60000 } = {}) {
  try {
    const o = S.sumOpts(cfg); if (!o.enabled) return;
    const repos = readJ(stateFiles(home).repos, []);
    if (now - _lastPoll >= pollMs) { _lastPoll = now; for (const r of repos) if (fs.existsSync(r)) pollRepo(r, o, { home, now }); }
    if (serverUp) for (const r of repos) if (kick(cfg, r, home)) break;
  } catch {}
}
// True while a fill call is (or was within graceMs) in flight: the watcher then ignores server-side activity signals it caused.
export function fillActive(home, graceMs = 90000, now = Date.now()) { const a = readJ(stateFiles(home).act, null); return !!a && (a.running > 0 || now - a.at < graceMs); }
export const normalEntries = entries => entries.filter(e => e.prio !== 'fill');

// ---------- CLI: lc sum status | fill [--once] [--max N] [--ignore-alert] | enqueue <path> [--prio N] | poll [--backfill] ----------
export async function cli(ctx0, sub) {
  let ctx = ctx0;
  const { cfg, root, flag, args, home } = ctx, o = S.sumOpts(cfg);
  if (sub === 'status') {
    const q = readQueue(root), st = readStats(home), d = st.days[today()] || { slotSec: 0 }, ix = S.readIndex(root);
    const byP = {}; for (const i of q.items) byP[i.prio] = (byP[i.prio] || 0) + 1;
    console.log(`summaries.enabled=${!!o.enabled}; records ${Object.keys(ix).length}; queue ${q.items.length} (${Object.entries(byP).map(([p, n]) => 'P' + p + ':' + n).join(' ') || 'empty'}); today ${(d.slotSec / 3600).toFixed(2)}/${o.dailySlotHours} slot-h, ${d.calls || 0} calls; cache ${(S.sizeBytes(root) / 1024).toFixed(0)} KB; runner ${aliveRunner(home) || 'none'}`);
    return 0;
  }
  if (sub === 'enqueue') { for (const p of args.slice(1)) enqueue(root, path.relative(root, path.resolve(p)), +flag('prio') || 1, { home }); console.log('queued ' + (args.length - 1)); return 0; }
  if (sub === 'poll') { const r = pollRepo(root, o, { home }); const bf = flag('backfill') ? backfill(root, o) : 0; console.log(`polled: +${r.added} queued${flag('backfill') ? `, backfill +${bf}` : ''}`); return 0; }
  if (!o.enabled && !flag('force')) { console.log('summaries.enabled=false: no model fill (the owner turns it on with: lc config set summaries.enabled true; or pass --force for a bench run)'); return 1; }
  const log = flag('quiet') ? () => {} : m => console.log(m);
  if (flag('debounce') !== undefined || flag('fill')) ctx = { ...ctx, cfg: { ...cfg, summaries: { ...cfg.summaries, ...(flag('debounce') !== undefined ? { debounceMin: +flag('debounce') || 0 } : {}), ...(flag('fill') ? { maxFill: +flag('fill') } : {}) } } }; // bench: a fresh checkout has new mtimes
  const r = await runFill(ctx, root, { once: !!flag('once'), maxCalls: +flag('max') || 1e9, ignoreAlert: !!flag('ignore-alert'), log });
  console.log(JSON.stringify(r)); return 0;
}
