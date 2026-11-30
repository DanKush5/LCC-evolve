import { activityHistory } from './activity-history.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { serverActivity } from './model-activity.mjs';
import { probeUp } from './gui-http.mjs';
import { createHostSampler } from './host-samples.mjs';
import { localPolicy, serviceStatus } from './availability.mjs';
import { resolveConfig } from './config.mjs';
import { queueState, readDrain } from './coord.mjs';
import { workerLocal } from './gui-fleet.mjs';
import * as fleet from './fleet.mjs';
import { decodeTpsFromLog, totalDecodeTpsFromLog, tailFile } from './monitor-probes.mjs';
import { createRecordReader, rememberWaves } from './gui-activity-records.mjs';

const INTERVAL = 5_000;
const MAX_AGE = 12 * 60 * 60 * 1000; // same ticket lifetime as lc coordination

export function projectRoot(start) {
  let dir = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.lc'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

function scheduler(home) {
  const cfg = resolveConfig({ home });
  const entries = queueState(home, MAX_AGE).entries;
  const cap = fleet.enabled(cfg) ? fleet.capacityFrom(cfg, home, fleet.readState(home)) : cfg.coordination.maxActiveTasks;
  const hold = readDrain(home);
  const local = cfg.worker && workerLocal(home, cfg);
  const worker = local || null;
  return { entries, cap, worker, cfg, availability: serviceStatus(home, localPolicy(cfg, home)), hold: hold ? String(hold.reason || 'Draining').slice(0, 160) : null };
}

function generationReader() {
  let previous;
  return home => {
    const file = path.join(home, 'logs', 'server.log');
    try {
      const stat = fs.statSync(file);
      if (!previous || previous.logAt !== stat.mtimeMs || previous.size !== stat.size) {
        const tail = tailFile(file, 128 * 1024);
        // total over all slots (sum of each slot's recent rate); older per-completion mean only when the log has no slot timing lines
        previous = { logAt: stat.mtimeMs, size: stat.size, tps: totalDecodeTpsFromLog(tail) ?? decodeTpsFromLog(tail, 5) };
      }
      // a log untouched for 20 s means nothing is decoding: show 0, not the last reading
      return { logAt: previous.logAt, tps: Date.now() - previous.logAt > 20_000 ? 0 : previous.tps };
    } catch { previous = null; return { logAt: null, tps: null }; }
  };
}

async function fleetSamples(home, cfg) {
  if (!cfg || !fleet.enabled(cfg)) return [];

  const prior = fleet.readState(home);
  return Promise.all(fleet.fleetOpts(cfg).machines.map(async m => {
    const key = fleet.machineKey(home,cfg,m);
    const base = { name: m.name, canWake: !!m.mac && prior.m?.[m.name]?.allowWake !== false && cfg.fleet.wake?.enabled !== false && m.wake !== false, model: m.model !== false };
    if (!key) return { ...base, status: 'Fleet key missing' };
    try {
      const r = await fleet.request(fleet.machineUrl(m) + '/telemetry?dashboard=1', { key, timeoutMs: 2000, signal: AbortSignal.timeout(2000) });
      if (r.status === 403 && r.json?.revoked) { fleet.rememberBlock(home, m); return { ...base, canWake: false, status: 'Access blocked locally' }; }
      if (r.status === 401) return { ...base, status: 'Fleet key rejected' };
      if (r.status === 404) return { ...base, status: 'Worker telemetry unavailable' };
      if (r.status === 200 && Number.isFinite(r.json?.at) &&
          ['cpuPct', 'gpuPct', 'ramGiB', 'vramGiB'].every(k => Number.isInteger(r.json.averages?.[k]?.count) &&
            (r.json.averages[k].mean === null || Number.isFinite(r.json.averages[k].mean)))) {
        fleet.rememberWakePolicy(home,m.name,r.json.allowWake);
        return { ...base, canWake:base.canWake && r.json.allowWake !== false, samples: r.json };
      }
      return { ...base, status: 'Invalid telemetry response' };
    } catch { return { ...base, status: 'Unreachable' }; }
  }));
}

// All tabs share the same snapshot and the GUI process owns the minute history timer.
export function createActivity({ home, root = projectRoot(process.cwd()), now = Date.now,
  host = createHostSampler(), remote = fleetSamples, queue = scheduler, records = createRecordReader(), speed = generationReader() } = {}) {
  const history = activityHistory(home);
  let timer;
  let current = null, pending = null, details = null, detailsAt = null, machines = [], serverUp = null, localSlots = null;
  const waves = new Set(), resultCache = new Map();
  async function collect() {
    const { entries, cap, hold, availability, worker, cfg } = queue(home);
    rememberWaves(waves, entries, root);
    const sensors = host.read(), at = now();
    if (detailsAt === null || at < detailsAt || at - detailsAt >= 60_000) {
      details = await records(home, root, waves, resultCache);
      detailsAt = at;
    }
    // Live part (every sample, 5 s): fleet workers and this PC's model server.
    [machines, serverUp] = await Promise.all([remote(home, cfg),
      cfg?.server && !(cfg.fleet?.enabled && cfg.fleet.useLocal === false) ? probeUp(cfg.server.host, cfg.server.port) : null]);
    localSlots = null;
    if (serverUp) {
      let apiKey = '';
      try {apiKey = fs.readFileSync(path.resolve(home,cfg.apiKeyFile),'utf8').trim();} catch {}
      localSlots = await serverActivity({apiKey,baseUrl:'http://'+cfg.server.host+':'+cfg.server.port});
    }
    const running = entries.filter(e => e.state === 'running');
    const queued = entries.filter(e => e.state === 'queued');
    const tickets = [...running, ...queued].slice(0, 12).map(e => ({
      agent: String(e.agent || '').slice(0, 60), task: String(e.task || '').slice(0, 100),
      project: path.basename(e.root || ''), state: e.state, since: e.started || e.enq,
    }));
    current = { ...sensors, at, remoteOnly:!!cfg?.fleet?.enabled && cfg.fleet.useLocal === false, project: path.basename(root), detailsAt, machines, serverUp,
      running: running.length, queued: queued.length, capacity: cap, worker, availability, hold, tickets,
      generation: speed(home), ...details };
    try {
      history.record('local', at, sensors, { slots: running.length, capacity: cap, modelSlots:localSlots?.busyCount ?? (serverUp === false ? 0 : null), modelCapacity:localSlots?.capacity, queued: queued.length, tps: current.generation?.tps });
      for (const m of machines) if (m.samples) history.record(m.name, at, m.samples, m.samples);
    } catch (err) { current.historyError = err.message; }
    return current;
  }
  function snapshot() {
    if (pending) return pending;
    if (current && now() >= current.at && now() - current.at < INTERVAL) return Promise.resolve(current);
    pending = collect().finally(() => { pending = null; });
    return pending;
  }
  snapshot.history = history.read;
  snapshot.start = () => {
    const tick = () => snapshot().catch(e => console.error('Activity sampling failed', e.message));
    tick();
    timer = setInterval(tick, 60_000);
    timer.unref();
  };
  snapshot.invalidate = () => { current = null; detailsAt = null; };
  snapshot.close = () => { clearInterval(timer); host.stop(); };
  return snapshot;
}
