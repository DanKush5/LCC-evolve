// lc VM broker: the ONLY program on this PC that may manage Hyper-V.
//
// Why: the normal user (and so Claude and lc) is NOT in "Hyper-V Administrators"; Windows itself refuses its
// Hyper-V calls. Only the dedicated local account `lcvmsvc` is, and it runs just this broker, installed by an
// administrator into C:\ProgramData\lc-vmbroker\app (read-only for everyone else) by vm/broker/install-broker.ps1.
// Clients talk to it over loopback HTTP with a token that is renewed at every start and readable only by the
// client user. They can ask for a FIXED set of operations; every VM is created by ops.ps1 with hard-coded
// isolation (no network adapter, GPU, assigned device, extra disk, DVD or COM pipe; fixed CPU/RAM caps from this
// broker's own protected config) and re-checked after every lifecycle step and by a periodic watchdog.
// Files never move by host path: the client streams bytes in and out, so the broker never reads or writes a
// location the client chose on the host.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cpuPlan, admit, vmName } from '../vm.mjs';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BROKER_DEFAULTS = {
  cpuShare: 0.2, memoryMB: 6144, memoryDynamic: true, memoryMinMB: 1024, memoryStartupMB: 2048, maxTotalShare: 0.6, maxVms: 6, ramReserveMB: 6144, maxHostCpuLoad: 85,
  vmRoot: 'C:/lc-vms', checkpoint: 'clean', guestDir: 'C:/lc', secureBoot: false,
  execTimeoutSec: 600, maxUploadMB: 8192, maxConcurrent: 6, watchdogMin: 10, watchSec: 5,
  // Phase 2 (adaptive admission). "nominal" (default) = every running VM counts as cpuShare; "measured" = the measured CPU of the
  // running lc VMs counts, and the per-VM CPU limit is re-balanced on every start/stop (see admitMeasured / rebalancePlan).
  admission: 'nominal', vmStartEstimate: 0.05, minVmShare: 0.1,
};

