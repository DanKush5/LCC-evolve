// bin/gui-fleet.mjs - fleet/worker support for the GUI: validation of user.fleet / user.worker, status, wake, key, worker control.
// Reuses fleet.mjs / worker.mjs (no behaviour copied); the CLI twin is fleetcli.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { resolveConfig } from './config.mjs';
import * as fleet from './fleet.mjs';
import * as wk from './worker.mjs';
import { runLc } from './gui-http.mjs';

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const MAC_RE = /^[0-9a-f]{2}([:-]?[0-9a-f]{2}){5}$/i;
const QUIET_RE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/;

import { DEFAULT_HOURS, validHours, serviceWindow, serviceStatus, localPolicy } from './availability.mjs';

export const isFleetKey = k => k === 'fleet' || k === 'worker' || k.startsWith('fleet.') || k.startsWith('worker.');

// ---------- validation ----------
// Returns [{key, msg}]; every message says what is wrong and how to fix it.
export function validateFleet(f) {
  const errs = [];
  const bad = (key, msg) => errs.push({ key, msg });
  if (!isObj(f)) { bad('fleet', 'fleet must be an object like { "enabled": true, "machines": [] }; remove the key to turn fleet settings off'); return errs; }
  const bool = (o, k, p) => { if (o[k] !== undefined && typeof o[k] !== 'boolean') bad(`${p}${k}`, `${k} must be on or off (true/false)`); };
  const pos = (o, k, p, int = false) => {
    if (o[k] === undefined) return;
    const v = o[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || (int && !Number.isInteger(v))) bad(`${p}${k}`, `${k} must be a positive ${int ? 'whole ' : ''}number (got ${JSON.stringify(v)}); enter a value above 0`);
  };
  const port = (o, k, p) => { if (o[k] !== undefined && !(Number.isInteger(o[k]) && o[k] >= 1 && o[k] <= 65535)) bad(`${p}${k}`, `${k} must be a whole number from 1 to 65535 (the worker default is ${fleet.DEFAULT_PORT})`); };
  const str = (o, k, p) => { if (o[k] !== undefined && typeof o[k] !== 'string') bad(`${p}${k}`, `${k} must be text`); };
  const modelBlock = (m, p) => {
    if (!isObj(m)) return bad(p.slice(0, -1), 'must be off (false) or a set of fields (tasks, ctx, maxTaskCtx, vision, weight)');
    for (const k of ['tasks', 'ctx', 'maxTaskCtx']) pos(m, k, p, true);
    pos(m, 'weight', p); bool(m, 'vision', p);
  };

  bool(f, 'enabled', 'fleet.'); bool(f, 'useLocal', 'fleet.'); str(f, 'keyFile', 'fleet.');
  for (const k of ['probeSec', 'downSec', 'waitMin']) pos(f, k, 'fleet.');
  if (typeof f.keyFile === 'string' && !f.keyFile.trim()) bad('fleet.keyFile', 'keyFile must not be empty; use the default secrets/fleet-key.txt or remove the key');
  if (f.local !== undefined) { if (!isObj(f.local)) bad('fleet.local', 'local must be a set of fields (tasks, ctx, maxTaskCtx, vision, weight)'); else modelBlock(f.local, 'fleet.local.'); }

  if (f.machines !== undefined) {
    if (!Array.isArray(f.machines)) bad('fleet.machines', 'machines must be a list; add one entry per PC');
    else {
      const seen = new Map();
      f.machines.forEach((m, i) => {
        const p = `fleet.machines[${i}].`;
        if (!isObj(m)) return bad(`fleet.machines[${i}]`, 'each machine must be an object with name and host');
        if (typeof m.name !== 'string' || !m.name.trim()) bad(p + 'name', 'name must not be empty; give each PC a short name such as "gpu-pc"');
        else {
          const n = m.name.trim().toLowerCase();
          if (n === 'local') bad(p + 'name', 'the name "local" is reserved for this PC; pick another name');
          else if (seen.has(n)) bad(p + 'name', `name "${m.name}" is already used by machine ${seen.get(n) + 1}; names must be unique`);
          else seen.set(n, i);
        }
        if (typeof m.host !== 'string' || !m.host.trim()) bad(p + 'host', 'host must not be empty; enter the LAN address of the PC, for example 192.168.1.20');
        else if (/[\s/]/.test(m.host)) bad(p + 'host', 'host must be only a name or address (no spaces, no http://, no path)');
        if (!validHours(m.serviceHours ?? DEFAULT_HOURS, m.drainMinutes ?? 10)) bad(p + 'serviceHours', 'use HH:MM-HH:MM longer than the drain interval, or an empty string for all day');
        if (m.dailyActiveMinutes !== undefined && !(Number.isInteger(m.dailyActiveMinutes) && m.dailyActiveMinutes >= 0 && m.dailyActiveMinutes <= 1440)) bad(p + 'dailyActiveMinutes', 'use 0 for unlimited or 1–1440 active minutes');
        port(m, 'port', p);
        if (m.mac !== undefined && m.mac !== '' && !(typeof m.mac === 'string' && MAC_RE.test(m.mac.trim()))) bad(p + 'mac', `mac "${m.mac}" is not a MAC address; use 12 hex digits such as AA:BB:CC:DD:EE:FF (: or - are optional), or leave empty to disable wake`);
        str(m, 'broadcast', p); bool(m, 'wake', p);
        if (m.model !== undefined && m.model !== false) modelBlock(m.model, p + 'model.');
        if (m.jobs !== undefined && m.jobs !== false) {
          if (!isObj(m.jobs)) bad(p + 'jobs', 'jobs must be off (false) or a set of fields (rank)'); else pos(m.jobs, 'rank', p + 'jobs.');
        }
      });
    }
  }
  if (f.wake !== undefined) {
    if (!isObj(f.wake)) bad('fleet.wake', 'wake must be a set of fields (enabled, quietHours, ...)');
    else {
      const w = f.wake, p = 'fleet.wake.';
      bool(w, 'enabled', p); str(w, 'broadcast', p); port(w, 'port', p);
      for (const k of ['minGapMin', 'waitSec', 'queuedSec']) pos(w, k, p);
      if (w.quietHours !== undefined && w.quietHours !== '') {
        const m = typeof w.quietHours === 'string' ? QUIET_RE.exec(w.quietHours.trim()) : null;
        const ok = m && +m[1] < 24 && +m[3] < 24 && +m[2] < 60 && +m[4] < 60;
        if (!ok) bad(p + 'quietHours', `quietHours "${w.quietHours}" is not a time range; use HH:MM-HH:MM in 24-hour time, for example 23:00-07:00, or leave empty for none`);
      }
    }
  }
  if (f.jobs !== undefined) {
    if (!isObj(f.jobs)) bad('fleet.jobs', 'jobs must be a set of fields (route, timeoutSec, ...)');
    else {
      const j = f.jobs, p = 'fleet.jobs.';
      if (j.route !== undefined && !['auto', 'remote', 'local'].includes(j.route)) bad(p + 'route', `route "${j.route}" is not valid; choose auto, remote or local`);
      for (const k of ['timeoutSec', 'batchMB', 'maxFileMB']) pos(j, k, p);
      if (j.remoteMatch !== undefined) { try { new RegExp(j.remoteMatch); } catch (e) { bad(p + 'remoteMatch', `remoteMatch is not a valid regular expression (${e.message}); fix it or remove the key`); } }
    }
  }
  return errs;
}

