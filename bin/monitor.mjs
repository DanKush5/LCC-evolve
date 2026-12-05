// bin/monitor.mjs: monitor state + alerts API (see docs/monitor-spec.md, "File split v2").
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, unlinkSync, renameSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { randomBytes } from 'crypto';
import { monitorOpts } from './monitor-checks.mjs';

// Local rank: monitor-checks' severityRank uses other keys (decodeSlow, ...) and returns 0 for watch/act.
const RANK = { ok: 0, watch: 1, act: 2 };
const rankOf = (sev) => RANK[sev] ?? 0;

const DEFAULT_STATE = {
  busyMs: 0,
  lastCheckAt: 0,
  lastModelAt: 0,
  model: { day: '', n: 0 },
  base: {},
  hold: null,
  crowdSince: 0,
  restarts: [],
  lastServerPid: null,
  serverStartAt: 0,
  vramBase: null,
  logOffset: null,
};

const STATE_PATH = (home) => join(home, 'state', 'monitor', 'state.json');
const ALERTS_PATH = (home) => join(home, 'state', 'monitor', 'alerts.jsonl');
const REPOS_PATH = (home) => join(home, 'state', 'monitor', 'repos.json');
const ALERTS_MD = (root) => join(root, '.lc', 'ALERTS.md');

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
}

function readState(home) {
  try {
    const state = JSON.parse(readFileSync(STATE_PATH(home), 'utf8'));
    if (state && typeof state === 'object' && !Array.isArray(state)) {
      return { ...structuredClone(DEFAULT_STATE), ...state };
    }
  } catch {
    // corrupt or missing -> defaults
  }
  return structuredClone(DEFAULT_STATE);
}

function writeState(home, state) {
  writeJsonAtomic(STATE_PATH(home), state);
}

function accrueBusy(state, busy, dtMs) {
  if (busy) state.busyMs = (state.busyMs || 0) + dtMs;
  return state;
}

function due(state, o) {
  return (state.busyMs || 0) >= (o?.everyBusyMin ?? 30) * 60000;
}

// Append-only: one JSON event per line. Alert events carry id/key; acks are { ack: id, ts }.
function appendEvent(home, event) {
  mkdirSync(dirname(ALERTS_PATH(home)), { recursive: true });
  appendFileSync(ALERTS_PATH(home), JSON.stringify(event) + '\n');
}

function readEvents(home) {
  let text;
  try {
    text = readFileSync(ALERTS_PATH(home), 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // skip bad records
    }
  }
  return events;
}

function openAlerts(home) {
  const events = readEvents(home);
  const closed = new Set(events.filter((e) => typeof e.ack === 'string' || typeof e.resolve === 'string').map((e) => e.ack ?? e.resolve));
  return events.filter((e) => e.id && e.key && !closed.has(e.id));
}

// Server-scoped keys describe the running llama-server (VRAM, KV, spill): a restart or a missing fresh reading closes them.
const SERVER_SCOPED = /^(vram|kv|spill|cuda)/i;
// Keys the summary fill gate blocks on (vram-info and everything else never do).
const GATE_KEYS = /^(kv|spill|vram-crowding|vram-rise|cuda-error)/i;
const blocksFill = (key) => GATE_KEYS.test(String(key || ''));
const isServerScoped = (key) => SERVER_SCOPED.test(String(key || ''));

// Resolve events: { resolve: id, ts, why }. Returns the number resolved. 'all' = every open alert.
function resolve(home, idOrAll, why = '', now = Date.now()) {
  const ids = idOrAll === 'all' ? openAlerts(home).map((a) => a.id) : [idOrAll];
  for (const id of ids) appendEvent(home, { resolve: id, ts: now, why });
  return ids.length;
}

// Last n alerts (open or closed) with status: { ...alert, status: 'open'|'acked'|'resolved', why }.
function recentAlerts(home, n = 20) {
  const events = readEvents(home);
  const acked = new Set(events.filter((e) => typeof e.ack === 'string').map((e) => e.ack));
  const res = new Map(events.filter((e) => typeof e.resolve === 'string').map((e) => [e.resolve, e.why || '']));
  return events.filter((e) => e.id && e.key).slice(-n)
    .map((a) => ({ ...a, status: res.has(a.id) ? 'resolved' : acked.has(a.id) ? 'acked' : 'open', why: res.get(a.id) }));
}

