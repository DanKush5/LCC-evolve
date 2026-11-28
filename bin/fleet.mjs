// Fleet: several PCs share lc's work (FLEET.md). The machine that runs Claude and holds the repo is the
// ORCHESTRATOR; other PCs run `lc worker` (bin/worker.mjs), which serves their local model and runs CPU jobs
// (tests, builds, sims) in a synced copy of the repo. This module is the orchestrator side:
//   - model routing: every chat request goes to the least-loaded model backend that is up, not paused, big enough
//     for the request and (for images) has vision. lc keeps the whole conversation client-side, so a request lost
//     when a PC sleeps or its owner hits "stop" is simply re-sent to another backend; the task keeps going.
//   - capacity: the machine-wide task cap and KV budget become the sum over backends that are up (0 = tasks queue).
//   - Wake-on-LAN: when tasks wait and a sleeping PC has a MAC configured, a magic packet wakes it (rate-limited,
//     optional quiet hours).
//   - remote jobs: `lc sh` syncs the working tree (content hashes, only changed files travel) to the best awake
//     worker, runs the command there and prints the same summary as a local run.
// Nothing here runs unless config.json has "fleet": { "enabled": true, ... }.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import { machineKeyPath } from './fleet-identity.mjs';
import http from 'node:http';
import { DEFAULT_HOURS, localPolicy, savedSettings, serviceStatus, serviceWindow, withWork } from './availability.mjs';
import dgram from 'node:dgram';
import { spawnSync } from 'node:child_process';

export const FLEET_DEFAULTS = {
  enabled: false,
  useLocal: true,              // this machine's own llama-server is a model backend too (false on a GPU-less orchestrator)
  keyFile: 'secrets/fleet-key.txt',
  machines: [],                // [{ name, host, port, mac, broadcast, model: {...} | false, jobs: {...} | false }]
  local: {},                   // overrides for the local backend: { tasks, ctx, maxTaskCtx, vision, weight }
  probeSec: 10,                // how often lc processes refresh the fleet state
  downSec: 30,                 // a backend that failed a request is skipped this long
  waitMin: 180,                // a request waits this long for any backend before failing with FLEET-DOWN
  wake: { enabled: true, broadcast: '255.255.255.255', port: 9, minGapMin: 5, waitSec: 180, queuedSec: 60, quietHours: '' },
  jobs: { route: 'auto', timeoutSec: 1800, batchMB: 24, maxFileMB: 64, remoteMatch: '^(npm|npx|node|pnpm|yarn)\\s' },
};
export const workerWakeAllowed = (cfg,home) => (savedSettings(home).worker ?? cfg.worker)?.allowWake !== false;
export const workerPowerAllowed = (cfg, home) => (savedSettings(home).worker ?? cfg.worker)?.allowPowerOff === true;
const blockId = m => crypto.createHash('sha256').update(JSON.stringify([m.host, m.port || 8090, m.enrollmentId || ''])).digest('hex');
export const rememberBlock = (home, m) => {
  const dir = path.join(home, 'state', 'revoked-workers');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, blockId(m)), 'revoked');
};
export const revoked = (home, m) => !!home && fs.existsSync(path.join(home, 'state', 'revoked-workers', blockId(m)));
export const DEFAULT_PORT = 8090;