export function validateWorker(w) {
  const errs = [];
  const bad = (key, msg) => errs.push({ key, msg });
  if (!isObj(w)) { bad('worker', 'worker must be an object like { "name": "gpu-pc" }; remove the key to turn the worker role off'); return errs; }
  const bool = (o, k, p) => { if (o[k] !== undefined && typeof o[k] !== 'boolean') bad(`${p}${k}`, `${k} must be on or off (true/false)`); };
  const num = (o, k, p, { int = false, min = 1, max = Infinity } = {}) => {
    if (o[k] === undefined) return;
    const v = o[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) bad(`${p}${k}`, `${k} must be a ${int ? 'whole ' : ''}number from ${min}${max === Infinity ? ' up' : ' to ' + max} (got ${JSON.stringify(v)})`);
  };
  const strList = (o, k, p, regex) => {
    if (o[k] === undefined) return;
    if (!Array.isArray(o[k]) || o[k].some(x => typeof x !== 'string')) return bad(`${p}${k}`, `${k} must be a list of text entries, one per line`);
    if (regex) for (const x of o[k]) { try { new RegExp(x); } catch (e) { bad(`${p}${k}`, `"${x}" is not a valid regular expression (${e.message}); fix or remove that line`); } }
  };
  if (w.host !== undefined && (typeof w.host !== 'string' || !w.host.trim())) bad('worker.host', 'host must not be empty; use 0.0.0.0 to listen on the LAN or 127.0.0.1 for this PC only');
  num(w, 'port', 'worker.', { int: true, min: 1, max: 65535 });
  if (w.name !== undefined && typeof w.name !== 'string') bad('worker.name', 'name must be text (empty = use the host name of this PC)');
  if (w.keyFile !== undefined && (typeof w.keyFile !== 'string' || !w.keyFile.trim())) bad('worker.keyFile', 'keyFile must not be empty; use the default secrets/fleet-key.txt or remove the key');
  bool(w, 'model', 'worker.'); bool(w, 'allowPowerOff', 'worker.');
  if (w.jobs !== undefined) {
    if (!isObj(w.jobs)) bad('worker.jobs', 'jobs must be a set of fields (enabled, max, ...)');
    else {
      const j = w.jobs, p = 'worker.jobs.';
      bool(j, 'enabled', p); bool(j, 'npmCi', p);
      num(j, 'max', p, { int: true, min: 1, max: 64 }); num(j, 'keepLogs', p, { int: true, min: 0 });
      if (j.workspaces !== undefined && (typeof j.workspaces !== 'string' || !j.workspaces.trim())) bad(p + 'workspaces', 'workspaces must be a folder name (default fleet-ws)');
      if (j.priority !== undefined && typeof j.priority !== 'string') bad(p + 'priority', 'priority must be text, for example below-normal');
      strList(j, 'allow', p, true); strList(j, 'ignoreDirs', p, false);
    }
  }
  if (w.autoPause !== undefined) {
    if (!isObj(w.autoPause)) bad('worker.autoPause', 'autoPause must be a set of fields (enabled, gpu3dPct, ...)');
    else {
      const a = w.autoPause, p = 'worker.autoPause.';
      bool(a, 'enabled', p); num(a, 'gpu3dPct', p, { min: 1, max: 100 });
      for (const k of ['samples', 'pollSec', 'resumeAfterMin']) num(a, k, p);
      strList(a, 'exclude', p, false);
    }
  }
  return errs;
}

