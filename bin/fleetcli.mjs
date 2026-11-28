// `lc fleet ...` (orchestrator) and `lc worker ...` (GPU/CPU PCs). See FLEET.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import * as fleet from './fleet.mjs';
import * as wk from './worker.mjs';

const pidAlive = p => { try { process.kill(p, 0); return true; } catch { return false; } };
const workerPid = home => { try { const p = +fs.readFileSync(path.join(home, 'state', 'worker.pid'), 'utf8'); return p && pidAlive(p) ? p : 0; } catch { return 0; } };

export async function run(cmd, args, flag, cfg, home, deps) {
  const sub = args[0] || 'status';
  if (cmd === 'fleet') return fleetCmd(sub, args.slice(1), flag, cfg, home, deps);
  return workerCmd(sub, args.slice(1), flag, cfg, home, deps);
}

async function fleetCmd(sub, rest, flag, cfg, home) {
  if (sub === 'key') {
    const k = fleet.ensureKey(home, cfg);
    console.log(`${k.created ? 'created' : 'exists'}: ${k.file}\nCopy this FILE (do not paste the key into chats) to the same path on every worker PC. Anyone with it can use those PCs' model and run repo commands there.`);
    return 0;
  }
  if (!fleet.enabled(cfg)) { console.log('fleet is off on this PC (config.json "fleet": { "enabled": true, ... }; FLEET.md). Worker PCs use lc worker instead.'); return 1; }
  if (sub === 'status' || sub === 'probe') {
    const s = await fleet.probe(cfg, home);
    const o = fleet.fleetOpts(cfg), back = fleet.modelBackends(cfg, home);
    console.log(`fleet: model capacity ${fleet.capacityFrom(cfg, home, s)} tasks now (PCs that are up)${o.wake.quietHours ? `; no automatic wake ${o.wake.quietHours}` : ''}`);
    const names = [...new Set([...back.map(b => b.name), ...fleet.jobMachines(cfg).map(m => m.name)])];
    for (const n of names) {
      const r = s.m[n] || {}, b = back.find(x => x.name === n), m = o.machines.find(x => x.name === n);
      const st = !r.up ? `DOWN${r.err ? ` (${r.err})` : ''}` : r.paused ? `PAUSED (${r.paused.reason || r.paused.mode}${r.paused.auto ? ', resumes by itself' : ''})` : 'up';
      const model = !b ? 'no model' : r.model ? (r.model.disabled ? 'model off' : `model ${r.model.up ? 'loaded' : r.model.starting ? 'starting' : 'starts on demand'}, ${fleet.maxCtxOf(b, s) === Infinity ? '' : `max ~${Math.round(fleet.maxCtxOf(b, s) / 1000)}k tokens/request, `}${r.model.slots ?? b.tasks ?? '?'} slots${r.model.vision || b.vision ? ', vision' : ''}${r.model.busy ? `, ${r.model.busy} busy` : ''}`) : 'model ?';
      const jobs = m && m.jobs !== false && r.jobs ? `jobs ${r.jobs.enabled === false ? 'off' : `${r.jobs.running}/${r.jobs.max}`}, ${r.jobs.cpus} threads (${(r.jobs.cpu || '').trim().slice(0, 40)})` : n === 'local' ? 'jobs: this PC' : '';
      const woke = s.wake?.[n] ? `, last wake ${Math.round((Date.now() - s.wake[n]) / 60000)} min ago` : '';
      console.log(`  ${n.padEnd(12)} ${st}; ${model}${jobs ? '; ' + jobs : ''}${m?.mac ? '; WoL' : ''}${woke}`);
    }
    return 0;
  }
  if (sub === 'wake') {
    const o = fleet.fleetOpts(cfg);
    const names = !rest[0] || rest[0] === 'all' ? o.machines.filter(m => m.mac).map(m => m.name) : rest;
    const sent = await fleet.wakeAsleep(cfg, home, 'manual: lc fleet wake', { names, manual: true, log: console.log });
    if (!sent.length) { console.log(`nothing woken (machines with a "mac": ${o.machines.filter(m => m.mac).map(m => m.name).join(', ') || 'none'})`); return 1; }
    return 0;
  }
  if (sub === 'test') {
    // one tiny request per model backend, bypassing the router
    const s = await fleet.probe(cfg, home);
    let bad = 0;
    for (const b of fleet.modelBackends(cfg, home)) {
      if (!fleet.usable(b, s)) { console.log(`  ${b.name}: skipped (${fleet.describe(cfg, home, s).split(', ').find(x => x.startsWith(b.name + ':')) || 'not up'})`); continue; }
      const t = Date.now();
      try {
        const r = await fleet.request(b.url + '/v1/chat/completions', { method: 'POST', key: b.key, timeoutMs: 300000, body: { model: 'local', messages: [{ role: 'user', content: 'Reply with the single word: ready' }], max_tokens: 2000, chat_template_kwargs: { enable_thinking: false } } });
        const txt = r.json?.choices?.[0]?.message?.content?.trim();
        console.log(`  ${b.name}: ${r.status === 200 ? `ok "${(txt || '').slice(0, 30)}" in ${((Date.now() - t) / 1000).toFixed(1)}s (${Math.round(r.json?.timings?.predicted_per_second || 0)} tok/s)` : `HTTP ${r.status} ${r.json?.error?.message || r.json?.error || ''}`}`);
        if (r.status !== 200) bad++;
      } catch (e) { console.log(`  ${b.name}: ${e.message}`); bad++; }
    }
    return bad ? 1 : 0;
  }
  console.log('usage: lc fleet status | key | wake [name|all] | test');
  return 1;
}

