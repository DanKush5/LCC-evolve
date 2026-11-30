// lc worker: the daemon a GPU/CPU PC runs so the orchestrator (the PC with Claude and the repo) can use it
// (FLEET.md). One HTTP port, one shared key (secrets/fleet-key.txt). It:
//   - proxies model requests to THIS PC's llama-server (which stays bound to 127.0.0.1) and starts it on demand;
//   - runs CPU jobs (tests, builds, sims) in a synced copy of the orchestrator's repo, at below-normal priority;
//   - can be paused: `lc worker pause` (finish current work, take nothing new), `lc worker stop` (now: model and
//     jobs killed, VRAM freed at once), `lc worker resume`; desktop shortcuts call these. Optional auto-pause when
//     another program (a game) uses the GPU's 3D engine, auto-resume a few minutes after it exits.
// Security: every request needs the key; llama-server is never exposed; job commands must match worker.jobs.allow
// and contain no shell chaining; synced paths are checked to stay inside the workspace. A holder of the key can
// still run repo code here (npm scripts run arbitrary code) - so bind to the LAN/Tailscale address, allow only the
// orchestrator in the firewall, and keep the key file private (FLEET.md "Security").
import './nowindow.mjs'; // hidden child windows + this node on PATH for job commands (node/npm by name)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { resolveConfig } from './config.mjs';
import { identity } from './fleet-identity.mjs';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createHostSampler } from './host-samples.mjs';
import { decodeTpsFromLog, totalDecodeTpsFromLog, tailFile } from './monitor-probes.mjs';
import { beginWork, savedSettings, localPolicy, serviceStatus, withFleetLimit } from './availability.mjs';
import * as fleet from './fleet.mjs';

export const WORKER_DEFAULTS = {
  host: '0.0.0.0', port: fleet.DEFAULT_PORT, name: '', keyFile: 'secrets/fleet-key.txt',
  model: true,                                   // serve this PC's model (false: jobs only)
  jobs: {
    enabled: true, max: 2, workspaces: 'fleet-ws', priority: 'below-normal', npmCi: true, keepLogs: 30,
    allow: ['^npm (run|test|ci|exec)\\b', '^npx (tsc|vite|vitest|tsx|playwright)\\b', '^node\\s', '^pnpm (run|test)\\b', '^yarn (run|test)\\b'],
    ignoreDirs: ['node_modules', '.git', '.lc', 'dist', 'build', 'coverage', '.vite'],
  },
  autoPause: { enabled: false, gpu3dPct: 25, samples: 2, pollSec: 20, resumeAfterMin: 3,
    exclude: ['dwm', 'explorer', 'llama-server', 'node', 'chrome', 'msedge', 'firefox', 'Discord', 'steamwebhelper', 'Code', 'WindowsTerminal', 'ShellExperienceHost', 'SearchHost', 'StartMenuExperienceHost', 'TextInputHost', 'Widgets', 'vmmem', 'vmwp', 'Taskmgr', 'obs64', 'nvcontainer', 'NVIDIA Overlay', 'RadeonSoftware', 'AMDRSServ'] },
};
export function workerOpts(cfg) {
  const w = cfg?.worker || {};
  return { ...WORKER_DEFAULTS, ...w, name: w.name || os.hostname(), jobs: { ...WORKER_DEFAULTS.jobs, ...(w.jobs || {}) }, autoPause: { ...WORKER_DEFAULTS.autoPause, ...(w.autoPause || {}) } };
}
const pauseFile = home => path.join(home, 'state', 'worker-pause.json');
export const blockFile = home => path.join(home, 'state', 'fleet-access-blocked');
export const isBlocked = home => fs.existsSync(blockFile(home));
export function readPause(home) { try { const p = JSON.parse(fs.readFileSync(pauseFile(home), 'utf8')); return p && p.mode ? p : null; } catch { return null; } }
export function setPause(home, p) {
  fs.mkdirSync(path.dirname(pauseFile(home)), { recursive: true });
  if (p) {
    const tmp = pauseFile(home) + '.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ ...p, at: new Date().toISOString() }));
    fs.renameSync(tmp, pauseFile(home));
  } else fs.rmSync(pauseFile(home), { force: true });
}

