import path from 'node:path';
import fs from 'node:fs';
import { probeUp } from './gui-http.mjs';
import { createHostSampler } from './host-samples.mjs';
import { localPolicy, serviceStatus } from './availability.mjs';
import { resolveConfig } from './config.mjs';
import { queueState, readDrain } from './coord.mjs';
import { workerLocal } from './gui-fleet.mjs';
import * as fleet from './fleet.mjs';
import { decodeTpsFromLog, tailFile } from './monitor-probes.mjs';
import { createRecordReader, rememberWaves } from './gui-activity-records.mjs';

const INTERVAL = 15_000;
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
  const worker = local ? { running: local.running, inflight: local.inflight, jobs: local.jobs } : null;
  return { entries, cap, worker, cfg, availability: serviceStatus(home, localPolicy(cfg, home)), hold: hold ? String(hold.reason || 'Draining').slice(0, 160) : null };
}

function generationReader() {
  let previous;
  return home => {
    const file = path.join(home, 'logs', 'server.log');
    try {
      const stat = fs.statSync(file);
      if (!previous || previous.logAt !== stat.mtimeMs || previous.size !== stat.size) {
        previous = { logAt: stat.mtimeMs, size: stat.size, tps: decodeTpsFromLog(tailFile(file, 128 * 1024), 5) };
      }
      return { logAt: previous.logAt, tps: previous.tps };
    } catch { previous = null; return { logAt: null, tps: null }; }
  };
}

async function fleetSamples(home, cfg) {
  if (!cfg || !fleet.enabled(cfg)) return [];
  const key = fleet.readKey(home, cfg);
  return Promise.all(fleet.fleetOpts(cfg).machines.map(async m => {
    if (!key) return { name: m.name, status: 'Fleet key missing' };
    try {
      const r = await fleet.request(fleet.machineUrl(m) + '/telemetry', { key, timeoutMs: 2000, signal: AbortSignal.timeout(2000) });
      if (r.status === 401) return { name: m.name, status: 'Fleet key rejected' };
      if (r.status === 404) return { name: m.name, status: 'Worker telemetry unavailable' };
      if (r.status === 200 && Number.isFinite(r.json?.at) &&
          ['cpuPct', 'gpuPct', 'ramGiB', 'vramGiB'].every(k => Number.isInteger(r.json.averages?.[k]?.count) &&
            (r.json.averages[k].mean === null || Number.isFinite(r.json.averages[k].mean)))) {
        return { name: m.name, samples: r.json };
      }
      return { name: m.name, status: 'Invalid telemetry response' };
    } catch { return { name: m.name, status: 'Unreachable' }; }
  }));
}

// Shared by all authenticated viewers of one GUI server. Reads are demand driven:
// tabs do not start separate samplers and closing the dashboard stops the probes.
export function createActivity({ home, root = projectRoot(process.cwd()), now = Date.now,
  host = createHostSampler(), remote = fleetSamples, queue = scheduler, records = createRecordReader(), speed = generationReader() } = {}) {
  let current = null, pending = null, details = null, detailsAt = null, machines = [], serverUp = null;
  const waves = new Set(), resultCache = new Map();
  async function collect() {
    const { entries, cap, hold, availability, worker, cfg } = queue(home);
    rememberWaves(waves, entries, root);
    const sensors = host.read(), at = now();
    if (detailsAt === null || at < detailsAt || at - detailsAt >= 60_000) {
      [details, machines, serverUp] = await Promise.all([records(home, root, waves, resultCache), remote(home, cfg),
        cfg?.server ? probeUp(cfg.server.host, cfg.server.port) : null]);
      detailsAt = at;
    }
    const running = entries.filter(e => e.state === 'running');
    const queued = entries.filter(e => e.state === 'queued');
    const tickets = [...running, ...queued].slice(0, 12).map(e => ({
      agent: String(e.agent || '').slice(0, 60), task: String(e.task || '').slice(0, 100),
      project: path.basename(e.root || ''), state: e.state, since: e.started || e.enq,
    }));
    current = { ...sensors, at, project: path.basename(root), detailsAt, machines, serverUp,
      running: running.length, queued: queued.length, capacity: cap, worker, availability, hold, tickets,
      generation: speed(home), ...details };
    return current;
  }
  function snapshot() {
    if (pending) return pending;
    if (current && now() >= current.at && now() - current.at < INTERVAL) return Promise.resolve(current);
    pending = collect().finally(() => { pending = null; });
    return pending;
  }
  snapshot.close = host.stop;
  return snapshot;
}
