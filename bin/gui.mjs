import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { rmSync, readFileSync } from 'node:fs';
import { HOME, readUser, writeUser, resolveConfig } from './config.mjs';
import { sendJson, hostOk, tokenOk, readBody, serveStatic, probeUp, runLc, openBrowser } from './gui-http.mjs';
import { buildPayload, applyUserChanges, lockChange, modelsInfo, readHw } from './gui-lib.mjs';
import { fleetInfo, wakeMachines, makeKey, workerAction, machineAction } from './gui-fleet.mjs';
import { createActivity } from './gui-activity.mjs';
import { createCalibrator } from './gui-calib.mjs';
import { machineKeyPath } from './fleet-identity.mjs';
import { setupTools } from './gui-setup.mjs';
import { enrollment, joinWorker, joinStatus } from './fleet-enroll.mjs';
import * as L from './guilaunch.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const guiDir = join(__dirname, '..', 'gui');

export function createGuiServer({ home = HOME, root, token, onActivity = () => {}, activity = createActivity({ home, root }) } = {}) {
  const enroll = enrollment(home);
  let joining = false;
  async function workerJoin(action) {
    if (joining) throw new Error('Enrollment in progress');
    joining = true;
    try { return await action(); } finally { joining = false; }
  }
  const setup = setupTools(home);
  const calib = createCalibrator(home);
  const server = http.createServer(async (req, res) => {
    onActivity();
    const port = server.address()?.port;
    if (!hostOk(req, port)) return sendJson(res, 403, { error: 'bad host' });
    const u = new URL(req.url, 'http://x');
    if (!u.pathname.startsWith('/api/') && u.pathname !== '/') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        return serveStatic(guiDir, u.pathname, res);
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    if (u.pathname === '/') return serveStatic(guiDir, '/', res);
    if (u.pathname.startsWith('/api/')) {
      if (!tokenOk(req, token)) return sendJson(res, 401, { error: 'token required' });
      return handleApi(req, res, u, calib, home, activity, enroll, workerJoin, setup);
    }
    return sendJson(res, 404, { error: 'not found' });
  });
  server.once('listening', () => { activity.start?.(); enroll.resume().catch(e => console.error('Enrollment listener:',e.message)); });
  server.once('close', () => { activity.close?.(); enroll.close(); });
  return server;
}