export function fleetOpts(cfg) {
  const f = cfg?.fleet || {};
  // Long-running routers pick up machine availability edits from the GUI.
  const machines = cfg?.home && !process.env.LC_CFG ? savedSettings(cfg.home).fleet?.machines ?? f.machines : f.machines;
  return { ...FLEET_DEFAULTS, ...f, wake: { ...FLEET_DEFAULTS.wake, ...(f.wake || {}) }, jobs: { ...FLEET_DEFAULTS.jobs, ...(f.jobs || {}) },
    local: { ...(f.local || {}) }, machines: Array.isArray(machines) ? machines.filter(m => m && m.name && m.host && m.enabled !== false && !revoked(cfg?.home, m)) : [] };
}
export const machineHours = (m, cfg) => m?.serviceHours ?? (cfg.power?.serviceHours != null ? DEFAULT_HOURS : '');
export const enabled = cfg => !!cfg?.fleet?.enabled;
export function readKey(home, cfg) {
  const kf = path.resolve(home, (cfg?.fleet?.keyFile) || (cfg?.worker?.keyFile) || FLEET_DEFAULTS.keyFile);
  try { return fs.readFileSync(kf, 'utf8').trim(); } catch { return ''; }
}
export function ensureKey(home, cfg) {
  const kf = path.resolve(home, (cfg?.fleet?.keyFile) || (cfg?.worker?.keyFile) || FLEET_DEFAULTS.keyFile);
  if (fs.existsSync(kf) && fs.readFileSync(kf, 'utf8').trim().length >= 32) return { file: kf, created: false };
  fs.mkdirSync(path.dirname(kf), { recursive: true });
  fs.writeFileSync(kf, crypto.randomBytes(32).toString('hex'));
  return { file: kf, created: true };
}
export function machineKey(home,cfg,m) {
  if (!m.enrollmentId) return readKey(home,cfg);
  try { return { token:fs.readFileSync(machineKeyPath(home,m.enrollmentId),'utf8').trim(), ca:m.cert }; }
  catch { return null; }
}
export const machineUrl = m => `${m.enrollmentId ? 'https' : 'http'}://${m.host}:${m.port || DEFAULT_PORT}`;

// Model backends: the local llama-server (useLocal) plus every machine whose `model` is not false.
export function modelBackends(cfg, home) {
  const o = fleetOpts(cfg), out = [];
  if (o.useLocal) out.push({ name: 'local', local: true, url: cfg.baseUrl, key: cfg.apiKey,
    tasks: o.local.tasks ?? cfg.coordination?.maxActiveTasks ?? 8, ctx: o.local.ctx ?? cfg.server?.ctx ?? 0,
    availability: serviceStatus(home, localPolicy(cfg, home)), maxTaskCtx: o.local.maxTaskCtx, vision: o.local.vision ?? !!cfg.server?.vision, weight: o.local.weight ?? 1 });
  for (const m of o.machines) {
    if (m.model === false) continue;
    const mm = m.model || {};
    out.push({ name: m.name, url: machineUrl(m), key: machineKey(home,cfg,m), tasks: mm.tasks, ctx: mm.ctx, maxTaskCtx: mm.maxTaskCtx, vision: mm.vision, weight: mm.weight ?? 1, mac: m.mac, hours: machineHours(m, cfg), drainMinutes: m.drainMinutes, dailyActiveMinutes: m.dailyActiveMinutes });
  }
  return out;
}
export const jobMachines = cfg => fleetOpts(cfg).machines.filter(m => m.jobs !== false);

// ---------- shared state (state/fleet.json; every lc process on this machine reads and refreshes it) ----------
const stateFile = home => path.join(home, 'state', 'fleet.json');
export function readState(home) {
  try { const s = JSON.parse(fs.readFileSync(stateFile(home), 'utf8')); return { m: {}, down: {}, wake: {}, ...s }; } catch { return { m: {}, down: {}, wake: {} }; }
}
function writeState(home, s) {
  try {
    fs.mkdirSync(path.dirname(stateFile(home)), { recursive: true });
    const tmp = stateFile(home) + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
    fs.renameSync(tmp, stateFile(home));
  } catch {}
}
function patchState(home, fn) { const s = readState(home); fn(s); writeState(home, s); return s; }
export function rememberWakePolicy(home, name, allowed) {
  if (typeof allowed !== 'boolean' || readState(home).m?.[name]?.allowWake === allowed) return;
  patchState(home, s => {s.m[name] = {...s.m[name],allowWake:allowed};});
}
const flog = (home, msg) => { try { fs.mkdirSync(path.join(home, 'logs'), { recursive: true }); fs.appendFileSync(path.join(home, 'logs', 'fleet.log'), `${new Date().toISOString()} ${msg}\n`); } catch {} };