// Called by applyUserChanges on the candidate user.
export function validateFleetUser(user) {
  const out = [];
  if (user.fleet !== undefined) out.push(...validateFleet(user.fleet));
  if (user.worker !== undefined) out.push(...validateWorker(user.worker));
  return out;
}

// ---------- status ----------
const pidAlive = p => { try { process.kill(p, 0); return true; } catch { return false; } };
export function workerLocal(home, cfg) {
  let pid = 0; try { const p = +fs.readFileSync(path.join(home, 'state', 'worker.pid'), 'utf8'); if (p && pidAlive(p)) pid = p; } catch {}
  let act = {}; try { act = JSON.parse(fs.readFileSync(fleet.workerStateFile(home), 'utf8')) || {}; } catch {}
  const o = wk.workerOpts(cfg), pause = wk.readPause(home);
  let accessState;
  try { accessState = fs.readFileSync(wk.blockFile(home), 'utf8'); } catch {}
  return { blocked: wk.isBlocked(home), awaitingEnrollment: accessState === 'awaiting-enrollment',
    canDisableAdapterWake: process.platform === 'win32', configured: !!cfg.worker, running: !!pid, pid: pid || null, name: o.name, host: o.host, port: o.port,
    paused: pause ? { mode: pause.mode, reason: pause.reason || '', auto: !!pause.auto, applied: !!pause.applied } : null,
    inflight: pid ? act.inflight || 0 : 0, jobs: pid ? act.jobs || 0 : 0, model: o.model, jobsEnabled: o.jobs.enabled !== false };
}

