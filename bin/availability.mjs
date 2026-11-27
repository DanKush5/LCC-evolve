// Host-local service hours and a wall-clock meter shared by CLI and worker processes.
// The meter charges the union of admitted intervals. Readers never modify the ledger.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { withLock } from './coord.mjs';
import { paths, readUser } from './config.mjs';

export const DEFAULT_HOURS = '08:00-23:00';
const MINUTE = 60000;
const timeRange = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;
function endpoints(hours) {
  const m = timeRange.exec(hours);
  return m && [+m[1] * 60 + +m[2], +m[3] * 60 + +m[4]];
}
export function validHours(hours, drainMinutes = 10) {
  if (!Number.isInteger(drainMinutes) || drainMinutes < 0 || drainMinutes >= 1440) return false;
  if (hours === '') return true;
  if (typeof hours !== 'string') return false;
  const e = endpoints(hours);
  return !!e && (e[1] - e[0] + 1440) % 1440 > drainMinutes;
}
function localTime(day, offset, minutes) {
  const d = new Date(day);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, 0, minutes).getTime();
}
export function serviceWindow(hours, at = Date.now(), drainMinutes = 10) {
  if (hours === '' || hours == null) return { phase: 'open' };
  if (!validHours(hours, drainMinutes)) return { phase: 'invalid', reason: 'Invalid LC service hours' };
  const [start, end] = endpoints(hours);
  for (const offset of [-1, 0]) {
    const from = localTime(at, offset, start);
    const to = localTime(at, offset + Number(end < start), end);
    if (at >= from && at < to) {
      if (at >= to - drainMinutes * MINUTE) return { phase: 'draining', reason: `${drainMinutes}-minute drain before cutoff`, retryAt: localTime(at, offset + 1, start), closesAt: to };
      return { phase: 'open', closesAt: to };
    }
  }
  const today = localTime(at, 0, start);
  return { phase: 'closed', reason: 'Outside LC service hours', retryAt: at < today ? today : localTime(at, 1, start) };
}

// A long-lived daemon uses the owner's saved policy at the next admission.
// Preserve injected config values when no live kit config is in use (e.g. fixtures).
const configCache = new Map();
export function savedSettings(home) {
  const file = paths(home).user;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  const version = stat ? stat.mtimeMs + ':' + stat.size : 'absent';
  let c = configCache.get(file);
  if (c?.version !== version) {
    c = { version, user: readUser(home) };
    configCache.set(file, c);
  }
  return c.user;
}

export function localPolicy(cfg, home) {
  let p = cfg.power || {};
  if (cfg.home === home) {
    const saved = savedSettings(home);
    p = { serviceHours: DEFAULT_HOURS, dailyActiveMinutes: 0, drainMinutes: 10,
      ...saved.calibration?.values?.power, ...saved.power };
    if (process.env.LC_CFG) {
      try { p = { ...p, ...JSON.parse(process.env.LC_CFG).power }; } catch { /* as in loadConfig */ }
    }
  }
  return { hours: p.serviceHours ?? '', limit: p.dailyActiveMinutes ?? 0, drainMinutes: p.drainMinutes ?? 10, meter: p.dailyActiveMinutes != null };
}

export function withFleetLimit(policy, limit) {
  if (limit == null || limit === 0) return policy;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1440) throw new Error('Invalid fleet active-minute budget');
  return { ...policy, limit: policy.limit ? Math.min(policy.limit, limit) : limit };
}

const fileOf = home => path.join(home, 'state', 'service-usage.json');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function load(file, at) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(s.active) || !Number.isFinite(s.at) || !Number.isFinite(s.usedMs) || s.usedMs < 0 ||
        !s.active.every(x => Number.isInteger(x.pid) && x.pid > 0 && typeof x.id === 'string')) throw new Error('invalid usage ledger');
    // A saved PID from a previous boot can belong to an unrelated process now.
    if (s.at < Date.now() - os.uptime() * 1000 - 2000) s.active = [];
    return s;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { at, usedMs: 0, active: [] };
  }
}
export function accrue(state, at, isAlive = alive) {
  at = Math.max(at, state.at); // A clock correction must not charge the repeated interval twice.
  const midnight = localTime(at, 0, 0);
  const active = state.active.filter(a => isAlive(a.pid));
  // A process that vanished is charged through its last durable heartbeat.
  const elapsed = active.length ? Math.max(0, at - Math.max(state.at, midnight)) : 0;
  return { at, active, usedMs: (localTime(state.at, 0, 0) === midnight ? state.usedMs : 0) + elapsed };
}
function status(policy, state, at) {
  const window = serviceWindow(policy.hours, at, policy.drainMinutes);
  if (!Number.isInteger(policy.limit) || policy.limit < 0 || policy.limit > 1440) return { phase: 'invalid', reason: 'Invalid daily active-minute budget', active: state.active.length };
  const out = { ...window, resetsAt: localTime(at, 1, 0), metered: !!(policy.hours || policy.limit || policy.meter), hours: policy.hours, limit: policy.limit, usedMs: state.usedMs, active: state.active.length };
  if (policy.limit > 0 && state.usedMs >= policy.limit * MINUTE) {
    return { ...out, phase: 'budget', reason: 'Daily active-minute budget reached', retryAt: Math.max(window.retryAt || 0, localTime(at, 1, 0)) };
  }
  return out;
}
export function serviceStatus(home, policy, at = Date.now()) {
  try { return status(policy, accrue(load(fileOf(home), at), at), at); }
  catch { return { hours: policy.hours, limit: policy.limit, usedMs: null, active: null, phase: 'unknown', reason: 'LC usage ledger unavailable' }; }
}
async function change(home, fn) {
  const file = fileOf(home);
  return withLock(file + '.lock', async () => {
    const at = Date.now(), s = accrue(load(file, at), at);
    const result = fn(s, at);
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s));
    try {
      for (let attempt = 0; ; attempt++) {
        try { await fs.promises.rename(tmp, file); break; }
        catch (err) {
          if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
          await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
        }
      }
    } finally { fs.rmSync(tmp, { force: true }); }
    return result;
  });
}
export async function beginWork(home, policy) {
  if (!policy.hours && !policy.limit && !policy.meter) return { end: async () => {} };
  const id = randomUUID();
  const available = await change(home, (s, at) => {
    const a = status(policy, s, at);
    if (a.phase === 'open') s.active.push({ id, pid: process.pid });
    return a;
  });
  if (available.phase !== 'open') return { denied: available };
  const timer = setInterval(() => change(home, () => {}).catch(() => {}), 30000);
  timer.unref();
  return { end: async () => {
    clearInterval(timer);
    await change(home, s => { s.active = s.active.filter(a => a.id !== id); });
  } };
}
export async function withWork(home, policy, run) {
  const lease = await beginWork(home, policy);
  if (lease.denied) {
    const e = new Error(lease.denied.reason);
    e.code = 'LC_UNAVAILABLE';
    throw e;
  }
  try { return await run(); } finally { await lease.end(); }
}