// ---------- adaptive admission (pure; no I/O, so it is unit-tested with fake meters) ----------
// Measured host share of the running lc VMs: vCPUs x measured usage (5-min Hyper-V metering average when the host gives it,
// else the instantaneous reading; a VM with no reading counts at its configured limit, the conservative choice).
export function measuredShare(host) {
  const L = host.logicalCpus || 1;
  return (host.vms || []).filter(v => v.state === 'Running').reduce((a, v) => {
    const use = v.cpuAvg5 ?? v.cpuUsage;
    return a + (use == null ? (v.count * v.limit) / 100 / L : (v.count * Math.min(100, Math.max(0, use))) / 100 / L);
  }, 0);
}
// Dynamic per-VM host share: the total budget split over the running VMs, never below minVmShare.
export const dynamicShare = (maxTotalShare, running, minVmShare = 0.1) => Math.max(minVmShare, maxTotalShare / Math.max(1, running));
// May a VM start now? Same reasons list as vm.mjs admit(), but CPU is judged by what the VMs actually use.
export function admitMeasured(host, o) {
  const reasons = [];
  if (!host.hyperv?.available) reasons.push(`Hyper-V not usable: ${host.hyperv?.reason || 'unknown'}`);
  const L = host.logicalCpus || 1;
  const running = (host.vms || []).filter(v => v.state === 'Running').length;
  const est = o.vmStartEstimate ?? 0.05, minShare = o.minVmShare ?? 0.1;
  const used = measuredShare(host);
  if (used + est > o.maxTotalShare + 1e-9) reasons.push(`CPU budget: running lc VMs measurably use ${(used * 100).toFixed(0)}% of the host, +${(est * 100).toFixed(0)}% for a new one would exceed ${(o.maxTotalShare * 100).toFixed(0)}%`);
  if ((running + 1) * minShare > o.maxTotalShare + 1e-9) reasons.push(`${running + 1} running VMs would each get less than the ${(minShare * 100).toFixed(0)}% floor of the ${(o.maxTotalShare * 100).toFixed(0)}% budget`);
  if ((host.cpuLoadPct || 0) > o.maxHostCpuLoad) reasons.push(`host CPU busy (${host.cpuLoadPct}% > ${o.maxHostCpuLoad}%)`);
  const need = o.memoryDynamic ? (o.memoryStartupMB || 2048) : o.memoryMB;
  if ((host.freeMB || 0) < need + o.ramReserveMB) reasons.push(`RAM: ${host.freeMB} MB free < ${need} MB for the VM + ${o.ramReserveMB} MB reserve`);
  const share = dynamicShare(o.maxTotalShare, running + 1, minShare);
  return { ok: !reasons.length, reasons, cpu: { ...cpuPlan(L, share), mode: 'measured' }, memoryMB: o.memoryMB };
}
// How many more VMs would be admitted right now (the lc pool reads this instead of trial and error).
export function headroom(host, o) {
  const L = host.logicalCpus || 1, running = (host.vms || []).filter(v => v.state === 'Running').length;
  const measured = o.admission === 'measured';
  const used = measured ? measuredShare(host) : (host.vms || []).filter(v => v.state === 'Running').reduce((a, v) => a + (v.share || 0), 0);
  const per = measured ? (o.vmStartEstimate ?? 0.05) : cpuPlan(L, o.cpuShare).hostShare;
  const need = o.memoryDynamic ? (o.memoryStartupMB || 2048) : o.memoryMB;
  const byCpu = Math.floor((o.maxTotalShare - used + 1e-9) / per);
  const byFloor = measured ? Math.floor(o.maxTotalShare / (o.minVmShare ?? 0.1) + 1e-9) - running : Infinity;
  const byRam = Math.floor(((host.freeMB || 0) - o.ramReserveMB) / need);
  const byCount = o.maxVms - (host.vms || []).length;
  const vmsThatFit = Math.max(0, Math.min(byCpu, byFloor, byRam, (host.cpuLoadPct || 0) > o.maxHostCpuLoad ? 0 : Infinity));
  return { mode: measured ? 'measured' : 'nominal', measuredShare: +used.toFixed(3), runningVms: running, vmsThatFit, canCreate: Math.min(vmsThatFit, Math.max(0, byCount)) };
}
// The CPU limits to set on the VMs that will be running: each gets dynamicShare of the budget, as a % of its own vCPUs
// (host share = count x limit% / logicalCpus), 1..100. The sum of host shares never exceeds maxTotalShare (nominal mode: not used).
export function rebalancePlan(vms, logicalCpus, o) {
  const share = dynamicShare(o.maxTotalShare, vms.length, o.minVmShare ?? 0.1);
  return vms.map(v => { const limit = Math.max(1, Math.min(100, Math.floor((share * logicalCpus / Math.max(1, v.count)) * 100))); return { name: v.name, limit, hostShare: (v.count * limit) / 100 / logicalCpus }; });
}
const PS = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const OPS = new Set(['create', 'start', 'stop', 'reset', 'snapshot', 'destroy', 'exec', 'stopall', 'verify', 'rebalance']);

// ---------- validation (pure) ----------
export function checkName(n) {
  const v = vmName(n); // throws on bad input; adds lc- prefix
  if (v === 'lc-base-build') throw new Error('reserved name');
  return v;
}
export function checkGuestPath(g) {
  const s = String(g || '');
  if (!/^[A-Za-z]:[\\/]/.test(s) || s.length > 400 || /[\0\r\n]/.test(s)) throw new Error(`guest path must be an absolute Windows path inside the VM (got ${s.slice(0, 80)})`);
  return s;
}
// An ISO for the base build must be a real file inside <vmRoot>/iso (no links pointing elsewhere).
export function checkIso(iso, isoDir) {
  const abs = path.resolve(String(iso || ''));
  if (!/\.iso$/i.test(abs)) throw new Error('not an .iso file');
  let real, dir;
  try { real = fs.realpathSync(abs); dir = fs.realpathSync(isoDir); } catch { throw new Error(`ISO not found: ${abs}`); }
  if (!real.toLowerCase().startsWith(dir.toLowerCase() + path.sep)) throw new Error(`the ISO must be in ${isoDir} (copy it there first)`);
  if (fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(real).isFile()) throw new Error('the ISO must be a regular file');
  return real;
}
export function resolveCfg(root, over = {}) {
  const c = { ...BROKER_DEFAULTS, ...over };
  c.vmRoot = path.resolve(c.vmRoot);
  c.baseVhdx = path.join(c.vmRoot, 'base', 'win-base.vhdx');
  c.isoDir = path.join(c.vmRoot, 'iso');
  c.credPath = path.join(root, 'data', 'vm-cred.xml');
  return c;
}

