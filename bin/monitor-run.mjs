// bin/monitor-run.mjs: tick and check execution (see docs/monitor-spec.md, "File split v2").
import path from 'node:path';
import fs from 'node:fs';
import { runChecks, rollRates, worst, monitorOpts } from './monitor-checks.mjs';
import { readState, writeState, accrueBusy, due, raise, openAlerts, resolve as monitorResolve, isServerScoped, readRepos, writeAlertsMd, ack as monitorAck } from './monitor.mjs';
import { modelPass } from './monitor-model.mjs';
import { unattended } from './monitor-hold.mjs';

/**
 * Resolve probes lazily when ctx.probes is absent
 * @param {object} ctx
 * @returns {Promise<object>} probes with fast/full
 */
async function getProbes(ctx) {
  if (ctx.probes) {
    return ctx.probes;
  }
  const { defaultProbes } = await import('./monitor-probes-run.mjs');
  return defaultProbes({ home: ctx.home, cfg: ctx.cfg, repos: ctx.repos });
}

/**
 * Track crowdSince state from a fast check result
 * @param {import('./monitor.mjs').State} state
 * @param {import('./monitor-probes-run.mjs').FastSnap} fast
 * @param {import('./monitor-checks.mjs').MonitorOpts} o
 * @param {number} nowMs
 * @returns {import('./monitor.mjs').State}
 */
function trackCrowdSince(state, fast, o, nowMs) {
  if (fast.vramUsedMB && fast.vramTotalMB && fast.decodeTps != null && fast.calibTps > 0) {
    const vramPct = (fast.vramUsedMB / fast.vramTotalMB) * 100;
    const crowdingThresh = o.crowdVramPct / 100;
    const decodeTps = fast.decodeTps;
    const calibTps = fast.calibTps;
    const crowdFactor = o.crowdTpsFrac;

    if (vramPct >= crowdingThresh && decodeTps != null && calibTps > 0 && decodeTps < crowdFactor * calibTps) {
      state.crowdSince ||= nowMs;
    } else {
      state.crowdSince = 0;
    }
  } else {
    state.crowdSince = 0;
  }
  return state;
}

const FRESH_MAX_MS = 2 * 60000;

// Record the post-start used% baseline once, vramBaselineMin after the server start (fresh readings only); exposes it as fast.vramBasePct.
function trackVramBase(state, fast, o, nowMs) {
  const pct = fast?.vramPct ?? (fast?.vramUsedMB != null && fast?.vramTotalMB > 0 ? (fast.vramUsedMB / fast.vramTotalMB) * 100 : null);
  if (!state.vramBase && pct != null && fast?.vramAt != null && nowMs - FRESH_MAX_MS < fast.vramAt && nowMs - (state.serverStartAt || 0) >= o.vramBaselineMin * 60000) {
    state.vramBase = { pct, at: nowMs };
  }
  if (state.vramBase) fast.vramBasePct = state.vramBase.pct;
  return state;
}

// A VRAM finding needs a fresh sample (< 2 min old); probes that report no vramAt (old fakes) are not gated.
function vramStale(snap, nowMs) {
  return snap?.vramAt !== undefined && (snap.vramAt == null || nowMs - snap.vramAt > FRESH_MAX_MS);
}
const keepFresh = (findings, snap, nowMs) => findings.filter((f) => !(/^vram/.test(f.key) && vramStale(snap, nowMs)));

/**
 * Auto-resolve open server-scoped alerts: a fresh reading (sample after the alert ts) below threshold minus hysteresis
 * resolves it; no fresh reading for alertTtlMin resolves it as expired. Returns resolved ids.
 */