// ---------- HTTP helpers ----------
export function request(url, { method = 'GET', key, body, timeoutMs = 10000, background = false, signal } = {}) {
  const u = new URL(url);
  const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const transport = u.protocol === 'https:' ? https : http;
    const token = typeof key === 'object' ? key?.token : key;
    const tls = key?.ca ? {ca:key.ca, servername:'lc-fleet'} : {};
    const req = transport.request({ ...tls, hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, signal, headers: {
      ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', reject);
    if (background) req.on('socket', s => s.unref()); // background probes never keep a short lc command alive
    req.end(data || undefined);
  });
}

// ---------- probing ----------
async function probeOne(b, background) {
  const t = Date.now();
  try {
    if (b.local) {
      const r = await request(b.url + '/health', { timeoutMs: 3000, background });
      return { up: r.status === 200, model: { up: r.status === 200, slots: b.tasks, ctx: b.ctx, vision: b.vision }, at: t };
    }
    const r = await request(b.url + '/status', { key: b.key, timeoutMs: 4000, background });
    if (r.status === 403 && r.json?.revoked) return { up:false, revoked:true, err:'Access revoked locally', at:t };
    if (r.status === 401) return { up: false, err: 'worker rejected the fleet key (secrets/fleet-key.txt must be the same file on every PC)', at: t };
    if (r.status !== 200 || !r.json) return { up: false, err: `HTTP ${r.status}`, at: t };
    const j = r.json;
    return { up: true, allowWake:j.allowWake, calibrated:j.calibrated, throughput:j.throughput, paused: j.paused || null, availability: j.availability || null, model: j.model || null, jobs: j.jobs || null, name: j.name, at: t };
  } catch (e) { return { up: false, err: String(e?.code || e?.message || e).slice(0, 120), at: t }; }
}
// Probe every model backend and job machine (deduplicated by name) and store the result.
export async function probe(cfg, home, { background = false } = {}) {
  const seen = new Map();
  for (const b of modelBackends(cfg, home)) seen.set(b.name, b);
  for (const m of jobMachines(cfg)) if (!seen.has(m.name)) seen.set(m.name, { name: m.name, url: machineUrl(m), key:machineKey(home,cfg,m) });
  const res = await Promise.all([...seen.values()].map(async b => [b.name, await probeOne(b, background)]));
  return patchState(home, s => {
    s.at = Date.now();
    for (const [n, r] of res) {
      if (r.revoked) { const m = cfg.fleet?.machines?.find(m=>m.name===n); if(m) rememberBlock(home,m); }
      const was = s.m[n]?.up;
      // Keep a sleeping worker's last reported reopening time until it answers again.
      if (!r.up && s.m[n]?.availability) r.availability = s.m[n].availability;
      if(!r.up && s.m[n]?.allowWake === false) r.allowWake=false;
      s.m[n] = r;
      if (was !== undefined && was !== r.up) flog(home, `${n} is now ${r.up ? 'UP' : 'DOWN'}${r.err ? ` (${r.err})` : ''}`);
    }
  });
}
let lastProbe = 0, prober = null;
const probing = { fg: null, bg: null };
export async function fresh(cfg, home, { force = false, background = false } = {}) {
  const o = fleetOpts(cfg);
  if (!force && Date.now() - lastProbe < o.probeSec * 1000) return readState(home);
  const s = readState(home);
  if (!force && s.at && Date.now() - s.at < o.probeSec * 1000) { lastProbe = s.at; return s; }
  // a foreground caller never waits on a background probe: its unref'd sockets would let Node exit mid-await
  const k = background ? 'bg' : 'fg';
  if (!probing[k]) probing[k] = probe(cfg, home, { background }).finally(() => { lastProbe = Date.now(); probing[k] = null; });
  return probing[k];
}
// Background refresher for long-running lc processes (waves): keeps capacity current and wakes PCs on demand.
export function ensureProber(cfg, home, queueInfo) {
  if (prober || !enabled(cfg)) return;
  const o = fleetOpts(cfg);
  let queuedSince = 0, startingLocal = false, localAttemptAt = 0;
  const tick = async () => {
    try {
      const s = await fresh(cfg, home, { background: true });
      const q = queueInfo ? queueInfo() : { queued: 0 };
      if (q.queued > 0) { if (!queuedSince) queuedSince = Date.now(); } else queuedSince = 0;
      const cap = capacityFrom(cfg, home, s);
      if (q.queued && !cap && o.useLocal && q.startLocal && !startingLocal && !s.m?.local?.up &&
          Date.now() - localAttemptAt > 60000 && serviceStatus(home, localPolicy(cfg, home)).phase === 'open') {
        startingLocal = true;
        localAttemptAt = Date.now();
        try { await q.startLocal(); } finally { startingLocal = false; }
      }
      if (q.queued > 0 && (cap === 0 || Date.now() - queuedSince > o.wake.queuedSec * 1000)) await wakeAsleep(cfg, home, cap === 0 ? 'no model PC up and tasks are waiting' : `${q.queued} task(s) waiting over ${o.wake.queuedSec}s`);
    } catch {}
  };
  tick();
  prober = setInterval(tick, o.probeSec * 1000);
  prober.unref();
}

// ---------- capacity and selection (pure parts exported for tests) ----------
// A machine can impose a stricter local limit. Stored usage belongs to the
// worker's own civil day, whose reset time it reports to the orchestrator.
export function allModelWindowsClosed(cfg, home, s = readState(home), at = Date.now()) {
  const backends = modelBackends(cfg, home);
  return backends.length > 0 && backends.every(b => {
    if (b.local) return b.availability.phase !== 'open';
    const report = s.m?.[b.name]?.availability;
    return serviceWindow(b.hours, at, b.drainMinutes).phase !== 'open' ||
      (report?.retryAt > at) || remoteHold(b, report, at) === 'Fleet daily budget reached';
  });
}

export function remoteHold(machine, report, at = Date.now()) {
  const cap = machine.dailyActiveMinutes || 0;
  if (!cap) return null;
  if (!report?.metered || !Number.isFinite(report.usedMs) || !Number.isFinite(report.resetsAt))
    return 'Worker has no active-minute meter';
  if (at < report.resetsAt && report.usedMs >= cap * 60000) return 'Fleet daily budget reached';
  return null;
}
export function usable(b, s, t = Date.now()) {
  const r = s.m?.[b.name];
  if (!r || !r.up || r.paused) return false;
  if (serviceWindow(b.hours, t, b.drainMinutes).phase !== 'open' || (b.availability && b.availability.phase !== 'open')) return false;
  if (remoteHold(b, r.availability, t) || (r.availability && r.availability.phase !== 'open')) return false;
  if (r.model && r.model.disabled) return false;
  return !((s.down?.[b.name] || 0) > t);
}
const slotsOf = (b, s) => Math.max(0, Math.min(b.tasks ?? Infinity, s.m?.[b.name]?.model?.slots ?? b.tasks ?? 4));
const ctxOf = (b, s) => b.ctx || s.m?.[b.name]?.model?.ctx || 0;
export const maxCtxOf = (b, s) => b.maxTaskCtx || Math.round(ctxOf(b, s) * 0.9) || Infinity;
export function capacityFrom(cfg, home, s, perBackendCap) {
  return modelBackends(cfg, home).filter(b => usable(b, s)).reduce((a, b) => a + Math.min(slotsOf(b, s), perBackendCap ?? Infinity), 0);
}
export function poolFrom(cfg, home, s) { return modelBackends(cfg, home).filter(b => usable(b, s)).reduce((a, b) => a + ctxOf(b, s), 0); }
export function pick(list, s, { est = 0, vision = false, sticky = null, inflight = {}, t = Date.now() } = {}) {
  const ok = list.filter(b => usable(b, s, t) && (!vision || b.vision || s.m?.[b.name]?.model?.vision) && est <= maxCtxOf(b, s));
  if (!ok.length) return null;
  const load = b => Math.max(inflight[b.name] || 0, s.m?.[b.name]?.model?.busy || 0) / Math.max(1, slotsOf(b, s));
  if (sticky) { const b = ok.find(x => x.name === sticky); if (b && load(b) < 1) return b; }
  return ok.slice().sort((a, b) => load(a) - load(b) || (b.weight ?? 1) - (a.weight ?? 1))[0];
}

// coordOpts wrapper: cap / admit follow the fleet. An explicit `opts.cap = n` (loop v3/v4 writer limits) becomes a
// per-backend limit. Reads the state file at most once a second.
export function wrapOpts(cfg, home, opts, queueInfo) {
  if (!enabled(cfg)) return opts;
  ensureProber(cfg, home, queueInfo);
  let perCap = null, cache = { t: 0, s: null };
  const st = () => { if (Date.now() - cache.t > 1000) cache = { t: Date.now(), s: readState(home) }; return cache.s; };
  const baseAdmit = opts.admit, localPool = cfg.server?.ctx || 1;
  Object.defineProperty(opts, 'cap', { enumerable: true, configurable: true, get: () => capacityFrom(cfg, home, st(), perCap ?? undefined), set: v => { perCap = v; } });
  if (baseAdmit) Object.defineProperty(opts, 'admit', { enumerable: true, configurable: true, get: () => {
    const pool = poolFrom(cfg, home, st());
    return { budget: Math.round(baseAdmit.budget / localPool * pool), hard: Math.round(baseAdmit.hard / localPool * pool), reserve: baseAdmit.reserve };
  } });
  return opts;
}

// ---------- model requests ----------
const TRANSIENT = /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|socket hang up|HTTP 50[23]|no answer within [1-9]s\b/;
// A PC whose shared context pool is momentarily full: try another PC at once instead of waiting on this one.
const CTX_FULL = /context size has been exceeded|exceeds the available context|failed to find (a )?free space in the KV cache/i;
const inflight = {};
const sticky = new Map();
// once(cfgForBackend) performs one POST (lc's postJsonOnce). Retries other backends on connection failures.
export async function post(cfg, home, body, once, { slot = null, log = console.log } = {}) {
  const o = fleetOpts(cfg);
  let waitSince = Date.now();
  const msgs = JSON.stringify(body.messages || '');
  const est = Math.round(msgs.length / 3.2) + (+body.max_tokens || 0);
  const vision = msgs.includes('"image_url"');
  let told = false, tries = 0;
  for (;;) {
    const s = await fresh(cfg, home);
    const list = modelBackends(cfg, home);
    const b = pick(list, s, { est, vision, sticky: slot ? sticky.get(slot) : null, inflight });
    if (!b) {
      if (allModelWindowsClosed(cfg, home, s)) waitSince = Date.now();
      if (Date.now() - waitSince > o.waitMin * 60000) throw new Error(`FLEET-DOWN: no model PC could take this request for ${o.waitMin} min (${describe(cfg, home, readState(home))}). Check lc fleet status; wake or resume a worker.`);
      if (!told) { log(`  fleet: no model PC can take this request now (${describe(cfg, home, s)}${vision ? '; needs vision' : ''}${est > 30000 ? `; ~${Math.round(est / 1000)}k tokens` : ''}); waiting`); told = true; }
      await wakeAsleep(cfg, home, 'a request is waiting for a model PC');
      await new Promise(r => setTimeout(r, 10000));
      await fresh(cfg, home, { force: true });
      continue;
    }
    inflight[b.name] = (inflight[b.name] || 0) + 1;
    if (slot) sticky.set(slot, b.name);
    try {
      const dispatch = () => once({ ...cfg, baseUrl: b.url, apiKey: b.key, fleetMinuteLimit: b.dailyActiveMinutes });
      return b.local ? await withWork(home, localPolicy(cfg, home), dispatch) : await dispatch();
    } catch (e) {
      const msg = String(e?.code || '') + ' ' + String(e?.message || e);
      if (CTX_FULL.test(msg)) {
        // full pool: skip this PC briefly if another usable PC can take the request; else lc's own overflow wait applies
        const s2 = readState(home);
        const other = modelBackends(cfg, home).some(x => x.name !== b.name && usable(x, s2) && (!vision || x.vision || s2.m?.[x.name]?.model?.vision) && est <= maxCtxOf(x, s2));
        if (!other || ++tries > 50) throw e;
        patchState(home, s3 => { s3.down[b.name] = Date.now() + 15000; });
        log(`  fleet: ${b.name} has no context room right now; sending the request to another PC`);
        continue;
      }
      if (e.code === 'LC_UNAVAILABLE') continue;
      if (!TRANSIENT.test(msg) || ++tries > 50) throw e;
      patchState(home, s2 => { s2.down[b.name] = Date.now() + o.downSec * 1000; });
      flog(home, `request to ${b.name} failed (${msg.trim().slice(0, 100)}); re-sent elsewhere`);
      log(`  fleet: ${b.name} dropped the request (${msg.trim().slice(0, 80)}); re-sending to another PC`);
    } finally { inflight[b.name]--; }
  }
}
export function describe(cfg, home, s) {
  const names = new Set([...modelBackends(cfg, home).map(b => b.name), ...jobMachines(cfg).map(m => m.name)]);
  return [...names].map(n => { const r = s.m?.[n]; return `${n}: ${!r ? 'unknown' : !r.up ? 'down' : r.paused ? `paused (${r.paused.reason || r.paused.mode})` : (s.down?.[n] || 0) > Date.now() ? 'skipped after an error' : 'up'}`; }).join(', ');
}
export async function anyModelUp(cfg, home, { vision = false } = {}) {
  const s = await fresh(cfg, home, { force: true });
  return modelBackends(cfg, home).some(b => usable(b, s) && (!vision || b.vision || s.m?.[b.name]?.model?.vision));
}
// For lc start / lc run on the orchestrator: is some model backend available (waking PCs and waiting if needed)?
export async function ensureAvailable(cfg, home, { log = console.log, waitSec } = {}) {
  if (await anyModelUp(cfg, home)) return true;
  const o = fleetOpts(cfg);
  const woke = await wakeAsleep(cfg, home, 'lc start: no model PC up', { log });
  if (!woke.length) { log(`fleet: no model PC is up (${describe(cfg, home, readState(home))}) and none can be woken`); return false; }
  const end = Date.now() + (waitSec ?? o.wake.waitSec) * 1000;
  while (Date.now() < end) { await new Promise(r => setTimeout(r, 5000)); if (await anyModelUp(cfg, home)) { log('fleet: a model PC is up'); return true; } }
  log(`fleet: woke ${woke.join(', ')} but none answered within ${waitSec ?? o.wake.waitSec}s (Wake-on-LAN set up? FLEET.md "Wake-on-LAN")`);
  return false;
}

// ---------- Wake-on-LAN ----------
export function magicPacket(mac) {
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) throw new Error(`bad MAC address "${mac}" (expected 6 bytes like AA:BB:CC:DD:EE:FF)`);
  const m = Buffer.from(hex, 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(m)]);
}
export function inQuietHours(spec, d = new Date()) {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(spec || '').trim());
  if (!m) return false;
  const a = +m[1] * 60 + +m[2], b = +m[3] * 60 + +m[4], t = d.getHours() * 60 + d.getMinutes();
  return a <= b ? t >= a && t < b : t >= a || t < b;
}
export async function sendWake(mac, { broadcast = '255.255.255.255', port = 9 } = {}) {
  const pkt = magicPacket(mac);
  const sock = dgram.createSocket('udp4');
  await new Promise((res, rej) => sock.bind(0, () => { try { sock.setBroadcast(true); res(); } catch (e) { rej(e); } }));
  try {
    for (let i = 0; i < 3; i++) await new Promise((res, rej) => sock.send(pkt, port, broadcast, e => (e ? rej(e) : res())));
  } finally { sock.close(); }
}
// Wake every sleeping machine that has a MAC (or only `names`). Rate-limited per machine; respects quiet hours
// unless manual. Returns the names a packet went to.
export async function wakeAsleep(cfg, home, why, { names = null, manual = false, log = () => {} } = {}) {
  const o = fleetOpts(cfg);
  if (!o.wake.enabled || (!manual && inQuietHours(o.wake.quietHours))) return [];
  const s = readState(home), out = [];
  for (const m of o.machines) {
    if (!m.mac || m.wake === false || s.m?.[m.name]?.allowWake === false || revoked(home, m) || (names && !names.includes(m.name))) continue;
    const report = s.m?.[m.name]?.availability;
    if (serviceWindow(machineHours(m, cfg), Date.now(), m.drainMinutes).phase !== 'open' || report?.retryAt > Date.now() ||
        (report && remoteHold(m, report) === 'Fleet daily budget reached')) {
      log(`fleet: ${m.name} is outside its admission window or active-minute budget`);
      continue;
    }
    if (!manual && (s.m?.[m.name]?.up || m.wake === false)) continue;
    if (!manual && Date.now() - (s.wake?.[m.name] || 0) < o.wake.minGapMin * 60000) continue;
    try { await sendWake(m.mac, { broadcast: m.broadcast || o.wake.broadcast, port: o.wake.port }); out.push(m.name); }
    catch (e) { flog(home, `wake ${m.name} failed: ${e.message}`); log(`fleet: wake ${m.name} failed: ${e.message}`); }
  }
  if (out.length) { patchState(home, s2 => { for (const n of out) s2.wake[n] = Date.now(); }); flog(home, `Wake-on-LAN sent to ${out.join(', ')} (${why})`); log(`fleet: Wake-on-LAN sent to ${out.join(', ')} (${why})`); }
  return out;
}