// lc start / lc stop: the server changed, so every open server-scoped alert is stale. Records the start time (the sampler
// only trusts samples after it) and drops pre-restart samples of in-process samplers.
async function markServerRestart(home, now = Date.now()) {
  let n = 0;
  for (const a of openAlerts(home)) if (isServerScoped(a.key)) { resolve(home, a.id, 'server restart', now); n++; }
  const state = readState(home);
  state.serverStartAt = now;
  state.vramBase = null; // re-recorded vramBaselineMin after the new start
  try { state.logOffset = statSync(join(home, 'logs', 'server.log')).size; } catch { state.logOffset = 0; }
  writeState(home, state);
  try { (await import('./metrics-sampler.mjs')).resetSharedSamplers(); } catch { /* sampler optional */ }
  return n;
}

function ack(home, idOrAll, now = Date.now()) {
  const ids = idOrAll === 'all' ? openAlerts(home).map((a) => a.id) : [idOrAll];
  for (const id of ids) appendEvent(home, { ack: id, ts: now });
  return ids.length;
}

function raise(home, finding, { now = Date.now(), o = {} } = {}) {
  const open = openAlerts(home).find((a) => a.key === finding.key);
  if (open) {
    const risen = rankOf(finding.sev) > rankOf(open.sev);
    const realertDue = now - open.ts >= (o.realertMin ?? 60) * 60000;
    if (!risen && !realertDue) return null;
    appendEvent(home, { ack: open.id, ts: now }); // superseded by the new alert
  }
  const alert = {
    id: randomBytes(3).toString('hex'),
    ts: now,
    sev: finding.sev,
    key: finding.key,
    title: finding.title,
    evidence: finding.evidence ?? [],
    options: finding.options ?? [],
  };
  if (finding.model) alert.model = finding.model;
  appendEvent(home, alert);
  return alert;
}

function bannerLine(home) {
  const alerts = openAlerts(home);
  if (alerts.length === 0) return '';
  const worst = alerts.reduce((w, a) => (rankOf(a.sev) > rankOf(w.sev) ? a : w));
  return `MONITOR: ${alerts.length} open alert(s), worst ${worst.sev}: ${alerts[0].title} (lc monitor log; lc monitor ack ${alerts[0].id}; stale? lc monitor resolve ${alerts[0].id} --why "<reason>")`;
}

function formatAlert(a) {
  const lines = [`[${String(a.sev).toLowerCase()}] ${a.title} (id ${a.id})`];
  if (Array.isArray(a.evidence) && a.evidence.length > 0) {
    lines.push('', ...a.evidence.map((e) => `  ${e}`));
  }
  if (Array.isArray(a.options) && a.options.length > 0) {
    lines.push('', 'Options:');
    a.options.forEach((opt, i) => lines.push(`  ${i + 1}. ${opt.label}: ${opt.cmd}`));
  }
  if (a.model) {
    lines.push('', 'Model: ' + JSON.stringify(a.model));
  }
  return lines.join('\n');
}

function writeAlertsMd(root, alerts) {
  const path = ALERTS_MD(root);
  if (!alerts || alerts.length === 0) {
    try {
      unlinkSync(path);
    } catch {
      // already absent
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `# Alerts\n\n${alerts.map((a) => formatAlert(a)).join('\n\n')}\n`);
}

function readRepos(home) {
  try {
    const repos = JSON.parse(readFileSync(REPOS_PATH(home), 'utf8'));
    return Array.isArray(repos) ? repos : [];
  } catch {
    return [];
  }
}

function registerRepo(home, root) {
  const repos = readRepos(home);
  if (repos.some((r) => r.root === root)) return;
  repos.push({ root });
  writeJsonAtomic(REPOS_PATH(home), repos);
}

export {
  readState,
  writeState,
  accrueBusy,
  due,
  registerRepo,
  readRepos,
  raise,
  openAlerts,
  ack,
  resolve,
  recentAlerts,
  isServerScoped,
  blocksFill,
  markServerRestart,
  bannerLine,
  writeAlertsMd,
  formatAlert,
  monitorOpts,
};