export function autoResolve(home, fast, o, nowMs) {
  const done = [];
  const pct = fast?.vramPct ?? (fast?.vramUsedMB != null && fast?.vramTotalMB > 0 ? (fast.vramUsedMB / fast.vramTotalMB) * 100 : null);
  for (const a of openAlerts(home)) {
    if (!isServerScoped(a.key)) continue;
    const thr = a.key === 'vram-info' ? o.vramPct : a.key === 'vram-crowding' ? o.crowdVramPct : a.key === 'vram-rise' && fast?.vramBasePct != null ? fast.vramBasePct + o.vramRiseMarginPct : null;
    const fresh = fast?.vramAt != null && fast.vramAt > a.ts && pct != null;
    let why = null;
    if (fresh && thr != null && pct < thr - o.resolveHysteresisPct) why = `auto: fresh ${pct.toFixed(1)}% < ${thr}%`;
    else if (!fresh && nowMs - a.ts >= o.alertTtlMin * 60000) why = 'expired: no fresh reading';
    if (why) { monitorResolve(home, a.id, why, nowMs); done.push(a.id); }
  }
  return done;
}

/**
 * Tick: run the fast check, handle unattended, and potentially run a full check
 */
export async function tick(ctx) {
  const { home, cfg, now, busy, dtMs, probes, runner, notify, setHold, readHold, clearHold, repos, improveAdd } = ctx;
  const o = monitorOpts(cfg);

  // 1. Accrue busy time
  let state = accrueBusy(readState(home), busy, dtMs);

  // 2. Resolve probes lazily if absent
  const probesRes = await getProbes(ctx);

  // 3. Fast check every tick
  let fast;
  try {
    fast = await probesRes.fast();
  } catch (err) {
    // If probes fail, just skip this tick
    return { sev: 'ok', findings: [], modelText: null };
  }

  // 4. Track crowdSince
  const nowMs = typeof ctx.now === 'function' ? ctx.now() : ctx.now;
  state = trackCrowdSince(state, fast, o, nowMs);
  state = trackVramBase(state, fast, o, nowMs);

  // 5. Run checks on fast, keep only vram-crowding or throttle
  const findingsFast = await runChecks(fast, o, state.base);
  const filteredFindings = keepFresh(findingsFast.filter(f => f.key === 'vram-crowding' || f.key === 'vram-rise' || f.key === 'throttle'), fast, nowMs);
  autoResolve(home, fast, o, nowMs);

  // 6. Raise act findings from fast check
  for (const f of filteredFindings) {
    if (f.sev === 'act') {
      raise(home, f, { now: nowMs, o });
    }
  }

  // Build ctx for unattended with ack
  const ctxWithAck = { ...ctx, ack: (id) => monitorAck(home, id, nowMs) };

  // 7. Call unattended with the active finding keys of the latest fast check
  await unattended(ctxWithAck, filteredFindings.map(f => f.key));
  // unattended may set/clear the hold on disk; keep it so the write below does not clobber it
  state.hold = readState(home).hold;

  // 8. Persist state before a possible full check, which re-reads and rewrites it
  writeState(home, state);

  // 9. If due, run full check (it resets busyMs and persists that reset itself)
  if (due(state, o)) {
    await check(ctxWithAck, { reason: 'interval' });
  }

  return { sev: 'ok', findings: filteredFindings, modelText: null };
}

/**
 * Full check: run checks on combined fast+full snap, raise all findings, model pass, write alerts
 */