// ---------- remote jobs (lc sh) ----------
export const repoId = root => path.basename(root).replace(/[^\w.-]/g, '_').slice(0, 40) + '-' + crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 8);
const sha1 = buf => crypto.createHash('sha1').update(buf).digest('hex');
// Tracked + untracked-but-not-ignored files of a git repo, hashed (cache: size + mtime per file).
export function manifest(root, home, { maxFileMB = 64 } = {}) {
  const r = spawnSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`not a git repository (remote jobs sync git-visible files): ${String(r.stderr || '').trim().slice(0, 160)}`);
  const cacheF = path.join(home, 'state', 'fleet-hash', repoId(root) + '.json');
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(cacheF, 'utf8')); } catch {}
  const files = {}, next = {}, skipped = [];
  for (const rel of [...new Set(r.stdout.split('\0').filter(Boolean))]) {
    let st; try { st = fs.statSync(path.join(root, rel)); } catch { continue; } // deleted but still tracked
    if (!st.isFile()) continue;
    if (st.size > maxFileMB * 1048576) { skipped.push(rel); continue; }
    const c = cache[rel];
    const h = c && c.s === st.size && c.m === st.mtimeMs ? c.h : sha1(fs.readFileSync(path.join(root, rel)));
    files[rel] = h; next[rel] = { s: st.size, m: st.mtimeMs, h };
  }
  try { fs.mkdirSync(path.dirname(cacheF), { recursive: true }); fs.writeFileSync(cacheF, JSON.stringify(next)); } catch {}
  return { files, skipped };
}
export async function syncTo(url, key, root, home, o = FLEET_DEFAULTS.jobs) {
  const repo = repoId(root);
  const { files, skipped } = manifest(root, home, o);
  const plan = await request(url + '/sync/plan', { method: 'POST', key, body: { repo, files }, timeoutMs: 120000 });
  if (plan.status !== 200) throw new Error(`sync plan refused: ${plan.json?.error || plan.text.slice(0, 160)}`);
  const need = plan.json.need || [];
  let batch = [], size = 0, sent = 0, bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    let r;
    try { r = await request(url + '/sync/put', { method: 'POST', key, body: { repo, files: batch }, timeoutMs: 300000 }); }
    catch (e) { throw new Error(`sync upload of ${batch.length} file(s) (${(size / 1048576).toFixed(1)} MB) failed: ${e.code || e.message}`); }
    if (r.status !== 200) throw new Error(`sync upload refused: ${r.json?.error || r.text.slice(0, 160)}`);
    sent += batch.length; batch = []; size = 0;
  };
  for (const rel of need) {
    const buf = fs.readFileSync(path.join(root, rel));
    if (batch.length && size + buf.length > o.batchMB * 1048576) await flush(); // a big file goes alone (worker body limit)
    batch.push({ rel, hash: files[rel], data: buf.toString('base64') }); size += buf.length; bytes += buf.length;
    if (size > o.batchMB * 1048576) await flush();
  }
  await flush();
  const c = await request(url + '/sync/commit', { method: 'POST', key, body: { repo, files }, timeoutMs: 120000 });
  if (c.status !== 200) throw new Error(`sync commit refused: ${c.json?.error || c.text.slice(0, 160)}`);
  return { repo, files: Object.keys(files).length, sent, bytes, deleted: c.json.deleted || 0, skipped };
}
function chooseJobMachine(cfg, s, on) {
  const ms = jobMachines(cfg).filter(m => (!on || m.name === on) && serviceWindow(machineHours(m, cfg), Date.now(), m.drainMinutes).phase === 'open' &&
    (!s.m?.[m.name]?.availability || s.m[m.name].availability.phase === 'open') && !remoteHold(m, s.m?.[m.name]?.availability));
  const free = m => { const j = s.m?.[m.name]?.jobs; return j ? (j.max || 1) - (j.running || 0) : 1; };
  return ms.filter(m => s.m?.[m.name]?.up && !s.m[m.name].paused).sort((a, b) => (free(b) > 0) - (free(a) > 0) || (b.jobs?.rank ?? 0) - (a.jobs?.rank ?? 0))[0] || null;
}
// Decide where `command` runs. Returns null (run locally) or { machine, url, key }; throws when route is 'remote'
// (or --on <name>) and no worker can take it.
export async function routeJob(cfg, home, command, { on = null, log = console.log } = {}) {
  if (!enabled(cfg) || on === 'local') return null;
  const o = fleetOpts(cfg);
  if (o.jobs.route === 'local' && !on) return null;
  if (!on && !new RegExp(o.jobs.remoteMatch).test(command.trim() + ' ')) return null;
  if (!jobMachines(cfg).length) { if (on) throw new Error(`no fleet machine named "${on}" takes jobs`); return null; }
  let s = await fresh(cfg, home, { force: true });
  let m = chooseJobMachine(cfg, s, on);
  if (!m) {
    const woke = await wakeAsleep(cfg, home, 'a CPU job is waiting', { names: on ? [on] : null, log });
    if (woke.length) {
      log(`fleet: waiting up to ${o.wake.waitSec}s for ${woke.join(', ')} to wake`);
      const end = Date.now() + o.wake.waitSec * 1000;
      while (!m && Date.now() < end) { await new Promise(r => setTimeout(r, 5000)); s = await fresh(cfg, home, { force: true }); m = chooseJobMachine(cfg, s, on); }
    }
  }
  if (!m) {
    if (on || o.jobs.route === 'remote') throw new Error(`no job worker available (${describe(cfg, home, s)})`);
    return null;
  }
  return { machine: m.name, url: machineUrl(m), key: machineKey(home, cfg, m), dailyActiveMinutes: m.dailyActiveMinutes };
}
// Sync, run, collect. Returns { code, out, machine, seconds, changed, sync, error? }.
export async function runJob(cfg, home, target, { root, command, timeoutSec, pull = [], log = console.log } = {}) {
  const o = fleetOpts(cfg), t0 = Date.now();
  const sync = await syncTo(target.url, target.key, root, home, o.jobs);
  log(`fleet: ${target.machine}: synced ${sync.files} files (${sync.sent} sent, ${(sync.bytes / 1048576).toFixed(1)} MB${sync.deleted ? `, ${sync.deleted} removed` : ''}${sync.skipped.length ? `, ${sync.skipped.length} too big skipped` : ''}) in ${Math.round((Date.now() - t0) / 1000)}s`);
  const st = await request(target.url + '/job', { method: 'POST', key: target.key, body: { repo: sync.repo, cmd: command, dailyActiveMinutes: target.dailyActiveMinutes, timeoutSec: timeoutSec || o.jobs.timeoutSec }, timeoutMs: 30000 });
  if (st.status !== 200) throw new Error(`${target.machine} refused the job: ${st.json?.error || st.text.slice(0, 200)}`);
  const id = st.json.id;
  let out = '', from = 0, j = null, lost = 0;
  for (;;) {
    await new Promise(r => setTimeout(r, 2000));
    let r;
    try { r = await request(`${target.url}/job?id=${encodeURIComponent(id)}&from=${from}`, { key: target.key, timeoutMs: 20000 }); lost = 0; }
    catch (e) { if (++lost > 30) throw new Error(`${target.machine} stopped answering while the job ran (${e.message})`); continue; }
    if (r.status !== 200) throw new Error(`${target.machine}: job status failed: ${r.json?.error || r.text.slice(0, 160)}`);
    j = r.json; out += j.out || ''; from = j.next;
    if (j.done) break;
  }
  for (const rel of pull) {
    const r = await request(`${target.url}/file?repo=${encodeURIComponent(sync.repo)}&rel=${encodeURIComponent(rel)}`, { key: target.key, timeoutMs: 120000 });
    if (r.status !== 200 || !r.json?.data) { log(`fleet: could not pull ${rel}: ${r.json?.error || 'HTTP ' + r.status}`); continue; }
    const dest = path.resolve(root, rel);
    if (!dest.startsWith(path.resolve(root) + path.sep)) { log(`fleet: refused to pull ${rel} (outside the repo)`); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(r.json.data, 'base64'));
    log(`fleet: pulled ${rel}`);
  }
  return { code: j.code, out, machine: target.machine, seconds: (Date.now() - t0) / 1000, changed: j.changed || [], sync, error: j.error };
}

// ---------- worker activity (written by the worker, read by the idle watcher on the same PC) ----------
export const workerStateFile = home => path.join(home, 'state', 'worker.json');
export function workerBusy(home, t = Date.now()) {
  try {
    const w = JSON.parse(fs.readFileSync(workerStateFile(home), 'utf8'));
    if (!w || t - (w.at || 0) > 120000) return 0; // stale: worker gone
    return (w.inflight || 0) + (w.jobs || 0);
  } catch { return 0; }
}