export async function fleetInfo(home) {
  const cfg = resolveConfig({ home });
  const on = fleet.enabled(cfg);
  const worker = cfg.worker ? workerLocal(home, cfg) : null;
  const out = { enabled: on, role: on ? 'orchestrator' : worker ? 'worker' : 'single', status: [], capacity: null, worker,
    keyFile: path.resolve(home, cfg.fleet?.keyFile || cfg.worker?.keyFile || fleet.FLEET_DEFAULTS.keyFile) };
  if (!on) return out;
  const s = await fleet.probe(cfg, home);
  const o = fleet.fleetOpts(cfg), back = fleet.modelBackends(cfg, home);
  out.capacity = fleet.capacityFrom(cfg, home, s);
  out.quietHours = o.wake.quietHours || '';
  const names = [...new Set([...back.map(b => b.name), ...fleet.jobMachines(cfg).map(m => m.name)])];
  out.status = names.map(n => {
    const r = s.m?.[n] || {}, b = back.find(x => x.name === n), m = o.machines.find(x => x.name === n);
    const a = n === 'local' ? serviceStatus(home, localPolicy(cfg, home)) : r.availability;
    const window = serviceWindow(fleet.machineHours(m, cfg), Date.now(), m?.drainMinutes);
    const reason = n !== 'local' && window.reason || (a?.retryAt && a.retryAt < Date.now() && !r.up ? null : a?.reason) || (m && fleet.remoteHold(m, a));
    return { name: n, calibrated:r.calibrated, throughput:r.throughput, availability: a, admissionReason: reason || null, local: n === 'local', up: !!r.up,
      paused: r.paused ? { mode: r.paused.mode, reason: r.paused.reason || '', auto: !!r.paused.auto } : null,
      model: !b ? null : r.model ? { disabled: !!r.model.disabled, loaded: !!r.model.up, starting: !!r.model.starting, slots: r.model.slots ?? b.tasks ?? null, busy: r.model.busy || 0, vision: !!(r.model.vision || b.vision) } : { unknown: true },
      jobs: m && m.jobs !== false && r.jobs ? { enabled: r.jobs.enabled !== false, running: r.jobs.running || 0, max: r.jobs.max ?? null, cpu: String(r.jobs.cpu || '').trim().slice(0, 40) } : null,
      canWake: r.allowWake !== false && o.wake.enabled && m?.wake !== false && !!m?.mac && !window.reason && !(a?.retryAt > Date.now()) && !(m && a && fleet.remoteHold(m, a) === 'Fleet daily budget reached'), lastWake: s.wake?.[n] || null, error: r.up ? '' : (r.err || '') };
  });
  return out;
}

// ---------- actions ----------
export async function wakeMachines(home, name) {
  const cfg = resolveConfig({ home });
  if (!fleet.enabled(cfg)) return { status: 400, body: { error: 'fleet is off; choose the orchestrator role and save first' } };
  const o = fleet.fleetOpts(cfg), withMac = o.machines.filter(m => m.mac).map(m => m.name);
  const all = !name || name === 'all';
  if (!all && !withMac.includes(name)) return { status: 400, body: { error: `"${name}" has no MAC address, so it cannot be woken; add its MAC (12 hex digits) to the machine and save${withMac.length ? ` (machines with a MAC: ${withMac.join(', ')})` : ''}` } };
  if (all && !withMac.length) return { status: 400, body: { error: 'no machine has a MAC address; add one to a machine and save' } };
  const sent = await fleet.wakeAsleep(cfg, home, 'manual: gui', { names: all ? withMac : [name], manual: true });
  return { status: 200, body: { sent } };
}

export function makeKey(home) {
  const cfg = resolveConfig({ home });
  const k = fleet.ensureKey(home, cfg);
  return { file: k.file, created: !!k.created };
}

