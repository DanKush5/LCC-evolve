// lc stats: machine logs of finished tasks (state/task-log.jsonl) and 30 s server samples (state/server-log.jsonl, written by
// the idle-watcher process), plus the report over them. Pure builders/aggregators are unit-tested; I/O helpers are tiny.
import fs from 'node:fs';
import path from 'node:path';
import { ticketWaitReasons, reasonClass } from './coord.mjs';

export const SAMPLE_SEC = 30;
export const logFiles = home => ({ tasks: path.join(home, 'state', 'task-log.jsonl'), server: path.join(home, 'state', 'server-log.jsonl') });
const MAX_BYTES = 4 * 1024 * 1024;

export function appendJsonl(file, rec) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(rec) + '\n');
    if (fs.statSync(file).size > MAX_BYTES) { // keep the newest half
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n');
    }
    return true;
  } catch { return false; }
}
export function readJsonl(file) {
  let txt = ''; try { txt = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of txt.split('\n')) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}

// ---------- task log ----------
export const taskKind = role => (role === 'browsertest' ? 'browser' : /^(tester|vmtest|checker)$/.test(role || '') ? 'tester' : role === 'ask' ? 'ask' : 'coder');
export const outcomeOf = r => (r.status === 'OK' ? 'PASS' : String(r.status || 'ERROR'));
// One log record from a task result plus what the queue ticket knew (queue wait, kind). Pure.
export function taskRecord(r, info = {}, now = Date.now()) {
  const h = r.v3?.haiku || {};
  const out = outcomeOf(r);
  return {
    t: new Date(now).toISOString(),
    agent: info.agent || r.agent || 'main',
    wave: path.basename(path.dirname(String(r.task || ''))) || '',
    task: path.basename(String(r.task || '')).replace(/\.md$/, ''),
    role: r.role || '',
    kind: info.kind || taskKind(r.role),
    queueSec: Math.round(info.queueSec ?? 0),
    runSec: Math.round(r.seconds || 0),
    run: r.run || '',
    promptTok: r.promptTokens || r.v4?.writerPromptTokens?.reduce?.((a, b) => a + (b || 0), 0) || 0,
    genTok: r.tokens || 0,
    tps: Math.round((r.tps || 0) * 10) / 10,
    outcome: out,
    lines: out === 'PASS' ? (r.add || 0) + (r.del || 0) : 0,
    haikuUsd: Math.round((h.cost || 0) * 10000) / 10000,
  };
}

// ---------- server samples ----------
export function parseMetrics(text) {
  const m = {};
  for (const l of String(text || '').split('\n')) {
    const x = /^(llamacpp:[a-z_]+)\s+([0-9.eE+-]+)/.exec(l.trim());
    if (x) m[x[1]] = +x[2];
  }
  return m;
}
// Pure: one sample from queue entries + optional llama metrics (prev = previous sample for the token-counter delta).
export function makeSample({ entries, cap, admit, drain, pst, metrics, busy, prev, now = Date.now() }) {
  const running = entries.filter(e => e.state === 'running').length;
  const queued = entries.filter(e => e.state === 'queued');
  const reasons = {};
  for (const t of ticketWaitReasons(entries, { cap, share: cap, admit, drain, pst })) { const c = reasonClass(t.reason); reasons[c] = (reasons[c] || 0) + 1; }
  const tokTotal = metrics && Number.isFinite(metrics['llamacpp:tokens_predicted_total']) ? metrics['llamacpp:tokens_predicted_total'] : null;
  let tps = metrics && Number.isFinite(metrics['llamacpp:predicted_tokens_seconds']) ? metrics['llamacpp:predicted_tokens_seconds'] : null;
  if (tokTotal != null && prev && prev.tokTotal != null && now > prev.t && tokTotal >= prev.tokTotal) tps = (tokTotal - prev.tokTotal) / ((now - prev.t) / 1000);
  const slots = Number.isFinite(busy) ? busy : metrics && Number.isFinite(metrics['llamacpp:requests_processing']) ? metrics['llamacpp:requests_processing'] : null;
  return { t: now, running, queued: queued.length, cap, kv: admit ? entries.filter(e => e.state === 'running').reduce((a, e) => a + Math.max(e.ctx || 0, admit.reserve || 0), 0) : null, kvBudget: admit?.budget ?? null,
    tps: tps == null ? null : Math.round(tps * 10) / 10, tokTotal, slots, reasons, drain: !!drain };
}
export async function fetchMetrics(cfg, fetchFn = fetch) {
  try {
    const r = await fetchFn(cfg.baseUrl + '/metrics', { headers: { authorization: 'Bearer ' + cfg.apiKey }, signal: AbortSignal.timeout(2500) });
    return r.ok ? parseMetrics(await r.text()) : null;
  } catch { return null; }
}

