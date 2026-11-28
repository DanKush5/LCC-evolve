// caltrial.mjs - Real server trial runner for lc-kit
// Exports: makeTrialRunner, makeConcurrencyProbe, startServer

import { fork, execSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildServerArgs } from './config.mjs';
import { runBenchload } from './benchload.mjs';

/**
 * Start a server process from config.
 * @param {Object} cfg - effective config; cfg.server.exe is the llama-server binary
 * @param {Object} flat - flat config object with server.* keys (candidate overrides)
 * @param {string} model - model path
 * @param {number} port - server port
 * @param {Array<string>} exeArgs - extra executable arguments (placed before the model flags)
 * @returns {{ proc: ChildProcess, stop: () => Promise<void> }}
 */
export function startServer({
  cfg,
  flat,
  model,
  port,
  exeArgs = [],
} = {}) {
  // candidates are flat ('server.ctx': n); nested flat.server also accepted
  const flatServer = Object.fromEntries(Object.entries(flat || {}).filter(([k]) => k.startsWith('server.')).map(([k, v]) => [k.slice(7), v]));
  const sv = { ...cfg?.server, ...flat?.server, ...flatServer };
  const args = [
    ...exeArgs,
    '-m', model, '--host', '127.0.0.1', '--port', String(port),
    '-c', String(sv.ctx), '-np', String(sv.parallel), '--threads', String(sv.threads),
    ...buildServerArgs({ host: '127.0.0.1', port, ...sv }),
  ];

  const proc = fork(new URL('./calibration-watchdog.mjs',import.meta.url),[],{
    execArgv:[],stdio:['ignore','ignore','pipe','ipc'],windowsHide:true
  });
  let modelPid;
  const closed = new Promise(resolve => {
    proc.once('exit',resolve);
    proc.once('error',resolve);
  });
  proc.on('message',m=>{if(m?.pid)modelPid=m.pid;});
  const send = msg => { if(proc.connected)proc.send(msg,()=>{}); };
  send({exe:sv.exe,args});
  const heartbeat=setInterval(()=>send('alive'),3000);
  closed.then(()=>clearInterval(heartbeat));
  let stderrLines = [];
  proc.on('error', (e) => stderrLines.push(String(e)));
  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderrLines.push(text);
    if (stderrLines.length > 20) {
      stderrLines = stderrLines.slice(-20);
    }
  });

  return {
    proc,
    modelPid:()=>modelPid,
    stop: async () => { send('stop'); await closed; },
    getStderr: () => stderrLines.join('\n'),
  };
}

/**
 * Get VRAM usage from nvidia-smi (largest GPU).
 * @param {(cmd: string, args: string[]) => string|null} [exec]
 * @returns {number|null}
 */
// Free dedicated VRAM (MB) or null. On Windows a server that does not fit spills into shared system memory
// silently (dedicated shows ~full, speed collapses), so trials are rejected when free VRAM drops below SPILL_MARGIN_MB.
export const SPILL_MARGIN_MB = 300;
function getFreeVramMB(exec) {
  try {
    const run = exec ?? ((c, a) => execFileSync(c, a, { encoding: 'utf8' }));
    const out = run('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits']);
    if (!out) return null;
    const v = out.split('\n').map(x => parseInt(x.trim(), 10)).filter(Number.isFinite);
    return v.length ? Math.min(...v) : null;
  } catch { return null; }
}
function getVramMB(exec) {
  try {
    const run = exec ?? ((c, a) => execFileSync(c, a, { encoding: 'utf8' }));
    const args = run('nvidia-smi', [
      '--query-gpu=memory.used',
      '--format=csv,noheader,nounits',
    ]);
    if (!args) return null;
    const usedMBs = args.split('\n').map(s => parseInt(s.trim(), 10) || null).filter(m => m !== null);
    if (usedMBs.length === 0) return null;
    return Math.max(...usedMBs);
  } catch {
    return null;
  }
}

/**
 * Get RAM usage from tasklist on Windows, otherwise 0.
 * @param {number} pid - process ID
 * @returns {number}
 */
function getRamMB(pid) {
  if (os.platform() === 'win32') {
    try {
      const output = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: 'utf8' });
      // CSV row: "Image","PID","Session","Session#","Mem Usage" e.g. "123,456 K"
      const m = output.match(/"([\d.,\s]+)\s*K"/);
      if (m) return parseInt(m[1].replace(/\D/g, ''), 10) / 1024;
    } catch {
      // Ignore errors
    }
  }
  return 0;
}