async function workerCmd(sub, rest, flag, cfg, home, deps) {
  const o = wk.workerOpts(cfg);
  if (sub === 'run') {
    const r = await wk.runWorker(cfg, home, deps);
    if (typeof r === 'number') return r;
    const gui = await import('./guilaunch.mjs');
    try { await gui.autoOpenAfterStart(home, { noGui:!!flag('no-gui'), startedBy: 'lc worker', serverKey: 'worker-' + process.pid }); }
    catch (err) { console.error('Worker dashboard: ' + err.message); }
    return new Promise(() => {});
  }
  if (sub === 'start') {
    const p = workerPid(home);
    if (p) {
      const gui = await import('./guilaunch.mjs');
      try { await gui.autoOpenAfterStart(home,{startedBy:'lc worker',serverKey:'worker-'+p}); } catch (err) { console.error('Worker dashboard: '+err.message); }
      console.log(`worker already running (pid ${p})`); return 0;
    }
    fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
    const out = fs.openSync(path.join(home, 'logs', 'worker.log'), 'a');
    const child = spawn(process.execPath, [deps.lcPath, 'worker', 'run'], { detached: true, stdio: ['ignore', out, out], windowsHide: true });
    child.unref();
    for (let i = 0; i < 20 && !workerPid(home); i++) await new Promise(r => setTimeout(r, 250));
    console.log(workerPid(home) ? `worker started (pid ${workerPid(home)}), listening on ${o.host}:${o.port}; log ${path.join(home, 'logs', 'worker.log')}` : `worker did not start; see ${path.join(home, 'logs', 'worker.log')}`);
    return workerPid(home) ? 0 : 1;
  }
  if (sub === 'quit') {
    const p = workerPid(home);
    if (p) {
      if (process.platform === 'win32') {
        const r = spawnSync('taskkill', ['/PID',String(p),'/F'], {stdio:'ignore'});
        if (r.status !== 0 && pidAlive(p)) return 1;
      } else {
        process.kill(p,'SIGTERM');
        for (let i=0;i<30 && pidAlive(p);i++) await new Promise(r=>setTimeout(r,100));
        if (pidAlive(p)) return 1;
      }
      try { fs.rmSync(path.join(home, 'state', 'worker.pid'), { force: true }); } catch {} }
    console.log(p ? 'worker process ended (model keeps running until lc stop)' : 'worker was not running');
    return 0;
  }
  if (sub === 'pause' || sub === 'stop') {
    const mode = sub === 'stop' ? 'now' : 'drain';
    wk.setPause(home, { mode, reason: typeof flag('reason') === 'string' ? flag('reason') : sub === 'stop' ? 'stopped by the owner' : 'paused by the owner' });
    if (sub === 'stop') {
      // works even when the worker daemon is not running: the model goes down right here
      if (await deps.isUp(cfg)) deps.stopServer(cfg);
      if (workerPid(home)) { for (let i = 0; i < 20 && !wk.readPause(home)?.applied; i++) await new Promise(r => setTimeout(r, 300)); }
      console.log('AI worker STOPPED: model unloaded (GPU free), running jobs killed, nothing new accepted. Other PCs take over. lc worker resume to share this PC again.');
    } else console.log('AI worker PAUSED: current requests and jobs finish, nothing new is accepted. lc worker stop frees the GPU at once; lc worker resume to share again.');
    return 0;
  }
  if (sub === 'resume' && wk.isBlocked(home)) { console.error('Fleet access is blocked. Allow a new enrollment from the local dashboard.'); return 1; }
  if (sub === 'resume') { wk.setPause(home, null); console.log('AI worker RESUMED: this PC takes model requests and jobs again (the model loads on the next request).'); return 0; }
  if (sub === 'status') {
    const p = workerPid(home), pause = wk.readPause(home), up = await deps.isUp(cfg);
    let act = {}; try { act = JSON.parse(fs.readFileSync(fleet.workerStateFile(home), 'utf8')); } catch {}
    console.log(`worker "${o.name}": ${p ? `running (pid ${p}) on ${o.host}:${o.port}` : 'NOT running (lc worker start)'}; ${pause ? `PAUSED (${pause.mode}: ${pause.reason || ''})` : 'sharing'}; model ${up ? 'loaded' : 'not loaded'}; ${act.inflight || 0} model request(s), ${act.jobs || 0} job(s) running`);
    return 0;
  }
  if (sub === 'install' || sub === 'uninstall') return installShortcuts(sub === 'install', cfg, home, deps);
  console.log('usage: lc worker start | run | status | pause | stop | resume | quit | install | uninstall');
  return 1;
}