// ---------- PowerShell runner ----------
export function psRunner(opsFile) {
  return (input, timeoutMs = 3600e3) => new Promise(resolve => {
    const p = spawn(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', opsFile], { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; if (out.length > 4e6) out = out.slice(-2e6); });
    p.stderr.on('data', d => { err += d; if (err.length > 1e6) err = err.slice(-5e5); });
    const t = setTimeout(() => { p.kill(); err += `\nkilled after ${timeoutMs} ms`; }, timeoutMs);
    p.on('close', code => { clearTimeout(t); resolve({ ok: code === 0, out: out.trim(), err: err.trim() }); });
    p.stdin.end(JSON.stringify(input));
  });
}

// ---------- broker ----------
export function createBroker({ root, cfg: over = {}, runOps, runBase, logicalCpus = null } = {}) {
  const cfg = resolveCfg(root, over);
  const dirs = { data: path.join(root, 'data'), work: path.join(root, 'work'), log: path.join(root, 'log'), client: path.join(root, 'client') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  runOps = runOps || psRunner(path.join(APP_DIR, 'ops.ps1'));
  const token = crypto.randomBytes(32).toString('hex');
  const audit = (o) => { try { fs.appendFileSync(path.join(dirs.log, 'audit.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n'); } catch {} };
  const base = { state: 'idle', started: null, exit: null };
  let lifecycleLock = Promise.resolve();
  const serial = fn => { const r = lifecycleLock.then(fn, fn); lifecycleLock = r.catch(() => {}); return r; };
  let active = 0; const waiters = [];
  const slot = async fn => {
    if (active >= cfg.maxConcurrent) await new Promise(r => waiters.push(r));
    active++;
    try { return await fn(); } finally { active--; const w = waiters.shift(); if (w) w(); }
  };

  let cpuCache = logicalCpus;
  // 5-minute rolling average of each VM's CPU usage from the status samples (the sampler in main calls status() every 30 s)
  const samples = new Map();
  const sampleCpu = vms => { const t = Date.now(); for (const v of [].concat(vms || []).filter(Boolean)) { if (v.cpuUsage == null) continue; const a = (samples.get(v.name) || []).filter(x => t - x.t < 300e3); a.push({ t, u: v.cpuUsage }); samples.set(v.name, a); } };
  const avg5 = n => { const a = samples.get(n) || []; return a.length ? a.reduce((x, y) => x + y.u, 0) / a.length : undefined; };
  const measuredMode = () => cfg.admission === 'measured';
  const opsCfg = () => { const cpu = cpuPlan(cpuCache || 12, cfg.cpuShare); return { admission: cfg.admission, maxTotalShare: cfg.maxTotalShare, minVmShare: cfg.minVmShare, vmRoot: cfg.vmRoot, baseVhdx: cfg.baseVhdx, credPath: cfg.credPath, checkpoint: cfg.checkpoint, guestDir: cfg.guestDir, memoryMB: cfg.memoryMB, memoryDynamic: !!cfg.memoryDynamic, memoryMinMB: cfg.memoryMinMB, memoryStartupMB: cfg.memoryStartupMB, secureBoot: cfg.secureBoot, cpuCount: cpu.count, cpuLimit: cpu.limit }; };
  const ops = (o, timeoutMs) => slot(() => runOps({ ...o, cfg: { ...opsCfg(), ...(o.startLimit != null ? { startLimit: o.startLimit } : {}) } }, timeoutMs));

  async function status() {
    const r = await ops({ op: 'status' }, 120e3);
    let j; try { j = JSON.parse(r.out); } catch { return { error: r.err || r.out || 'status failed' }; }
    cpuCache = j.logicalCpus || cpuCache;
    sampleCpu(j.vms);
    const vms = [].concat(j.vms || []).filter(Boolean).map(v => ({ ...v, cpuAvg5: avg5(v.name), violations: [].concat(v.violations || []), share: (v.count * v.limit) / 100 / (j.logicalCpus || 1) }));
    let reason = '';
    if (!j.hyperv) reason = 'Hyper-V is not enabled (run vm/broker/install-broker.ps1 as administrator, then reboot)';
    else if (j.err) reason = j.err;
    const host = { logicalCpus: j.logicalCpus, cpuLoadPct: j.cpuLoadPct, freeMB: j.freeMB, totalMB: j.totalMB, vms, hyperv: { available: !reason, reason } };
    const a = measuredMode() ? admitMeasured(host, cfg) : admit(host, cfg);
    if (vms.length >= cfg.maxVms) { a.ok = false; a.reasons.push(`${vms.length} lc VMs exist (max ${cfg.maxVms}): destroy one first`); }
    if (!j.baseExists) { a.ok = false; a.reasons.push('no base image yet (lc vm base --iso <file in ' + cfg.isoDir + '>)'); }
    return { ...host, admission: a, baseExists: j.baseExists, credExists: j.credExists, enhancedSession: j.enhancedSession, switches: [].concat(j.switches || []), base: { ...base }, limits: { cpuShare: cfg.cpuShare, memoryMB: cfg.memoryMB, maxTotalShare: cfg.maxTotalShare, maxVms: cfg.maxVms, admission: cfg.admission, minVmShare: cfg.minVmShare }, headroom: headroom(host, cfg) };
  }

  async function op(b) {
    const kind = String(b.op || '');
    if (!OPS.has(kind)) throw Object.assign(new Error(`unknown op ${kind}`), { code: 400 });
    if (kind === 'stopall') {
      const r = await ops({ op: 'running' }, 120e3);
      const names = (r.out || '').split(/\s+/).filter(Boolean);
      const done = [];
      for (const n of names) { const x = await ops({ op: 'stop', name: n }, 300e3); done.push(x.ok ? `turned off ${n}` : `could not stop ${n}: ${x.err}`); }
      return { ok: true, out: done.join('\n'), names };
    }
    if (kind === 'verify') return ops({ op: 'verify' }, 600e3);
    if (kind === 'rebalance') { // client-callable but harmless: it only re-applies the computed limits; { dry: true } prints the plan
      if (!measuredMode()) return { ok: true, out: 'admission is nominal: per-VM limits are fixed, nothing to rebalance' };
      return ops({ op: 'rebalance', dry: !!b.dry, include: b.include ? checkName(b.include) : undefined }, 300e3);
    }
    const name = checkName(b.name);
    if (kind === 'create' || kind === 'start' || kind === 'reset') {
      return serial(async () => {
        const s = await status();
        if (s.error) return { ok: false, err: s.error };
        // reset of a running VM needs no admission; reset of a stopped one starts it, so it counts like start
        if (kind === 'reset' && s.vms.some(v => v.name === name && v.state === 'Running')) return ops({ op: kind, name }, 600e3);
        if (kind !== 'create') s.admission.reasons = s.admission.reasons.filter(r => !/lc VMs exist/.test(r));
        if (s.admission.reasons.length) return { ok: false, refused: true, err: 'refused: ' + s.admission.reasons.join('; ') };
        // measured mode: shrink the running VMs' limits to the N+1 share BEFORE the new one starts (the sum stays under the budget at every moment)
        if (measuredMode()) await ops({ op: 'rebalance', include: name }, 300e3);
        const startLimit = measuredMode() && kind === 'create' ? rebalancePlan([...s.vms.filter(v => v.state === 'Running'), { name, count: cpuPlan(cpuCache || 12, cfg.cpuShare).count }], cpuCache || 12, cfg).at(-1).limit : undefined;
        const r = await ops({ op: kind, name, startLimit }, 900e3);
        if (measuredMode() && r.ok) await ops({ op: 'rebalance' }, 300e3);
        return r;
      });
    }
    if (kind === 'exec') {
      const command = String(b.command || '');
      if (!command || command.length > 100000) throw Object.assign(new Error('command missing or too long'), { code: 400 });
      const t = Math.max(5, Math.min(+b.timeoutSec || cfg.execTimeoutSec, cfg.execTimeoutSec));
      return ops({ op: 'exec', name, command, timeoutSec: t }, (t + 90) * 1000);
    }
    const r = await ops({ op: kind, name }, kind === 'destroy' || kind === 'reset' ? 600e3 : 300e3);
    if (measuredMode() && r.ok && (kind === 'stop' || kind === 'destroy')) await ops({ op: 'rebalance' }, 300e3); // freed budget goes back to the others
    return r;
  }

  function startBase(iso) {
    if (base.state === 'running') throw Object.assign(new Error('a base build is already running'), { code: 409 });
    if (fs.existsSync(cfg.baseVhdx)) throw Object.assign(new Error('a base image exists; delete it first (lc vm base --delete, needs all lc VMs destroyed)'), { code: 409 });
    const real = checkIso(iso, cfg.isoDir);
    fs.mkdirSync(path.dirname(cfg.baseVhdx), { recursive: true });
    const logFile = path.join(dirs.log, 'base-build.log');
    fs.writeFileSync(logFile, `${new Date().toISOString()} base build from ${real}\n`);
    Object.assign(base, { state: 'running', started: new Date().toISOString(), exit: null });
    const done = code => { Object.assign(base, { state: code === 0 ? 'done' : 'failed', exit: code }); audit({ op: 'base-done', ok: code === 0 }); };
    if (runBase) { Promise.resolve(runBase(real, cfg, logFile)).then(done, () => done(1)); return; }
    const p = spawn(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(APP_DIR, '..', 'vm-base.ps1'), '-Iso', real, '-OutVhdx', cfg.baseVhdx, '-CredPath', cfg.credPath], { windowsHide: true });
    const sink = d => { try { fs.appendFileSync(logFile, d); } catch {} };
    p.stdout.on('data', sink); p.stderr.on('data', sink);
    p.on('close', done);
  }

  // ---------- HTTP ----------
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const readJson = req => new Promise((resolve, reject) => {
    let s = ''; req.setEncoding('utf8');
    req.on('data', d => { s += d; if (s.length > 1e6) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(Object.assign(new Error('bad JSON'), { code: 400 })); } });
  });
  const tokenOk = t => { const a = Buffer.from(String(t || '')), b = Buffer.from(token); return a.length === b.length && crypto.timingSafeEqual(a, b); };

  async function handle(req, res, port) {
    // Only lc on this machine: loopback Host header (no DNS rebinding), no browser-originated requests, token.
    const host = String(req.headers.host || '');
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { ok: false, err: 'bad host' });
    // (Browsers always send Origin or Sec-Fetch-Site on such requests, and the custom token header forces a CORS
    // preflight that is never answered. Node's fetch sends Sec-Fetch-Mode, so that one is not a browser signal.)
    if (req.headers.origin || req.headers['sec-fetch-site']) return send(res, 403, { ok: false, err: 'browser requests are refused' });
    if (!tokenOk(req.headers['x-lc-token'])) return send(res, 401, { ok: false, err: 'bad token' });
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === 'GET /status') return send(res, 200, await status());
      if (route === 'POST /op') {
        const b = await readJson(req);
        const r = await op(b);
        audit({ op: b.op, name: b.name, cmd: b.command ? String(b.command).slice(0, 300) : undefined, ok: r.ok, err: r.ok ? undefined : String(r.err || '').slice(0, 300) });
        return send(res, r.refused ? 409 : 200, r);
      }
      if (route === 'PUT /copyin') {
        const name = checkName(url.searchParams.get('name')), guest = checkGuestPath(url.searchParams.get('guest'));
        const dir = path.join(dirs.work, crypto.randomUUID()); fs.mkdirSync(dir);
        const file = path.join(dir, path.win32.basename(guest).replace(/[^\w.@+-]/g, '_') || 'file');
        try {
          await new Promise((resolve, reject) => {
            const ws = fs.createWriteStream(file); let n = 0;
            req.on('data', d => { n += d.length; if (n > cfg.maxUploadMB * 1048576) { reject(Object.assign(new Error('upload too large'), { code: 413 })); req.destroy(); ws.destroy(); } });
            req.pipe(ws); ws.on('finish', resolve); ws.on('error', reject); req.on('error', reject);
          });
          const r = await ops({ op: 'copyin', name, hostPath: file, guestPath: guest }, 1800e3);
          audit({ op: 'copyin', name, guest, ok: r.ok });
          return send(res, 200, r);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      }
      if (route === 'POST /copyout') {
        const b = await readJson(req);
        const name = checkName(b.name), guest = checkGuestPath(b.guestPath);
        const dir = path.join(dirs.work, crypto.randomUUID()); fs.mkdirSync(dir);
        const file = path.join(dir, 'out.bin');
        const r = await ops({ op: 'copyout', name, guestPath: guest, hostPath: file }, 1800e3);
        audit({ op: 'copyout', name, guest, ok: r.ok });
        if (!r.ok || !fs.existsSync(file)) { fs.rmSync(dir, { recursive: true, force: true }); return send(res, 500, { ok: false, err: r.err || 'copy failed' }); }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-lc-kind': /ZIP/.test(r.out) ? 'zip' : 'file', 'content-length': fs.statSync(file).size });
        const rs = fs.createReadStream(file);
        rs.pipe(res);
        return new Promise(resolve => { const end = () => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); }; rs.on('close', end); res.on('close', () => rs.destroy()); });
      }
      if (route === 'POST /base') { const b = await readJson(req); startBase(b.iso); audit({ op: 'base', iso: String(b.iso).slice(0, 200), ok: true }); return send(res, 200, { ok: true, out: 'base build started (15-40 min): lc vm base --log' }); }
      if (route === 'GET /base') {
        let tail = ''; try { tail = fs.readFileSync(path.join(dirs.log, 'base-build.log'), 'utf8').split('\n').slice(-40).join('\n'); } catch {}
        return send(res, 200, { ok: true, ...base, log: tail });
      }
      if (route === 'POST /base-delete') {
        const s = await status();
        if (s.vms?.length) return send(res, 409, { ok: false, err: `destroy all lc VMs first (${s.vms.map(v => v.name).join(', ')})` });
        if (base.state === 'running') return send(res, 409, { ok: false, err: 'a base build is running' });
        for (const f of [cfg.baseVhdx, cfg.credPath]) if (fs.existsSync(f)) { fs.chmodSync(f, 0o666); fs.rmSync(f, { force: true }); }
        fs.rmSync(path.join(path.dirname(cfg.baseVhdx), 'build'), { recursive: true, force: true });
        audit({ op: 'base-delete', ok: true });
        return send(res, 200, { ok: true, out: 'base image and VM login deleted' });
      }
      return send(res, 404, { ok: false, err: `unknown route ${route}` });
    } catch (e) {
      return send(res, e.code >= 400 && e.code < 600 ? e.code : 400, { ok: false, err: String(e.message || e) });
    }
  }

  function listen(port = 0) {
    const server = http.createServer((req, res) => { handle(req, res, server.address().port).catch(e => { try { send(res, 500, { ok: false, err: String(e.message || e) }); } catch {} }); });
    // long keep-alive: clients pause between calls (zipping, model turns); a short one races with connection reuse
    server.requestTimeout = 0; server.keepAliveTimeout = 120000; server.headersTimeout = 125000;
    return new Promise(resolve => server.listen(port, '127.0.0.1', () => {
      const ep = path.join(dirs.client, 'endpoint.json'), tmp = ep + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ port: server.address().port, token, pid: process.pid, started: new Date().toISOString() }));
      fs.renameSync(tmp, ep);
      resolve(server);
    }));
  }
  // Fast watchdog: one long-lived PowerShell that checks every running lc VM every cfg.watchSec seconds
  // (ops.ps1 'watch'); revived 5 s after it exits. Findings go to the audit log.
  function startWatcher(spawnFn = spawn) {
    let stopped = false, child = null;
    const run = () => {
      if (stopped) return;
      child = spawnFn(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(APP_DIR, 'ops.ps1')], { windowsHide: true });
      let buf = '';
      child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) audit({ op: 'watch', ok: !/VIOLATION|ERROR/.test(line), out: line.slice(0, 1000) }); } });
      child.stderr.on('data', d => audit({ op: 'watch', ok: false, err: String(d).slice(0, 500) }));
      child.on('close', code => { if (!stopped) { audit({ op: 'watch-restart', ok: false, code }); setTimeout(run, 5000); } });
      child.stdin.end(JSON.stringify({ op: 'watch', intervalSec: cfg.watchSec, cfg: opsCfg() }));
    };
    run();
    return { stop: () => { stopped = true; try { child?.kill(); } catch {} } };
  }
  return { cfg, token, listen, handle, op, status, ops, audit, dirs, startWatcher };
}

// ---------- main (only when run directly, i.e. by the scheduled task as lcvmsvc) ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(APP_DIR, '..', '..');
  let over = {};
  try { over = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8')); } catch {}
  const b = createBroker({ root, cfg: over });
  const server = await b.listen(0);
  b.audit({ op: 'start', ok: true, port: server.address().port, user: process.env.USERNAME });
  b.ops({ op: 'hostfix' }, 120e3).then(r => { if (r.out) b.audit({ op: 'hostfix', ok: r.ok, out: r.out }); });
  // status first so the CPU plan (vCPU count/cap) the watcher enforces matches this host
  await b.status().catch(() => {});
  b.startWatcher();
  if (b.cfg.admission === 'measured') setInterval(() => { b.status().catch(() => {}); }, 30e3); // feeds the 5-minute CPU average
  // slower full sweep that also covers stopped VMs
  setInterval(() => { b.ops({ op: 'verify' }, 600e3).then(r => { if (r.out || !r.ok) b.audit({ op: 'watchdog', ok: r.ok, out: (r.out || r.err || '').slice(0, 1000) }); }); }, b.cfg.watchdogMin * 60e3);
}