const fetchHealth = async (targetPort) => {
  try {
    const res = await fetch(`http://127.0.0.1:${targetPort}/health`, {signal:AbortSignal.timeout(1200)});
    return res.status === 200;
  } catch {
    return false;
  }
};

/**
 * Start server and wait for health.
 * @param {Object} opts
 * @param {Object} opts.cfg - effective config
 * @param {Object} opts.flat - flat config
 * @param {number} opts.port - server port
 * @param {Array<string>} [opts.exeArgs=[]] - extra executable arguments
 * @param {(cmd: string, args: string[]) => string|null} [opts.exec] - injectable exec function
 * @param {number} [opts.startTimeoutSec=60]
 * @returns {Promise<{ ok: boolean, reason: string, vramMB: number, ramMB: number, stop: () => Promise<void> }>}
 */
async function startServerWithHealth({ cfg, flat, port, exeArgs = [], exec, signal, startTimeoutSec = 60 }) {
  const model = flat.server?.model ?? cfg?.server?.model;
  if (!model) {
    return { ok: false, reason: 'missing server.model', vramMB: 0, ramMB: 0, stop: async () => {} };
  }

  // Measure baseline VRAM before spawn
  const baselineVramMB = getVramMB(exec) ?? 0;

  const { proc: p, stop, getStderr, modelPid } = startServer({ cfg, flat, model, port, exeArgs });

  // Poll for health; abort early if the process exits
  const start = Date.now();
  while (!signal?.aborted && Date.now() - start < startTimeoutSec * 1000) {
    if (p.exitCode !== null || p.signalCode !== null) {
      const lastLine = (getStderr() || '').trim().split('\n').pop();
      return { ok: false, reason: `server exited (${p.exitCode ?? p.signalCode}): ${lastLine}`, vramMB: 0, ramMB: 0, stop };
    }
    if (await fetchHealth(port)) {
      // Server is healthy
      const vramMB = getVramMB(exec) ?? 0;
      const ramMB = modelPid() ? getRamMB(modelPid()) : 0;
      const freeMB = getFreeVramMB(exec);
      if (freeMB !== null && freeMB < SPILL_MARGIN_MB) {
        await stop();
        return { ok: false, reason: `VRAM full (${freeMB} MB free): would spill into shared memory`, vramMB: vramMB - baselineVramMB, ramMB, stop: async () => {} };
      }
      return { ok: true, reason: '', vramMB: vramMB - baselineVramMB, ramMB, stop };
    }
    await new Promise(r => setTimeout(r, 500));
  }

  // Timeout
  const lastStderr = getStderr?.() || '';
  return { ok: false, reason: `health timeout after ${startTimeoutSec}s: ${lastStderr.slice(0, 200)}`, vramMB: 0, ramMB: 0, stop };
}

/**
 * Make a concurrency probe: starts a server for a flat config and benchmarks it at a level.
 * @param {Object} opts
 * @param {Object} opts.cfg - config object
 * @param {number} [opts.port=8099] - server port
 * @param {Array<string>} [opts.exeArgs=[]] - extra executable arguments
 * @param {string} [opts.apiKey] - API key (optional)
 * @param {(cmd: string, args: string[]) => string|null} [opts.exec] - injectable exec function
 * @param {string} [opts.home] - home directory
 * @param {AbortSignal} [opts.signal]
 * @param {Object} [opts.vramCapMB] - VRAM cap in MB
 * @param {Object} [opts.ramCapMB] - RAM cap in MB
 * @param {number} [opts.startTimeoutSec=60]
 * @param {string} [opts.apiKeyFile] - optional key file (relative to home)
 * @returns {(bestFlat: Object, level: number) => Promise<{ score: number }>}
 */