export async function check(ctx, opts = {}) {
  const { home, cfg, now, busy, dtMs, probes, runner, notify, setHold, readHold, clearHold, repos, improveAdd } = ctx;
  const o = monitorOpts(cfg);

  const nowMs = typeof ctx.now === 'function' ? ctx.now() : ctx.now;

  // Resolve probes lazily if absent
  const probesRes = await getProbes(ctx);

  // 1. Snap = {...fast, ...full}
  let fast;
  try {
    fast = await probesRes.fast();
  } catch {
    fast = { gpuUtilPct: null, vramUsedMB: null, vramTotalMB: null, vramProcs: [], throttle: [], decodeTps: null, tasksRunning: null, calibUtilPct: null, calibTps: null, maxActiveTasks: null, ctxNow: null, p95TaskCtx: null };
  }

  let full;
  try {
    full = await probesRes.full();
  } catch {
    full = { ramPct: null, diskFreeGB: null, serverUp: null, serverRestarts: null, kvAdmissionFailures: null, ctxExceeded: null, taskStats: null, queueWaitMaxMin: null, stuckMin: null, claimsExpired: null, claimsOrphaned: null, testFailures: null, outsideAllow: null, chat: null, driftMsg: null, tasksQueued: null };
  }

  const snap = { ...fast, ...full };
  { const st = readState(home); trackVramBase(st, fast, o, nowMs); snap.vramBasePct = fast.vramBasePct; writeState(home, { ...readState(home), vramBase: st.vramBase }); }

  // 2. Server PID bookkeeping
  let serverPid = null;
  if (snap.serverUp !== null && snap.serverRestarts !== null) {
    try {
      const pidPath = path.join(home, 'logs', 'server.pid');
      const pidContent = fs.readFileSync(pidPath, 'utf8');
      serverPid = parseInt(pidContent.trim(), 10) || null;
    } catch {
      serverPid = null;
    }
  }

  // Bookkeep restarts
  let state = readState(home);
  if (serverPid !== null && serverPid !== state.lastServerPid) {
    const nowIso = new Date(nowMs).toISOString();
    // Push now into state.restarts
    const restartEntry = { ts: nowIso, pid: serverPid };
    state.restarts.push(restartEntry);
    // Drop entries older than 60 min
    const cutoff = nowMs - 60 * 60 * 1000;
    state.restarts = state.restarts.filter(r => new Date(r.ts).getTime() > cutoff);
    // Snap serverRestarts
    snap.serverRestarts = state.restarts.length;
  }
  state.lastServerPid = serverPid;
  state.busyMs = 0;
  state.lastCheckAt = nowMs;
  writeState(home, state);

  // 3. Findings = runChecks(snap, o, state.base)
  const findings = keepFresh(runChecks(snap, o, state.base), snap, nowMs);
  autoResolve(home, fast, o, nowMs);

  // 4. Raise each
  for (const f of findings) {
    raise(home, f, { now: Date.now(), o });
  }

  // 5. Roll rates if snap.taskStats
  if (snap.taskStats) {
    state.base = rollRates(state.base, snap.taskStats, 0.3);
    writeState(home, state);
  }

  // 6. Write alerts markdown for every root in ctx.repos or readRepos(home)
  const roots = ctx.repos || (await readRepos(home)) || [];
  const alerts = openAlerts(home);
  for (const root of roots) {
    writeAlertsMd(root, alerts);
  }

  // 7. Notify owner for act findings
  if (o.notifyOwner) {
    for (const f of findings) {
      if (f.sev === 'act') {
        notify(f.title, f.evidence?.join('\n') || '');
      }
    }
  }

  // 8. Model pass - always call with evidence.findings = this check's findings
  let modelResult = null;
  modelResult = await modelPass(ctx, { findings, text: '' }, { force: opts.force, model: opts.model });
  // Call improveAdd when given and sev != ok
  if (improveAdd && modelResult?.sev && modelResult.sev !== 'ok') {
    improveAdd({ from: 'monitor', text: modelResult.modelText || '' });
  }

  // 9. Reset busyMs=0, lastCheckAt=now
  state.busyMs = 0;
  state.lastCheckAt = nowMs;
  writeState(home, state);

  // 10. Append one line to checks.jsonl
  const checksPath = path.join(home, 'state', 'monitor', 'checks.jsonl');
  const checksDir = path.dirname(checksPath);
  fs.mkdirSync(checksDir, { recursive: true });
  const checkEntry = { ts: new Date(nowMs).toISOString(), sev: worst(findings), keys: findings.map(f => f.key) };
  fs.appendFileSync(checksPath, JSON.stringify(checkEntry) + '\n');

  return { sev: worst(findings), findings, modelText: modelResult?.modelText };
}