// Startup entry (starts the worker hidden at logon) and desktop shortcuts (stop / pause / resume / status).
function installShortcuts(on, cfg, home, deps) {
  if (process.platform !== 'win32') { console.log('shortcuts are Windows-only; run `lc worker start` from your session start-up instead'); return 1; }
  const q = s => `'${String(s).replace(/'/g, "''")}'`;
  const node = process.execPath, lc = deps.lcPath;
  const items = [
    ['Startup', 'lc worker (start at logon)', node, `"${lc}" worker start`, 7],
    ['Desktop', 'AI worker - STOP now (free GPU)', 'cmd.exe', `/c ""${node}" "${lc}" worker stop & timeout /t 5"`, 1],
    ['Desktop', 'AI worker - pause after current work', 'cmd.exe', `/c ""${node}" "${lc}" worker pause & timeout /t 5"`, 1],
    ['Desktop', 'AI worker - resume sharing', 'cmd.exe', `/c ""${node}" "${lc}" worker start & "${node}" "${lc}" worker resume & timeout /t 5"`, 1],
    ['Desktop', 'AI worker - status', 'cmd.exe', `/k ""${node}" "${lc}" worker status"`, 1],
  ];
  const ps = items.map(([folder, name, target, args, style]) => {
    const p = `(Join-Path ([Environment]::GetFolderPath('${folder}')) ${q(name + '.lnk')})`;
    return on ? `$s=$w.CreateShortcut(${p}); $s.TargetPath=${q(target)}; $s.Arguments=${q(args)}; $s.WorkingDirectory=${q(home)}; $s.WindowStyle=${style}; $s.Save(); 'ok ${name}'`
      : `Remove-Item -LiteralPath ${p} -ErrorAction SilentlyContinue; 'removed ${name}'`;
  }).join('; ');
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$w=New-Object -ComObject WScript.Shell; ${ps}`], { encoding: 'utf8' });
  console.log((r.stdout || '').trim() || (r.stderr || '').trim());
  if (on) {
    const o = wk.workerOpts(cfg);
    console.log(`\nNext (admin PowerShell, once): allow ONLY the orchestrator to reach port ${o.port}:\n  New-NetFirewallRule -DisplayName "lc worker (orchestrator only)" -Direction Inbound -Protocol TCP -LocalPort ${o.port} -RemoteAddress <orchestrator-LAN-IP>,100.64.0.0/10 -Program "${node}" -Action Allow -Profile Private\nIf Windows asks whether node.exe may use networks, click CANCEL (that dialog would allow every port). See FLEET.md "Security".`);
  }
  return r.status === 0 ? 0 : 1;
}