async function handleApi(req, res, u, calib, home, activity, enroll, workerJoin, setup) {
  try {
    const method = req.method;
    switch (method) {
      case 'GET':
        if (u.pathname === '/api/fleet/bootstrap') {
          res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Content-Disposition':'attachment; filename="lc-join.ps1"','Cache-Control':'no-store'});
          return res.end(readFileSync(join(__dirname,'..','lc-join.ps1')));
        }
        if (u.pathname === '/api/setup/check') return sendJson(res,200,await setup.check());
        if (u.pathname === '/api/setup/install') return sendJson(res,200,setup.status());
        if (u.pathname === '/api/fleet/enrollments') return sendJson(res,200,enroll.pending());
        if (u.pathname === '/api/history') {
          const range = u.searchParams.get('range') || 'hour';
          if (!['hour','day','week'].includes(range)) return sendJson(res, 400, { error: 'Unknown timeline' });
          return sendJson(res, 200, activity.history(u.searchParams.get('machine') || 'local', range));
        }
        if (u.pathname === '/api/activity') return sendJson(res, 200, await activity());
        if (u.pathname === '/api/config') {
          const cfg = resolveConfig({ home });
          const serverUp = await probeUp(cfg.server.host, cfg.server.port);
          const calibAvail = await calib.available();
          const payload = { ...buildPayload(home), serverUp, calibrateAvailable: calibAvail };
          return sendJson(res, 200, payload);
        }
        if (u.pathname === '/api/models') return sendJson(res, 200, modelsInfo(home));
        if (u.pathname === '/api/hw') {
          const refresh = u.searchParams.get('refresh') === '1';
          const hw = await readHw(home, refresh);
          return sendJson(res, 200, { hw });
        }
        if (u.pathname === '/api/calibrate') {
          const since = Number(u.searchParams.get('since')) || 0;
          const state = await calib.poll(since);
          return sendJson(res, 200, state);
        }
        if (u.pathname === '/api/fleet') return sendJson(res, 200, await fleetInfo(home));
        if (u.pathname === '/api/server') {
          const cfg = resolveConfig({ home });
          const up = await probeUp(cfg.server.host, cfg.server.port);
          return sendJson(res, 200, { up, url: `http://${cfg.server.host}:${cfg.server.port}` });
        }
        break;
      case 'PUT':
        if (u.pathname === '/api/user') {
          const body = await readBody(req);
          const r = applyUserChanges(home, body);
          if (!r.ok) return sendJson(res, 400, { error: 'invalid settings', errors: r.errors });
          if (readUser(home).worker && !r.user.worker) await workerAction(home,'block');
          writeUser(r.user, home);
          activity.invalidate?.();
          const cfg = resolveConfig({ home });
          const serverUp = await probeUp(cfg.server.host, cfg.server.port);
          const calibAvail = await calib.available();
          const payload = { ...buildPayload(home), serverUp, calibrateAvailable: calibAvail };
          return sendJson(res, 200, payload);
        }
        break;
      case 'POST':
        if (u.pathname === '/api/setup/install') return sendJson(res,200,setup.install(await readBody(req)));
        if (u.pathname === '/api/fleet/revoke') {
          const { name } = await readBody(req);
          const m = readUser(home).fleet?.machines?.find(m=>m.name===name);
          if (!m?.enrollmentId) return sendJson(res,400,{error:'Select an enrolled worker'});
          const r = await machineAction(home,name,'revoke');
          const user = readUser(home);
          user.fleet.machines = user.fleet.machines.filter(v=>v.enrollmentId!==m.enrollmentId);
          writeUser(user,home);
          rmSync(machineKeyPath(home,m.enrollmentId),{force:true});
          enroll.revoke(m.enrollmentId);
          activity.invalidate?.();
          return sendJson(res,200,{ok:true,output:r.status===200?'Revoked on both PCs':'Credential removed here. Worker was unreachable; block access on its local dashboard.'});
        }
        if (u.pathname === '/api/fleet/invite') {
          const {name,fresh}=await readBody(req);return sendJson(res,200,await enroll.invite(name,fresh===true));
        }
        if (u.pathname === '/api/fleet/decide') return sendJson(res,200,enroll.decide(await readBody(req)));
        if (u.pathname === '/api/join') {
          const b = await readBody(req);
          return sendJson(res,200,await workerJoin(() => joinWorker(home,b.invite,b)));
        }
        if (u.pathname === '/api/join/status') return sendJson(res,200,await workerJoin(() => joinStatus(home)));
        if (u.pathname === '/api/lock') {
          const body = await readBody(req);
          const r = lockChange(home, body.key, !!body.locked);
          if (!r.ok) return sendJson(res, 400, { error: r.error });
          writeUser(r.user, home);
          return sendJson(res, 200, { locked: r.user.locked || [] });
        }
        if (u.pathname === '/api/fleet/wake') {
          const body = await readBody(req);
          const r = await wakeMachines(home, body.name);
          return sendJson(res, r.status, r.body);
        }
        if (u.pathname === '/api/fleet/control') {
          const { name, action } = await readBody(req);
          const r = await machineAction(home, name, action);
          activity.invalidate?.();
          return sendJson(res, r.status, r.body);
        }
        if (u.pathname === '/api/fleet/key') return sendJson(res, 200, makeKey(home));
        if (u.pathname === '/api/worker/disable-wake') return sendJson(res,200,await setup.disableWake());
        if (u.pathname === '/api/worker/check-wake') {
          const h = await setup.check();
          return sendJson(res,200,{output:h.windows?.adapters?.join(' ') || 'Adapter status unavailable. Check the network adapter and firmware locally.'});
        }
        if (u.pathname.startsWith('/api/worker/')) {
          const r = await workerAction(home, u.pathname.slice('/api/worker/'.length));
          activity.invalidate?.();
          return sendJson(res, r.status, r.body);
        }
        if (u.pathname === '/api/calibrate') {
          const body = await readBody(req);
          const r = await calib.start({ mode: body.mode, minutes: body.minutes, consent:body.consent, measure: body.measure !== false });
          return sendJson(res, r.status, r.body);
        }
        if (u.pathname === '/api/calibrate/undo') return sendJson(res,200,calib.undo());
        if (u.pathname === '/api/calibrate/abort') {
          await calib.abort();
          return sendJson(res, 200, { ok: true });
        }
        if (['/api/server/start','/api/server/stop','/api/server/restart'].includes(u.pathname)) {
          const cmd = u.pathname.split('/').at(-1);
          const r = await runLc(home, 'dashboard-server', [cmd]);
          return sendJson(res, 200, r);
        }
        break;
      default:
        return sendJson(res, 405, { error: 'method not allowed' });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    if (res.headersSent) { res.destroy(); return; }
    if (err.status === 413 || err.message === 'body too large') {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'body too large' }));
    } else {
      console.error('API error:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  }
}

export async function main(argv = [], inj = {}) {
  const home = inj.home ?? HOME;
  const noOpen = argv.includes('--no-open');
  const opener = inj.opener ?? openBrowser;
  if (argv.includes('--shortcut')) { const f = L.createShortcut(home, { desktop: inj.desktop }); return f ? 0 : 1; }
  const reused = await L.reuseOrNull(home, { noOpen, opener, ...(inj.launch || {}) });
  if (reused) return 0;
  if (argv.includes('--detach')) {
    try {
      const { st } = await L.ensureRunning(home, { startedBy: 'lc gui', ...(inj.launch || {}) });
      console.log(`lc gui: ${L.guiUrl(st)}`);
      if (!noOpen) opener(L.guiUrl(st));
      return 0;
    } catch (e) { console.error('lc gui: ' + e.message); return 1; }
  }
  const portIndex = argv.indexOf('--port');
  const portStr = argv.find(a => a.startsWith('--port='))?.slice(7) ?? (portIndex >= 0 ? argv[portIndex + 1] : undefined);
  const wanted = portStr ? parseInt(portStr, 10) : L.guiSettings(home).port;
  const by = argv.indexOf('--started-by') >= 0 ? argv[argv.indexOf('--started-by') + 1] : 'lc gui';
  const token = crypto.randomBytes(16).toString('hex');
  const server = createGuiServer({ home, token });
  const listen = port => new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', () => { server.off('error', rej); res(); }); });
  try { await listen(wanted); }
  catch (e) {
    if (e.code !== 'EADDRINUSE' || !wanted) { console.error(`lc gui: cannot listen on 127.0.0.1:${wanted} (${e.message}); set another port: lc config set gui.port 0`); return 1; }
    await listen(0); // fixed port taken by something else: any free port
  }
  const port = server.address().port;
  L.writeState(home, { pid: process.pid, port, token, startedBy: by, startedAt: new Date().toISOString() });
  const url = `http://127.0.0.1:${port}/?t=${token}`;
  console.log(`lc gui: ${url}`);
  if (!noOpen) opener(url);
  await new Promise(resolve => {
    const done = () => {
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  L.clearState(home, process.pid);
  await new Promise(r => server.close(r));
  return 0;
}