export const WORKER_ACTIONS = ['start', 'pause', 'stop', 'resume'];
export async function workerAction(home, sub) {
  if (['off-day','block','allow-join'].includes(sub)) {
    const cfg = resolveConfig({ home });
    if (!cfg.worker) return { status: 409, body: { error: 'Configure the worker role first' } };
    const file = wk.blockFile(home);
    if (sub === 'allow-join') {
      if (!wk.isBlocked(home)) return { status: 409, body: { error: 'Fleet access is already allowed' } };
      fs.writeFileSync(file, 'awaiting-enrollment');
      return { status: 200, body: { ok: true, output: 'Ready for a new signed invitation. Previous credentials are blocked.' } };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (sub === 'block') fs.writeFileSync(file, 'blocked');
    wk.setPause(home, { mode: sub === 'block' ? 'blocked' : 'day', reason: sub === 'block' ? 'Access revoked by owner' : 'Off until explicitly resumed' });
    if (sub === 'block') fs.rmSync(path.join(home,'secrets','joining.json'),{force:true});
    if (!workerLocal(home,cfg).running) {
      const r = await runLc(home,'dashboard-server',['stop']);
      if (!r.ok) return {status:500,body:{error:'Access policy saved. Could not stop the local server: ' + r.output}};
    }
    return { status: 200, body: { ok: true, output: sub === 'block' ? 'Fleet access blocked. Check hardware wake settings below.' : 'Worker paused until resumed.' } };
  }
  if (sub === 'resume' && wk.isBlocked(home)) return { status: 409, body: { error: 'New local enrollment is required' } };
  if (!WORKER_ACTIONS.includes(sub)) return { status: 404, body: { error: `unknown worker action "${sub}"; use ${WORKER_ACTIONS.join(', ')}` } };
  const r = await runLc(home, 'worker', [sub], { timeoutMs: 120000 });
  return { status: 200, body: r };
}

export async function machineAction(home, name, action) {
  const cfg = resolveConfig({ home });
  const m = fleet.fleetOpts(cfg).machines.find(m => m.name === name);
  if (!fleet.enabled(cfg) || !m || fleet.revoked(home,m)) return { status: 404, body: { error: 'Worker unavailable' } };
  if (action === 'wake') {
    const r = await wakeMachines(home,name);
    if (!r.body.sent?.includes(name)) return {status:409,body:{error:r.body.error || 'Wake skipped by fleet policy'}};
    const deadline = Date.now() + fleet.fleetOpts(cfg).wake.waitSec * 1000;
    do {
      if (fleet.revoked(home,m)) return {status:403,body:{error:'Worker revoked access'}};
      try {
        const status = await fleet.request(fleet.machineUrl(m)+'/status',{key:fleet.machineKey(home,cfg,m),timeoutMs:2000});
        if (status.status===403 && status.json?.revoked) {fleet.rememberBlock(home,m);return {status:403,body:{error:'Worker revoked access'}};}
        if (status.status===200 && status.json?.name) {
          if (status.json.paused?.mode === 'day') return machineAction(home,name,m.model === false ? 'resume' : 'start');
          return {status:200,body:{ok:true,output:name+' is online'}};
        }
      } catch {}
      await new Promise(resolve=>setTimeout(resolve,2000));
    } while(Date.now()<deadline);
    return {status:200,body:{ok:true,output:'Wake packet sent. Worker has not yet reported online.'}};
  }
  const routes = new Map([['revoke','/control/revoke'], ['test','/status'], ['start','/control/start'], ['resume','/control/resume'], ['stop','/control/stop'], ['power-off','/control/power-off']]);
  if (!routes.has(action)) return { status: 400, body: { error: 'Unknown worker control' } };
  try {
    const r = await fleet.request(fleet.machineUrl(m) + routes.get(action), {
      method: action === 'test' ? 'GET' : 'POST', key: fleet.machineKey(home,cfg,m), timeoutMs: action === 'start' ? 245000 : 5000
    });
    if (r.status === 403 && r.json?.revoked) fleet.rememberBlock(home, m);
    if (r.status !== 200 || (action === 'test' ? !r.json?.name : !r.json?.ok))
      return { status: r.status >= 400 ? r.status : 502, body: { error: r.json?.error || 'Unexpected worker response' } };
    return { status: 200, body: { ok: true, output: action === 'test' ? 'Connected to ' + r.json.name : 'Worker accepted the request' } };
  } catch (err) { return { status: 502, body: { error: err.message } }; }
}