// ---------- aggregation ----------
export function parseSince(s, now = Date.now()) {
  if (!s || s === true) return 0;
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|s)?$/i.exec(String(s).trim());
  if (m) { const u = (m[2] || 'h').toLowerCase(); return now - +m[1] * ({ s: 1e3, m: 6e4, min: 6e4, h: 36e5, d: 864e5 }[u]); }
  const t = Date.parse(s); return Number.isFinite(t) ? t : 0;
}
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
// by = 'agent' | 'role' | 'kind'; returns { util, idle, gaps, groups, totals }
// One logical row per run (D96): rows with a `run` id keep the LAST row per (agent, wave, task, run); legacy rows (no run) collapse when the same
// (agent, wave, task, genTok) repeats within 3 s (a result is saved more than once per run).
// Sub-results of the v5 chain (`<task>.w` writer, `<task>.fixN`, logged under wave ".v5") are not logical tasks: dropped when the task's own row
// (same agent, same name) is logged within 6 h after them.
const SUB = /\.(w|fix\d+|r\d+)$/;
export function dedupeTasks(rows) {
  const own = new Map();
  for (const r of rows) if (!SUB.test(String(r.task || ''))) { const k = r.agent + '|' + r.task; (own.get(k) || own.set(k, []).get(k)).push(Date.parse(r.t)); }
  rows = rows.filter(r => !SUB.test(String(r.task || '')) || !(own.get(r.agent + '|' + String(r.task).replace(SUB, '')) || []).some(t => t >= Date.parse(r.t) - 1000 && t - Date.parse(r.t) < 6 * 36e5));
  const out = [], idx = new Map(), legacy = new Map();
  for (const r of rows) {
    if (r.run) { const k = [r.agent, r.wave, r.task, r.run].join('|'); if (idx.has(k)) out[idx.get(k)] = r; else { idx.set(k, out.length); out.push(r); } continue; }
    const k = [r.agent, r.wave, r.task, r.genTok].join('|'), t = Date.parse(r.t), prev = legacy.get(k);
    if (prev && Math.abs(t - prev.t) <= 3000) { out[prev.i] = r; prev.t = t; } else { legacy.set(k, { i: out.length, t }); out.push(r); }
  }
  return out;
}
export function buildStats(tasks, samples, { since = 0, by = 'kind', cap = 0, minGapSec = 120 } = {}) {
  const T = dedupeTasks(tasks).filter(r => Date.parse(r.t) >= since);
  const S = samples.filter(s => s.t >= since).sort((a, b) => a.t - b.t);
  cap = cap || Math.max(0, ...S.map(s => s.cap || 0)) || 1;
  // utilisation and idle causes: each sample covers the time to the next one (capped at 3 sample periods)
  let covered = 0, busySlotSec = 0, tpsW = 0, tpsSec = 0, peak = 0;
  const idle = {}; const gaps = []; let cur = null;
  for (let i = 0; i < S.length; i++) {
    const s = S[i];
    const dt = Math.min(((S[i + 1]?.t ?? s.t + SAMPLE_SEC * 1000) - s.t) / 1000, SAMPLE_SEC * 3);
    covered += dt; busySlotSec += Math.min(s.running, s.cap || cap) * dt;
    if (s.tps != null) { tpsW += s.tps * dt; tpsSec += dt; peak = Math.max(peak, s.tps); }
    const free = (s.cap || cap) - s.running;
    if (free > 0) {
      let cause = 'no tickets';
      if (s.queued > 0) cause = Object.entries(s.reasons || {}).sort((a, b) => b[1] - a[1])[0]?.[0] || 'its turn';
      idle[cause] = (idle[cause] || 0) + dt * free / (s.cap || cap);
      if (cur && cur.cause === cause) cur.sec += dt; else { if (cur) gaps.push(cur); cur = { start: s.t, cause, sec: dt }; }
    } else if (cur) { gaps.push(cur); cur = null; }
  }
  if (cur) gaps.push(cur);
  const taskTok = T.reduce((a, r) => a + (r.genTok || 0), 0);
  const util = { taskGenTps: covered ? Math.round(taskTok / covered * 10) / 10 : 0, sampleCount: S.length, coveredSec: Math.round(covered), busySlotShare: covered ? Math.round((busySlotSec / (covered * cap)) * 100) : 0, avgTps: tpsSec ? Math.round(tpsW / tpsSec * 10) / 10 : 0, peakTps: peak, cap };
  // per group rates
  const key = r => (by === 'agent' ? r.agent : by === 'role' ? r.role || '-' : r.kind) || '-';
  const groups = {};
  for (const r of T) {
    const g = (groups[key(r)] ||= { n: 0, outcomes: {}, queue: [], run: [], tps: [], lines: 0, usd: 0, genTok: 0, promptTok: 0 });
    g.n++; g.outcomes[r.outcome] = (g.outcomes[r.outcome] || 0) + 1; g.queue.push(r.queueSec || 0); g.run.push(r.runSec || 0);
    if (r.tps) g.tps.push(r.tps);
    g.lines += r.lines || 0; g.usd += r.haikuUsd || 0; g.genTok += r.genTok || 0; g.promptTok += r.promptTok || 0;
  }
  const out = Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, { n: g.n, outcomes: g.outcomes, passPct: pct(g.outcomes.PASS || 0, g.n), failPct: pct(g.n - (g.outcomes.PASS || 0) - (g.outcomes.NOOP || 0), g.n),
    avgQueueSec: Math.round(mean(g.queue)), avgRunSec: Math.round(mean(g.run)), avgTps: Math.round(mean(g.tps) * 10) / 10, lines: g.lines, usd: Math.round(g.usd * 1000) / 1000, genTok: g.genTok, promptTok: g.promptTok }]));
  const lines = T.reduce((a, r) => a + (r.lines || 0), 0), usd = T.reduce((a, r) => a + (r.haikuUsd || 0), 0);
  return { util, idle: Object.fromEntries(Object.entries(idle).map(([k, v]) => [k, Math.round(v)])), gaps: gaps.filter(g => g.sec >= minGapSec).map(g => ({ ...g, sec: Math.round(g.sec) })), groups: out, by,
    totals: { tasks: T.length, lines, claudeUsd: Math.round(usd * 1000) / 1000, usdPerLine: lines ? Math.round(usd / lines * 10000) / 10000 : null } };
}
export function formatStats(st, since) {
  const u = st.util, L = [];
  L.push(`lc stats${since ? ' since ' + new Date(since).toLocaleString() : ' (all logged)'}: ${st.totals.tasks} task(s), ${u.sampleCount} server sample(s)`);
  if (u.sampleCount) {
    L.push(`utilisation: busy-slot share ${u.busySlotShare}% of ${u.cap} slot(s) over ${Math.round(u.coveredSec / 60)} min; generation ${u.avgTps ? u.avgTps + ' tok/s avg, ' + u.peakTps + ' peak' : 'n/a from server (no /metrics); task log total ' + u.taskGenTps + ' tok/s'}`);
    const idle = Object.entries(st.idle).sort((a, b) => b[1] - a[1]);
    L.push('idle slot time by cause: ' + (idle.length ? idle.map(([k, v]) => `${k} ${Math.round(v / 60)} min`).join(', ') : 'none'));
    for (const g of st.gaps.slice(0, 5)) L.push(`  idle gap ${new Date(g.start).toLocaleTimeString()} ${Math.round(g.sec / 60)} min: ${g.cause}`);
  } else L.push('no server samples in range (the idle watcher writes one every 30 s: lc watch start)');
  const ks = Object.entries(st.groups);
  if (ks.length) {
    L.push(`per ${st.by}: n, pass%, fail%, avg queue s, avg run s, gen tok/s, lines landed, Haiku $`);
    for (const [k, g] of ks) L.push(`  ${k.padEnd(12)} ${String(g.n).padStart(4)}  pass ${String(g.passPct).padStart(3)}%  fail ${String(g.failPct).padStart(3)}%  q ${String(g.avgQueueSec).padStart(4)}s  run ${String(g.avgRunSec).padStart(4)}s  ${String(g.avgTps).padStart(5)} tok/s  ${String(g.lines).padStart(5)} lines  $${g.usd.toFixed(3)}  [${Object.entries(g.outcomes).map(([o, n]) => o + ' ' + n).join(', ')}]`);
  } else L.push('no finished tasks logged in range');
  L.push(`Claude cost per landed local line: ${st.totals.usdPerLine == null ? 'n/a (no lines landed)' : '$' + st.totals.usdPerLine.toFixed(4)} (Haiku checker $${st.totals.claudeUsd.toFixed(3)} over ${st.totals.lines} line(s))`);
  return L.join('\n');
}
// CLI entry: lc stats [--since 2h] [--by agent|role|kind] [--json]
export function statsCli({ home, flag, cap }) {
  const f = logFiles(home), since = parseSince(flag('since'));
  const by = ['agent', 'role', 'kind'].includes(flag('by')) ? flag('by') : 'kind';
  if (flag('by') && by !== flag('by')) { console.log(`lc stats: --by must be agent, role or kind (got "${flag('by')}"). Fix: lc stats --by agent`); return 2; }
  const st = buildStats(readJsonl(f.tasks), readJsonl(f.server), { since, by, cap });
  console.log(flag('json') ? JSON.stringify(st, null, 2) : formatStats(st, since));
  return 0;
}