export function makeConcurrencyProbe({
  cfg,
  port = 8099,
  exeArgs = [],
  apiKey,
  exec,
  home,
  signal,
  vramCapMB,
  ramCapMB,
  startTimeoutSec = 60,
  apiKeyFile,
} = {}) {
  let server = null;

  return async function probe(bestFlat, level) {
    // Cancel previous server if any
    if (server) {
      await server.stop?.();
      server = null;
    }

    const controller = new AbortController();


    try {
      const { ok, vramMB, ramMB, stop } = await startServerWithHealth({ cfg, flat: bestFlat, port, exeArgs, exec, signal, startTimeoutSec });
      server = { stop };

      if (!ok) {
        return { score: 0 };
      }
      if (vramCapMB !== undefined && vramMB > vramCapMB) {
        return { score: 0 };
      }
      if (ramCapMB !== undefined && ramMB > ramCapMB) {
        return { score: 0 };
      }

      const ctx = bestFlat['server.ctx'] ?? bestFlat.server?.ctx ?? cfg.server.ctx;
      const parallel = bestFlat['server.parallel'] ?? bestFlat.server?.parallel ?? cfg.server.parallel;
      const concurrency = Math.min(level,parallel);
      const ctxPerSlot = ctx / parallel;

      const keyFromFile = apiKeyFile && home && fs.existsSync(path.resolve(home, apiKeyFile))
        ? fs.readFileSync(path.resolve(home, apiKeyFile), 'utf8').trim()
        : undefined;

      const bench = await runBenchload({
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: keyFromFile ?? apiKey,
        concurrency,
        ctxPerSlot,
        signal: signal ? AbortSignal.any([signal,controller.signal]) : controller.signal,
      });

      const { genTps, errors, requests, kvFail } = bench;
      // score = aggregate generation tok/s (all slots), penalised for errors / KV failures
      const score = !requests || errors || kvFail || !Number.isFinite(genTps) ? 0 : genTps;

      return { score };
    } finally {
      controller.abort?.();
      await server?.stop?.();
      server = null;
    }
  };
}

/**
 * Make a trial runner that starts a real server per trial.
 * @param {Object} opts
 * @param {Object} opts.cfg - config object
 * @param {number} [opts.port=8099] - server port
 * @param {Array<string>} [opts.exeArgs=[]] - extra executable arguments
 * @param {string} [opts.apiKey] - API key (optional)
 * @param {(cmd: string, args: string[]) => string|null} [opts.exec] - injectable exec function
 * @param {string} [opts.home] - home directory
 * @param {number} [opts.startTimeoutSec=60] - startup timeout in seconds
 * @param {Object} [opts.vramCapMB] - VRAM cap in MB (hard rejection if exceeded)
 * @param {Object} [opts.ramCapMB] - RAM cap in MB (hard rejection if exceeded)
 * @returns {{ runTrial: (flat: Object) => Promise<TrialResult> }}
 */
export function makeTrialRunner({
  cfg,
  port = 8099,
  exeArgs = [],
  apiKey,
  exec,
  home,
  signal,
  startTimeoutSec = 60,
  vramCapMB,
  ramCapMB,
} = {}) {
  /**
   * Run a trial with a flat config.
   * @param {Object} flat - flat config
   * @returns {Promise<TrialResult>}
   */
  async function runTrial(flat) {
    const { ok, reason, vramMB, ramMB, stop } = await startServerWithHealth({ cfg, flat, port, exeArgs, exec, signal, startTimeoutSec });

    // Every early return must stop the server, or it keeps holding the port for the next trial.
    if (!ok) {
      await stop();
      return { score: 0, ok: false, reason, vramMB, ramMB, bench: null };
    }

    // Hard rejection if caps exceeded
    if (vramCapMB !== undefined && vramMB > vramCapMB) {
      await stop();
      return { score: 0, ok: false, reason: `vramMB ${vramMB} > cap ${vramCapMB}`, vramMB, ramMB, bench: null };
    }
    if (ramCapMB !== undefined && ramMB > ramCapMB) {
      await stop();
      return { score: 0, ok: false, reason: `ramMB ${ramMB} > cap ${ramCapMB}`, vramMB, ramMB, bench: null };
    }

    // Candidates are flat ('server.ctx'); accept nested too. Fall back to the effective config.
    const pick = (k) => flat[k] ?? k.split('.').reduce((o, p) => (o == null ? o : o[p]), flat) ?? k.split('.').reduce((o, p) => (o == null ? o : o[p]), cfg);
    const ctx = Number(pick('server.ctx')), parallel = Math.max(1, Number(pick('server.parallel')) || 1), kvUnified = pick('server.kvUnified') !== false;
    const maxActiveTasks = Number(pick('coordination.maxActiveTasks')) || parallel;
    const concurrency = Math.min(parallel, maxActiveTasks);
    const ctxPerSlot = kvUnified ? ctx / parallel : ctx;

    try {
      const bench = await runBenchload({
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey,
        signal,
        concurrency,
        ctxPerSlot,
      });

      const { genTps, errors, requests, kvFail } = bench;
      // score = aggregate generation tok/s (all slots), penalised for errors / KV failures
      const score = !requests || errors || kvFail || !Number.isFinite(genTps) ? 0 : genTps;

      return { score, ok: score > 0, reason: score > 0 ? '' : 'Benchmark failed', vramMB, ramMB, bench };
    } finally {
      await stop();
    }
  }

  return { runTrial };
}