// ---------- pure checks (exported for tests) ----------
export function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 400 || rel.includes('\0')) return null;
  const r = rel.replace(/\\/g, '/');
  if (r.startsWith('/') || /^[a-zA-Z]:/.test(r) || r.includes(':')) return null;
  const segs = r.split('/');
  if (segs.some(s => s === '..' || s === '.' || s === '' || s.toLowerCase() === '.git')) return null;
  return segs.join('/');
}
export function inside(dir, rel) {
  const s = safeRel(rel);
  if (!s) return null;
  const full = path.resolve(dir, s);
  return full.startsWith(path.resolve(dir) + path.sep) ? full : null;
}
export const validRepo = r => typeof r === 'string' && /^[\w.-]{1,80}$/.test(r) && !/^\.+$/.test(r);
export function jobAllowed(cmd, allow) {
  if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 2000) return 'empty or too long';
  // cmd.exe semantics: every " toggles quoting (no backslash escapes), and & | < > inside quotes are literal.
  // Unbalanced quotes are refused; the rest is checked with the quoted spans removed.
  if ((cmd.match(/"/g) || []).length % 2) return 'unbalanced double quotes';
  if (/[\r\n]/.test(cmd) || /[&|;<>`^%]|\$\(/.test(cmd.replace(/"[^"]*"/g, '""'))) return 'shell chaining, pipes and redirection are not allowed (run one command; lc captures the output)';
  if (!allow.some(a => new RegExp(a).test(cmd.trim()))) return `command not in worker.jobs.allow (${allow.join(' | ')})`;
  return null;
}
export function keyOk(header, key) {
  if (!key || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const a = crypto.createHash('sha256').update(header.slice(7)).digest(), b = crypto.createHash('sha256').update(key).digest();
  return crypto.timingSafeEqual(a, b);
}
// GPU 3D-engine use per process from `typeperf`-style samples: [{ pid, name, pct }] -> the busiest non-excluded one
export function gameCandidate(samples, { gpu3dPct, exclude }) {
  const ex = new Set(exclude.map(x => x.toLowerCase()));
  const per = new Map();
  for (const s of samples) { if (!s.name || ex.has(String(s.name).toLowerCase())) continue; const k = s.pid; per.set(k, { pid: s.pid, name: s.name, pct: (per.get(k)?.pct || 0) + s.pct }); }
  const top = [...per.values()].sort((a, b) => b.pct - a.pct)[0];
  return top && top.pct >= gpu3dPct ? top : null;
}

// ---------- the daemon ----------
// deps (from lc.mjs): { startServer(cfg, quiet), stopServer(cfg), isUp(cfg), serverActivity(cfg), ensureWatcher(cfg) }
export async function runWorker(cfg, home, deps, { log = m => console.log(`${new Date().toISOString()} ${m}`) } = {}) {
  const o = workerOpts(cfg);
  const startupSettings = savedSettings(home);
  const hostSamples = deps.hostSamples || createHostSampler();
  const key = fleet.readKey(home, { worker: o });
  if (key.length < 32) { log(`no fleet key: create one on the orchestrator (lc fleet key) and copy ${o.keyFile} to this PC`); return 1; }
  const wsRoot = path.resolve(home, o.jobs.workspaces);
  const jobs = new Map(); let inflight = 0, lastActiveAt = 0, starting = null, applied = 'none';
  const pidF = path.join(home, 'state', 'worker.pid');
  fs.mkdirSync(path.dirname(pidF), { recursive: true });
  try { const p = +fs.readFileSync(pidF, 'utf8'); if (p && p !== process.pid) { try { process.kill(p, 0); log(`worker already running (pid ${p})`); return 0; } catch {} } } catch {}
  fs.writeFileSync(pidF, String(process.pid));
  const running = () => [...jobs.values()].filter(j => !j.done).length;
  const writeAct = () => { try { fs.writeFileSync(fleet.workerStateFile(home), JSON.stringify({ pid: process.pid, at: Date.now(), inflight, jobs: running(), lastActiveAt })); } catch {} };
  const touch = () => { lastActiveAt = Date.now(); writeAct(); };

  // ----- pause enforcement (pause file written by lc worker pause/stop/resume, or by auto-pause) -----
  const killTree = pid => { try { if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' }); else process.kill(-pid); } catch {} };
  const enforce = async () => {
    const saved = readPause(home);
    const p = isBlocked(home) && saved?.mode !== 'blocked' ? { mode: 'blocked', at: 'revoked' } : saved;
    const sig = p ? `${p.mode}@${p.at}` : 'none';
    if (sig === applied) return;

    applied = sig;
    if (!p) { log('resumed: taking model requests and jobs again'); return; }
    log(`paused (${p.mode}${p.reason ? ': ' + p.reason : ''})`);
    if (['now','game','day','blocked'].includes(p.mode) && o.model && await deps.isUp(cfg)) {
      if (isBlocked(home) || readPause(home)?.at === p.at) {
        await deps.stopServer(cfg);
        log('model stopped (VRAM freed)');
      }
    }
    if (['now','blocked'].includes(p.mode)) for (const j of jobs.values()) if (!j.done) { j.killed = 'stopped by lc worker stop'; killTree(j.pid); }
    try {
      const current = readPause(home);
      if (current?.at === p.at && current.mode === p.mode) {
        const tmp = pauseFile(home) + '.' + process.pid;
        fs.writeFileSync(tmp, JSON.stringify({ ...p, applied:true }));
        fs.renameSync(tmp,pauseFile(home));
      }
    } catch {}
  };

  // ----- model proxy -----
  const ensureModel = async (admitted = false) => {
    if (isBlocked(home) || readPause(home)) return false;
    if (await deps.isUp(cfg)) return true;
    if (isBlocked(home) || readPause(home)) return false;
    if (cfg.home && !starting) {
      const updated = resolveConfig({home});
      cfg.server = updated.server;
      cfg.baseUrl = process.env.LC_BASE_URL || 'http://' + cfg.server.host + ':' + cfg.server.port;
    }
    if (!starting) starting = (async () => { log('model requested: starting llama-server'); return deps.startServer(cfg, true, admitted); })().finally(() => { starting = null; });
    const ready = await starting;
    if (isBlocked(home) || ['day','now','game','blocked'].includes(readPause(home)?.mode)) {
      if (ready) await deps.stopServer(cfg);
      return false;
    }
    return ready;
  };
  const proxy = (req, res, body) => new Promise(resolve => {
    const u = new URL(cfg.baseUrl + req.url);
    const up = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method,
      headers: { 'content-type': 'application/json', 'content-length': body.length, authorization: 'Bearer ' + cfg.apiKey } }, r => {
      res.writeHead(r.statusCode, { 'content-type': r.headers['content-type'] || 'application/json' });
      r.pipe(res); r.on('end', resolve); r.on('error', resolve);
    });
    up.setTimeout((cfg.requestTimeoutSec || 10800) * 1000, () => up.destroy(new Error('timeout')));
    up.on('error', e => { if (!res.headersSent) send(res, 502, { error: 'model server failed: ' + e.message }); else res.destroy(); resolve(); });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); }); // orchestrator gave up: free the slot
    up.end(body);
  });

  // ----- sync -----
  const recF = repo => path.join(wsRoot, repo + '.manifest.json');
  const readRec = repo => { try { return JSON.parse(fs.readFileSync(recF(repo), 'utf8')); } catch { return { files: {} }; } };
  const writeRec = (repo, r) => { fs.mkdirSync(wsRoot, { recursive: true }); fs.writeFileSync(recF(repo), JSON.stringify(r)); };
  const sha1 = b => crypto.createHash('sha1').update(b).digest('hex');

  // ----- jobs -----
  const runCmd = (cwd, cmd, j) => new Promise(resolve => {
    if (j.killed || isBlocked(home)) return resolve(1);
    const child = spawn(cmd, { cwd, shell: true, detached: process.platform !== 'win32', windowsHide: true, env: { ...process.env, LC_FLEET_JOB: '1' } });
    j.pid = child.pid;
    if (o.jobs.priority === 'below-normal') { try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {} }
    const add = d => { j.out += d.toString('utf8'); if (j.out.length > 32e6) j.out = j.out.slice(0, 4e6) + '\n[... output trimmed by lc worker ...]\n' + j.out.slice(-16e6); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const to = setTimeout(() => { j.killed = `timeout after ${j.timeoutSec}s`; killTree(child.pid); }, j.timeoutSec * 1000);
    child.on('close', code => { clearTimeout(to); resolve(code ?? 1); });
    child.on('error', e => { add(`\n[lc worker] ${e.message}\n`); });
  });
  const changedSince = (dir, t) => {
    const out = [], ign = new Set(o.jobs.ignoreDirs);
    const walk = (d, rel) => {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (out.length >= 300) return;
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (!ign.has(e.name)) walk(path.join(d, e.name), r); }
        else if (e.isFile()) { try { if (fs.statSync(path.join(d, e.name)).mtimeMs >= t) out.push(r); } catch {} }
      }
    };
    walk(dir, '');
    return out;
  };
  const prepLocks = new Map();
  const startJob = (repo, cmd, timeoutSec, lease) => {
    const id = crypto.randomBytes(8).toString('hex');
    const dir = path.join(wsRoot, repo);
    const j = { id, repo, cmd, out: '', done: false, code: null, startedAt: Date.now(), timeoutSec: Math.min(Math.max(+timeoutSec || 1800, 10), 6 * 3600), changed: [] };
    jobs.set(id, j); touch();
    (async () => {
      try {
        // npm ci when the lockfile changed since the last install here (each PC installs its own native modules)
        const lock = path.join(dir, 'package-lock.json');
        if (o.jobs.npmCi && fs.existsSync(lock)) {
          const prev = prepLocks.get(repo) || Promise.resolve();
          const mine = prev.then(async () => {
            const h = sha1(fs.readFileSync(lock)), stamp = path.join(wsRoot, repo + '.npm-ci');
            const old = fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8') : '';
            if (old !== h || !fs.existsSync(path.join(dir, 'node_modules'))) {
              j.out += `[lc worker] package-lock.json changed: npm ci\n`;
              const c = await runCmd(dir, 'npm ci --no-audit --no-fund', j);
              if (c !== 0) throw new Error(`npm ci failed (exit ${c})`);
              fs.writeFileSync(stamp, h);
              j.out += `[lc worker] npm ci done\n`;
            }
          });
          prepLocks.set(repo, mine.catch(() => {}));
          await mine;
        }
        const t = Date.now() - 1000;
        j.code = await runCmd(dir, cmd, j);
        if (j.killed) { j.out += `\n[lc worker] job killed: ${j.killed}\n`; j.code = j.code || 124; }
        // changed = touched since the job started AND (not synced, or content differs from the synced version).
        // A job that rewrote a synced file must get the orchestrator's version back next time.
        const rec = readRec(repo); let n = 0;
        j.changed = changedSince(dir, t).filter(r => {
          if (!rec.files[r]) return true;
          let h = ''; try { h = sha1(fs.readFileSync(path.join(dir, r))); } catch {}
          if (h === rec.files[r]) return false;
          delete rec.files[r]; n++; return true;
        });
        if (n) writeRec(repo, rec);
      } catch (e) { j.out += `\n[lc worker] ${e.message}\n`; j.code = j.code ?? 1; j.error = e.message; }
      j.done = true; j.endedAt = Date.now(); touch();
      await lease.end().catch(e => log('usage ledger: ' + e.message));
      try { const ld = path.join(wsRoot, '_logs'); fs.mkdirSync(ld, { recursive: true }); fs.writeFileSync(path.join(ld, `${new Date(j.startedAt).toISOString().replace(/[:.]/g, '-')}-${repo}.log`), `$ ${cmd}\nexit ${j.code}\n${j.out}`);
        const logs = fs.readdirSync(ld).sort(); for (const f of logs.slice(0, Math.max(0, logs.length - o.jobs.keepLogs))) fs.rmSync(path.join(ld, f), { force: true }); } catch {}
    })();
    return j;
  };

  // ----- HTTP -----
  const send = (res, code, obj) => { if (res.headersSent) return; const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length }); res.end(b); };
  const readBody = (req, max) => new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
  const localWorkerPower = () => fleet.workerPowerAllowed(cfg, home);
  let badAuth = 0, badAuthAt = 0;
  const server = o.tls ? https.createServer(identity(home,'worker')) : http.createServer();
  server.on('request', async (req, res) => {
    try {
      if (!keyOk(req.headers.authorization, key)) {
        if (Date.now() - badAuthAt > 60000) { badAuth = 0; badAuthAt = Date.now(); }
        if (++badAuth === 20) log(`20 requests with a wrong key in a minute from ${req.socket.remoteAddress}`);
        await new Promise(r => setTimeout(r, Math.min(5000, badAuth * 250)));
        return send(res, 401, { error: 'bad key' });
      }
      const removedRole = startupSettings.worker && !savedSettings(home).worker;
      if (isBlocked(home) || removedRole) return send(res, 403, { error: 'Fleet access revoked locally', revoked: true });
      const u = new URL(req.url, 'http://x');
      if (req.method === 'GET' && u.pathname === '/telemetry') {
        if (!u.searchParams.has('dashboard')) return send(res,200,hostSamples.read());
        const serverUp = o.model && await deps.isUp(cfg);
        const usage = serverUp && deps.serverActivity ? await deps.serverActivity(cfg) : null;
        let tps = null;
        try {
          const lf = path.join(home, 'logs', 'server.log');
          if (serverUp) { const tail = tailFile(lf, 128 * 1024); tps = Date.now() - fs.statSync(lf).mtimeMs > 20000 ? 0 : (totalDecodeTpsFromLog(tail) ?? decodeTpsFromLog(tail, 5)); }
        } catch {}
        const busy = usage?.busyCount ?? inflight;
        return send(res, 200, { ...hostSamples.read(), tps, queued: Math.max(0, inflight - busy), slots: busy, capacity: o.model ? usage?.capacity ?? cfg.server?.parallel ?? null : 0,
          serverUp, allowWake:fleet.workerWakeAllowed(cfg,home), model: o.model, paused: readPause(home)?.mode || null, canPowerOff: process.platform === 'win32' && localWorkerPower() });
      }
      const pause = readPause(home);
      const policy = localPolicy(cfg, home);
      const availability = serviceStatus(home, policy);
      if (req.method === 'GET' && u.pathname === '/status') {
        const configured = cfg.home ? resolveConfig({home}) : cfg;
        let model = { disabled: !o.model };
        if (o.model) {
          const up = await deps.isUp(cfg), act = up ? await deps.serverActivity(cfg) : null;
          model = { up, starting: !!starting, slots: act?.capacity ?? configured.server?.parallel, ctx: configured.server?.ctx, vision: !!cfg.server?.vision, busy: act?.busyCount ?? (act?.busy ? 1 : 0) };
        }
        return send(res, 200, { name: o.name, version: 1, allowWake:fleet.workerWakeAllowed(cfg,home), calibrated:configured.calibrationStatus, throughput:configured.calibrationReport?.bench?.genTps, paused: pause, availability, model, jobs: { enabled: o.jobs.enabled, running: running(), max: o.jobs.max, cpus: os.cpus().length, cpu: os.cpus()[0]?.model, freeMemGB: +(os.freemem() / 1073741824).toFixed(1) }, inflight, uptimeSec: Math.round(process.uptime()) });
      }
      if (req.method === 'POST' && u.pathname.startsWith('/v1/')) {
        if (!o.model) return send(res, 404, { error: 'this worker does not serve a model' });
        if (pause) return send(res, 503, { error: `worker paused (${pause.reason || pause.mode})` });
        const body = await readBody(req, 64 * 1048576);
        const reqLimit = req.headers['x-lc-active-minutes'];
        const lease = await beginWork(home, withFleetLimit(localPolicy(cfg, home), reqLimit == null ? 0 : Number(reqLimit)));
        if (lease.denied) return send(res, 503, { error: lease.denied.reason });
        if (isBlocked(home) || readPause(home)) { await lease.end(); return send(res, 503, { error: 'worker paused' }); }
        inflight++; touch();
        try {
          if (!(await ensureModel(true))) return send(res, 503, { error: 'model failed to start on ' + o.name });
          if (isBlocked(home) || readPause(home)?.mode === 'day') { deps.stopServer(cfg); return send(res, 503, { error: 'Worker paused locally' }); }
          await proxy(req, res, body);
        } finally { inflight--; touch(); await lease.end(); }
        return;
      }
      if (req.method === 'POST' && u.pathname === '/control/revoke') {
        fs.writeFileSync(blockFile(home),'blocked');
        setPause(home, {mode:'blocked',reason:'Enrollment revoked'});
        res.once('finish',()=>server.closeAllConnections()); await enforce(); return send(res,200,{ok:true});
      }
      if (req.method === 'POST' && u.pathname === '/control/resume') {
        if (pause?.mode !== 'day' || availability.phase !== 'open') return send(res,409,{error:'Worker is outside its service window or locally paused'});
        setPause(home,null);
        return send(res,200,{ok:true});
      }
      if (req.method === 'POST' && u.pathname === '/control/start') {
        if (!o.model || availability.phase !== 'open' || (pause && pause.mode !== 'day')) return send(res, 409, { error: pause?.reason || availability.reason || 'Model unavailable' });
        if (pause?.mode === 'day') setPause(home, null);
        const ok = await ensureModel();
        if (isBlocked(home) || readPause(home)) { deps.stopServer(cfg); return send(res, 409, { error: 'Worker paused locally' }); }
        return send(res, ok ? 200 : 503, { ok, error: ok ? undefined : 'Model failed to start' });
      }
      if (req.method === 'POST' && u.pathname === '/control/stop') {
        if (pause && pause.mode !== 'day') return send(res, 409, { error: pause.reason || 'Worker paused locally' });
        setPause(home, { mode: 'day', reason: 'Off until explicitly resumed' });
        await enforce();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && u.pathname === '/control/power-off') {
        if (!localWorkerPower() || process.platform !== 'win32') return send(res, 403, { error: 'Remote shutdown is disabled locally' });
        const activity = o.model && await deps.isUp(cfg) && await deps.serverActivity?.(cfg);
        if (activity?.busy || activity?.busyCount || running() || inflight || starting) return send(res, 409, { error: 'Worker is busy' });
        if (isBlocked(home) || !localWorkerPower()) return send(res,403,{error:'Remote shutdown is disabled locally'});
        const r = spawnSync('shutdown.exe', ['/s', '/t', '0'], { windowsHide: true, timeout: 5000 });
        return send(res, r.status === 0 ? 200 : 500, r.status === 0 ? { ok: true } : { error: 'Windows refused shutdown' });
      }
      if (req.method === 'POST' && u.pathname === '/model/start') return send(res, 200, { ok: o.model && !pause && availability.phase === 'open' ? await ensureModel() : false });
      if (req.method === 'POST' && u.pathname === '/model/stop') { if (o.model) deps.stopServer(cfg); return send(res, 200, { ok: true }); }
      // ----- sync + jobs -----
      if (u.pathname.startsWith('/sync/') || u.pathname === '/job' || u.pathname === '/file') {
        if (!o.jobs.enabled) return send(res, 404, { error: 'jobs are disabled on this worker (worker.jobs.enabled)' });
      }
      if (req.method === 'POST' && u.pathname.startsWith('/sync/')) {
        const b = JSON.parse((await readBody(req, 160 * 1048576)).toString('utf8')); // one 64 MB file as base64 + a full batch
        const removedRole = startupSettings.worker && !savedSettings(home).worker;
      if (isBlocked(home) || removedRole) return send(res, 403, { error: 'Access revoked' });
        if (!validRepo(b.repo)) return send(res, 400, { error: 'bad repo id' });
        const dir = path.join(wsRoot, b.repo);
        fs.mkdirSync(dir, { recursive: true });
        touch();
        if (u.pathname === '/sync/plan') {
          const rec = readRec(b.repo), need = [];
          for (const [rel, h] of Object.entries(b.files || {})) {
            const full = inside(dir, rel);
            if (!full) return send(res, 400, { error: `refused path ${JSON.stringify(rel).slice(0, 100)}` });
            if (rec.files[rel] !== h || !fs.existsSync(full)) need.push(rel);
          }
          return send(res, 200, { need });
        }
        if (u.pathname === '/sync/put') {
          const rec = readRec(b.repo);
          for (const f of b.files || []) {
            const full = inside(dir, f.rel);
            if (!full) return send(res, 400, { error: `refused path ${JSON.stringify(f.rel).slice(0, 100)}` });
            const data = Buffer.from(String(f.data || ''), 'base64');
            if (sha1(data) !== f.hash) return send(res, 400, { error: `hash mismatch for ${f.rel}` });
            fs.mkdirSync(path.dirname(full), { recursive: true });
            const tmp = full + '.lcsync-' + process.pid;
            fs.writeFileSync(tmp, data); fs.renameSync(tmp, full);
            rec.files[f.rel] = f.hash;
          }
          writeRec(b.repo, rec);
          return send(res, 200, { ok: true });
        }
        if (u.pathname === '/sync/commit') {
          const rec = readRec(b.repo), want = b.files || {};
          let deleted = 0;
          for (const rel of Object.keys(rec.files)) {
            if (rel in want) continue;
            const full = inside(dir, rel);
            if (full) { try { fs.rmSync(full, { force: true }); deleted++; } catch {} }
            delete rec.files[rel];
          }
          writeRec(b.repo, rec);
          return send(res, 200, { ok: true, deleted });
        }
        return send(res, 404, { error: 'unknown sync call' });
      }
      if (req.method === 'POST' && u.pathname === '/job') {
        const b = JSON.parse((await readBody(req, 1048576)).toString('utf8'));
        if (pause) return send(res, 503, { error: `worker paused (${pause.reason || pause.mode})` });
        if (!validRepo(b.repo) || !fs.existsSync(path.join(wsRoot, b.repo))) return send(res, 400, { error: 'unknown repo (sync first)' });
        const why = jobAllowed(b.cmd, o.jobs.allow);
        if (why) return send(res, 403, { error: why });
        if (running() >= o.jobs.max) return send(res, 429, { error: `busy: ${running()} of ${o.jobs.max} jobs running` });
        const lease = await beginWork(home, withFleetLimit(localPolicy(cfg, home), b.dailyActiveMinutes));
        if (lease.denied) return send(res, 503, { error: lease.denied.reason });
        // Another request may have acquired a job slot during the ledger write.
        if (running() >= o.jobs.max || isBlocked(home) || readPause(home)) {
          await lease.end();
          return send(res, 429, { error: 'worker busy or paused' });
        }
        const j = startJob(b.repo, b.cmd, b.timeoutSec, lease);
        log(`job ${j.id}: ${b.cmd}`);
        return send(res, 200, { id: j.id });
      }
      if (req.method === 'GET' && u.pathname === '/job') {
        const j = jobs.get(u.searchParams.get('id') || '');
        if (!j) return send(res, 404, { error: 'no such job (worker restarted?)' });
        const from = Math.max(0, +u.searchParams.get('from') || 0);
        const out = j.out.slice(from, from + 4e6);
        return send(res, 200, { out, next: from + out.length, done: j.done && from + out.length >= j.out.length, code: j.code, changed: j.done ? j.changed : [], error: j.error });
      }
      if (req.method === 'POST' && u.pathname === '/job/kill') {
        const j = jobs.get(u.searchParams.get('id') || '');
        if (j && !j.done) { j.killed = 'killed by the orchestrator'; killTree(j.pid); }
        return send(res, 200, { ok: !!j });
      }
      if (req.method === 'GET' && u.pathname === '/file') {
        const repo = u.searchParams.get('repo');
        if (!validRepo(repo)) return send(res, 400, { error: 'bad repo id' });
        const full = inside(path.join(wsRoot, repo), u.searchParams.get('rel') || '');
        if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) return send(res, 404, { error: 'no such file' });
        if (fs.statSync(full).size > 64 * 1048576) return send(res, 413, { error: 'file over 64 MB' });
        return send(res, 200, { data: fs.readFileSync(full).toString('base64') });
      }
      return send(res, 404, { error: 'unknown call' });
    } catch (e) { send(res, 500, { error: String(e?.message || e).slice(0, 300) }); }
  });
  server.requestTimeout = 0; server.headersTimeout = 60000; server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(o.port, o.host, resolve); });
  log(`lc worker "${o.name}" listening on ${o.host}:${server.address().port} (model: ${o.model ? 'on demand' : 'off'}, jobs: ${o.jobs.enabled ? `up to ${o.jobs.max}` : 'off'}, workspaces ${wsRoot})`);
  writeAct();
  await deps.ensureWatcher?.(cfg);

  // ----- timers: activity heartbeat, pause enforcement, auto-pause, finished-job cleanup -----
  const heart = setInterval(() => { writeAct(); if (isBlocked(home) && (inflight || running())) server.closeAllConnections(); enforce().catch(() => {}); for (const [id, j] of jobs) if (j.done && Date.now() - j.endedAt > 3600e3) jobs.delete(id); }, 3000);
  let apTimer = null, hits = 0;
  if (o.autoPause.enabled && process.platform === 'win32') {
    apTimer = setInterval(() => {
      const p = readPause(home);
      if (p && p.mode !== 'game') { hits = 0; return; }
      if (p && p.mode === 'game') {
        // auto-resume once the game process has been gone for resumeAfterMin
        let alive = true; try { process.kill(p.pid, 0); } catch { alive = false; }
        if (!alive) {
          const gone = p.goneAt || Date.now();
          if (!p.goneAt) fs.writeFileSync(pauseFile(home), JSON.stringify({ ...p, goneAt: gone }));
          else if (Date.now() - gone > o.autoPause.resumeAfterMin * 60000) { setPause(home, null); log(`${p.reason} exited ${o.autoPause.resumeAfterMin} min ago: resuming`); }
        }
        return;
      }
      const g = gameCandidate(gpu3dSamples(), o.autoPause);
      hits = g ? hits + 1 : 0;
      if (g && hits >= o.autoPause.samples) { setPause(home, { mode: 'game', reason: `game: ${g.name}`, pid: g.pid, auto: true }); hits = 0; }
    }, o.autoPause.pollSec * 1000);
  }
  const shutdown = () => { hostSamples.stop(); clearInterval(heart); if (apTimer) clearInterval(apTimer); server.close(); try { if (+fs.readFileSync(pidF, 'utf8') === process.pid) fs.rmSync(pidF, { force: true }); } catch {} try { fs.rmSync(fleet.workerStateFile(home), { force: true }); } catch {} };
  process.on('SIGINT', () => { shutdown(); process.exit(0); });
  process.on('SIGTERM', () => { shutdown(); process.exit(0); });
  return { server, shutdown, port: server.address().port, jobs };
}

// Windows performance counters: 3D-engine utilization per process (vendor-neutral: works for NVIDIA and AMD).
export function gpu3dSamples() {
  const ps = `$ErrorActionPreference='SilentlyContinue'; $c = (Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage').CounterSamples | Where-Object { $_.CookedValue -gt 1 }; foreach ($s in $c) { if ($s.InstanceName -match 'pid_(\\d+)_') { $p = [int]$Matches[1]; $n = (Get-Process -Id $p).ProcessName; "$p|$n|$([int]$s.CookedValue)" } }`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  return String(r.stdout || '').split(/\r?\n/).map(l => l.split('|')).filter(x => x.length === 3).map(([pid, name, pct]) => ({ pid: +pid, name, pct: +pct }));
}
