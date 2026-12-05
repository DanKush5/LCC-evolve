import { resolveConfig, readUser, writeUser, hwFingerprint, HOME, setKey, getKey } from './config.mjs';
import { probeHardware, readGgufMeta, kvBytesPerToken } from './hwprobe.mjs';
import { applyCalibration, stage, stageKey, saveStage, onBattery, exclusiveCalibration } from './calibration-state.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { sweepCalibration } from './calsweep.mjs';
import { makeTrialRunner, makeConcurrencyProbe } from './caltrial.mjs';

const MB = 1024 * 1024;
const FALLBACK_KV_BYTES_PER_TOKEN = 100 * 1024;
const P95_TASK_CTX = 24000; // quick mode assumes this per-task context
const HEALTH_TIMEOUT_MS = 1500;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * sweepPreflight({ cfg, hw, port, meta, fetchFn=fetch }) -> { ok, message }
 * Fail if:
 *   - cfg.server.port or sweep port doesn't answer /health within HEALTH_TIMEOUT_MS
 *   - hw.gpu.freeMB < 0.6 * (model size MB + overhead)
 */
export function sweepPreflight({ cfg, hw, port, meta, fetchFn = fetch }) {
  const modelMB = meta?.fileBytes ? meta.fileBytes / MB : 0;
  const overheadMB = 700 + 0.35 * 512; // default ubatch=512
  const requiredMB = modelMB + overheadMB;
  const freeMB = hw?.gpu?.freeMB ?? 0;

  if (freeMB < 0.6 * requiredMB) {
    return { ok: false, message: `VRAM insufficient: free ${freeMB} MB < 60% of required ${Math.round(requiredMB)} MB` };
  }

  const targetPort = cfg?.server?.port ?? port;
  const healthCheck = async () => {
    try {
      const res = await fetchFn(`http://127.0.0.1:${targetPort}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  };

  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve({ ok: false, message: `health check timed out for port ${targetPort}` }), HEALTH_TIMEOUT_MS);

    const checkHealth = async () => {
      try {
        const busy = await healthCheck();
        clearTimeout(timeout);
        resolve({ ok: !busy, message: busy ? `A model server is already running on port ${targetPort} (and holds GPU memory). Run \`lc stop\`, then \`lc calibrate\` again, or use \`lc calibrate --quick\`.` : '' });
      } catch (e) {
        clearTimeout(timeout);
        resolve({ ok: false, message: `health check error: ${e.message}` });
      }
    };

    checkHealth();
  });
}

// Write compact.thresholdTokens as a cap if effective cfg has it and it's not locked
export function writeCompactThresholdTokens(ctx, maxActiveTasks, cfg, home) {
  if (cfg?.locked?.includes('compact.thresholdTokens')) return;
  const effective = getKey(cfg, 'compact.thresholdTokens');
  if (effective === undefined) return;
  const cap = Math.floor(ctx / maxActiveTasks * 0.5);
  const newVal = Math.min(Number(effective), cap);
  if (newVal < Number(effective)) {
    const user = readUser(home);
    setKey(user, 'compact.thresholdTokens', newVal);
    writeUser(user, home);
  }
}

function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

function unflatten(flat) {
  const out = {};
  for (const [k, v] of Object.entries(flat)) setKey(out, k, v);
  return out;
}

/**
 * quickValues({ hw, meta, cfg }) -> { values, flat, estimates, notes, vramSplit, maxActiveTasks }
 * Pure. hw is the hardware probe shape (gpu:{name,vramMB}|null, ramMB, freeRamMB, cpu:{cores,threads}).
 * meta is readGgufMeta output (or null). cfg is resolveConfig output.
 * maxActiveTasks computed from parallel and honoured if locked; ctx floor = maxActiveTasks x 24000 x 1.2 (+15%) rounded up to 4096, clipped by VRAM fit.
 */
export function quickValues({ hw, meta, cfg }) {
  const notes = [];
  const limits = cfg?.limits || {};
  const srv = cfg?.server || {};
  const vm = cfg?.vm || {};
  const locked = cfg?.locked || [];
  const hasGpu = !!hw?.gpu && (hw.gpu.vramMB ?? 0) > 0;

  const modelMB = meta?.fileBytes ? meta.fileBytes / MB : 0;
  const kvPerTok = (meta && kvBytesPerToken(meta, srv.cacheTypeK, srv.cacheTypeV)) || FALLBACK_KV_BYTES_PER_TOKEN;
  if (!meta) notes.push('model metadata unavailable: using fallback KV size');
  const ramMB = hw?.ramMB ?? 0;
  const ramGB = ramMB / 1024;
  const ramBudgetMB = Math.max(0,
    ramMB * (limits.maxRamPct ?? 80) / 100
    - (limits.reserveRamMB ?? 0)
    - (vm.count > 0 ? vm.count * (vm.memoryMB ?? 0) : 0)
    - (srv.ngl === 0 ? modelMB : 0));
  const cacheRamMB = ramBudgetMB < 2048 ? 0 : clamp(Math.floor(ramBudgetMB * 0.6 / 1024) * 1024, 0, 24576);

  const threads = Math.max(1, Math.min(
    hw?.cpu?.cores ?? 1,
    limits.maxThreads ?? Infinity,
    Math.floor((hw?.cpu?.threads ?? 1) * (limits.maxCpuPct ?? 100) / 100)));

  let ngl = srv.ngl, flashAttn = srv.flashAttn, ubatch, batch, parallel, ctx, maxActiveTasks, vramMB = 0, vramSplit = null;

  if (hasGpu) {
    const vramCap = Math.min(hw.gpu.vramMB * (limits.maxVramPct ?? 90) / 100, limits.maxVramMB ?? Infinity);
    ubatch = vramCap >= 10000 ? 2048 : vramCap >= 6000 ? 1024 : 512;
    batch = Math.max(2048, ubatch);
    const overheadMB = 700 + 0.35 * ubatch;
    const kvBudgetMB = Math.max(0, vramCap - modelMB - overheadMB);
    const ctxFit = clamp(Math.floor(kvBudgetMB * MB / kvPerTok / 4096) * 4096, 8192, 16 * 32768);
    // maxActiveTasks from VRAM-fit parallel (avoids circularity with ctx), honoured if locked
    // Quick-mode parallel = clamp(floor(ctxTotal/16384), 1, 12). Only when ctxTotal/12 > 65536 it may rise up to 16.
    const parallelFit = clamp(Math.floor(ctxFit / 16384), 1, 12);
    maxActiveTasks = locked.includes('coordination.maxActiveTasks')
      ? Number(getKey(cfg, 'coordination.maxActiveTasks'))
      : clamp(Math.round(parallelFit * 2 / 3), 1, 8);
    // Pool floor: maxActiveTasks x p95 task context x 1.2; quick keeps ctx at floor +15%, capped by VRAM fit.
    const floorTok = maxActiveTasks * P95_TASK_CTX * 1.2;
    ctx = Math.min(Math.ceil(floorTok * 1.15 / 4096) * 4096, ctxFit);
    if (ctx < floorTok) notes.push(`warning: ctx ${ctx} below KV pool floor ${Math.round(floorTok)} (VRAM limited)`);
    parallel = clamp(Math.floor(ctx / 16384), 1, 12);
    if (ctx / 12 > 65536) parallel = Math.min(16, Math.floor(ctx / 32768));
    const kvMB = ctx * kvPerTok / MB;
    vramMB = Math.round(modelMB + overheadMB + kvMB);
    if (vramMB > vramCap) notes.push(`warning: estimated VRAM ${vramMB} MB exceeds cap ${Math.round(vramCap)} MB`);
    vramSplit = { modelMB: Math.round(modelMB), kvMB: Math.round(kvMB), computeMB: Math.round(overheadMB), headroomMB: Math.round(Math.max(0, vramCap - vramMB)), capMB: Math.round(vramCap) };
  } else {
    // CPU-only: RAM must hold model + KV within the RAM budget.
    ngl = 0;
    flashAttn = 'auto';
    ubatch = 512;
    batch = 2048;
    const kvBudgetMB = Math.max(0, ramBudgetMB - modelMB);
    const ctxFit = Math.floor(kvBudgetMB * MB / kvPerTok / 16384) * 16384;
    parallel = clamp(Math.floor(ctxFit / 16384), 1, 4);
    ctx = parallel * 16384;
    maxActiveTasks = locked.includes('coordination.maxActiveTasks')
      ? Number(getKey(cfg, 'coordination.maxActiveTasks'))
      : clamp(Math.round(parallel * 2 / 3), 1, 8);
  }

  const values = {
    server: {
      ctx,
      parallel,
      ubatch,
      batch,
      ngl,
      flashAttn,
      threads,
      cacheRamMB,
      cacheReuseTokens: srv.cacheReuseTokens ?? 0,
      cacheTypeK: srv.cacheTypeK,
      cacheTypeV: srv.cacheTypeV,
      kvUnified: srv.kvUnified,
    },
    coordination: { maxActiveTasks },
    power: {
      recycleAboveGB: Math.max(4, Math.round(ramGB * 0.58)),
      recycleGrowthGB: Math.max(2, Math.round(ramGB * 0.1)),
    },
  };

  // Locked keys keep their effective cfg value and are never changed.
  for (const key of locked) {
    const v = getKey(cfg, key);
    if (v !== undefined) setKey(values, key, v);
  }

  const estimates = {
    vramMB,
    kvMBPerToken: kvPerTok / MB,
    ramMB: hasGpu ? cacheRamMB : Math.round(modelMB + ctx * kvPerTok / MB),
  };
  if (vramSplit) estimates.vramSplit = vramSplit;

  return { values, flat: flatten(values), estimates, notes, vramSplit, maxActiveTasks };
}

/**
 * estimateVramMB(candidate, hw, meta): VRAM for a candidate flat map ('server.ctx' etc.).
 * Same formula as quickValues: modelMB + overheadMB + ctx*kvPerTok/2^20.
 */
export function estimateVramMB(candidate, hw, meta) {
  const get = (k, d) => (candidate && candidate[k] !== undefined ? candidate[k] : d);
  const modelMB = meta?.fileBytes ? meta.fileBytes / MB : 0;
  const kvPerTok = (meta && kvBytesPerToken(meta, get('server.cacheTypeK'), get('server.cacheTypeV'))) || FALLBACK_KV_BYTES_PER_TOKEN;
  const overheadMB = 700 + 0.35 * get('server.ubatch', 512);
  return Math.round(modelMB + overheadMB + get('server.ctx', 32768) * kvPerTok / MB);
}

/**
 * runCalibration({ mode, minutes, port, dryRun, signal, onProgress, home, hw, exec, exeArgs, modelId }) -> { values, score, trials, mode, table }
 * mode 'quick': fast estimate only
 * mode 'sweep': coordinate descent over tunables with real trials
 * mode 'sweep-partial': sweep interrupted early
 * mode 'sweep-failed': sweep failed (kept as 'quick' for safety)
 * async function.
 */
export function runCalibration(opts = {}) {
  if (opts.dryRun) return calibrate(opts);
  return exclusiveCalibration(opts.home || HOME,()=>calibrate(opts));
}
async function calibrate(opts) {
  let mode = opts.mode ?? 'quick';
  const home = opts.home || HOME;
  const hw = opts.hw ?? probeHardware({ home, refresh: true, exec: opts.exec, exeArgs: opts.exeArgs }); // fresh: free VRAM changes when servers stop
  const hwFp = hwFingerprint(hw);

  const cfg = resolveConfig({ home, hw });
  if (cfg.fleet?.enabled && cfg.fleet.useLocal === false) return {error:'Calibrate the local model on each worker PC'};
  if (mode === 'sweep' && onBattery()) return {error:'Connect AC power before running the full sweep'};
  const modelId = opts.modelId || cfg.server.modelId;
  if (!modelId) return { error: 'modelId required' };

  const notes = [];
  let meta = null;
  try {
    meta = readGgufMeta(cfg.server.model);
  } catch (e) {
    notes.push(`model metadata error: ${e.message}`);
  }
  if (!meta && !notes.length) notes.push('model metadata not found (using defaults)');

  if (mode === 'quick') {
    const quick = quickValues({ hw, meta, cfg });
    const notesAll = [...notes, ...quick.notes];

    const oldFlat = flatten({ server: cfg.server, coordination: cfg.coordination || {}, power: cfg.power || {} });
    const table = [];
    for (const [key, newVal] of Object.entries(quick.flat)) {
      const oldVal = oldFlat[key];
      if (oldVal === newVal) continue;
      const deltaPct = typeof oldVal === 'number' && oldVal !== 0 && typeof newVal === 'number'
        ? ((newVal - oldVal) / oldVal) * 100 : undefined;
      table.push({ key, old: oldVal, new: newVal, deltaPct });
    }

    const score = quick.values.server.parallel * quick.values.server.ctx;
    const result = {
      values: quick.values,
      score,
      trials: 0,
      mode,
      table,
      hw: hwFp,
      modelId,
      estimates: quick.estimates,
      locked: cfg.locked || [],
      notes: notesAll,
    };

    result.vramSplit = quick.vramSplit;
    if (!opts.dryRun) applyCalibration(home,result);

    return result;
  }

  // Sweep mode
  if (mode !== 'sweep' && mode !== 'sweep-partial') {
    return { error: `unknown mode: ${mode}` };
  }

  // Preflight
  const preflight = await sweepPreflight({ cfg, hw, port: opts.port, meta, fetchFn: opts.fetchFn });
  if (!preflight.ok) {
    return { error: preflight.message };
  }

  const trialPort = opts.port ?? 8099;
  if (trialPort !== cfg.server.port) {
    try {
      const response = await (opts.fetchFn || fetch)(`http://127.0.0.1:${trialPort}/health`,{signal:AbortSignal.timeout(1200)});
      if (response) return {error:'Trial port '+trialPort+' is occupied. Choose another --port.'};
    } catch {}
  }

  // Quick values for baseline
  const quick = quickValues({ hw, meta, cfg });
  const startFlat = { ...quick.flat, 'coordination.maxActiveTasks': quick.maxActiveTasks };

  // Estimate closure for VRAM/RAM caps
  // Default caps from hardware when not given; undefined caps would reject every candidate.
  const vramCapMB = opts.vramCapMB ?? Math.min(cfg.limits?.maxVramMB ?? Infinity,
    hw.gpu?.freeMB ? hw.gpu.freeMB * 0.94 : Infinity,
    hw.gpu?.vramMB ? hw.gpu.vramMB * (cfg.locked.includes('limits.maxVramPct') || cfg.sources['limits.maxVramPct'] === 'user' ? cfg.limits.maxVramPct : 94) / 100 : Infinity);
  const ramCapMB = opts.ramCapMB ?? (hw?.ramMB ? hw.ramMB * (cfg.limits?.maxRamPct ?? 80) / 100 : Number.POSITIVE_INFINITY);
  const estimate = (flat) => {
    const est = estimateVramMB(flat, hw, meta);
    // Pre-filter RAM = prompt-cache RAM of the candidate (the trial measures real process RAM). Total machine RAM here rejected every candidate.
    const cacheRam = Number(flat['server.cacheRamMB'] ?? flat.server?.cacheRamMB);
    return { vramMB: est, ramMB: Number.isFinite(cacheRam) ? cacheRam : 0, vramCapMB, ramCapMB };
  };

  const budgetMs = Math.max(1, Math.round((opts.minutes ?? 20) * 60000));
  if (!Number.isFinite(budgetMs) || budgetMs > 120 * 60000) return {error:'Sweep duration must be within 120 minutes'};
  const signal = AbortSignal.any([AbortSignal.timeout(budgetMs), opts.signal].filter(Boolean));
  const signature = stageKey(home,hwFp,cfg.server.model);
  const prior = !opts.dryRun && stage(home,'progress');
  if (!opts.dryRun) saveStage(home,'run-backup',{signature,user:readUser(home)});
  // Build runner and probe
  const runner = makeTrialRunner({
    cfg,
    signal,
    port: opts.port,
    exeArgs: opts.exeArgs,
    apiKey: opts.apiKey,
    exec: opts.exec,
    home,
    vramCapMB,
    ramCapMB,
  });
  const probe = makeConcurrencyProbe({
    cfg,
    signal,
    port: opts.port,
    exeArgs: opts.exeArgs,
    apiKey: opts.apiKey,
    exec: opts.exec,
    vramCapMB,
    ramCapMB,
    home,
  });



  const sweepResult = await sweepCalibration({
    start: startFlat,
    locked: cfg.locked || [],
    limits: { ...cfg.limits, cores: Math.min(hw.cpu?.cores || 1,cfg.limits.maxThreads || Infinity),
      logical:Math.min(hw.cpu?.threads || 1,cfg.limits.maxThreads || Infinity,Math.max(1,Math.floor((hw.cpu?.threads || 1)*cfg.limits.maxCpuPct/100))) },
    resume:prior?.signature===signature ? prior.progress : null,
    onStage: opts.dryRun ? undefined : progress=>saveStage(home,'progress',{signature,progress}),
    estimate,
    runTrial: runner.runTrial,
    measureConcurrency: (flat, level) => probe(flat, level),
    budgetMs,
    signal,
    onProgress: opts.onProgress,
  });

  if (opts.signal?.aborted) return {error:'Calibration stopped. Completed stages are available to resume.'};
  if (!(sweepResult.bestScore > 0)) return {error:'No successful throughput measurement. Previous settings retained.'};
  mode = sweepResult.mode;
  const sweepMode = sweepResult.mode;
  const bestFlat = sweepResult.best;

  // Convert best flat to values
  let values = unflatten(bestFlat);

  const notesAll = [...notes, ...quick.notes];
  if (sweepMode === 'sweep-failed') {
    // Keep quick values and mode 'quick'
    values = quick.values;
    notesAll.push(`sweep failed: ${sweepResult.trials.some(t => !t.ok) ? 'trial failures' : 'no valid candidates'}`);
    mode = 'quick';
  }

  if (!cfg.locked.includes('limits.maxVramPct') && cfg.sources['limits.maxVramPct'] !== 'user' && hw.gpu?.vramMB)
    setKey(values,'limits.maxVramPct',Math.max(1,Math.min(94,Math.floor(100*vramCapMB/hw.gpu.vramMB))));
  // Compute score
  const score = sweepResult.bestScore;

  // Build table: old vs new with deltaPct
  const table = [];
  for (const [key, newVal] of Object.entries(flatten(values))) {
    const oldVal = getKey(cfg,key);
    if (oldVal === newVal) continue;
    const deltaPct = typeof oldVal === 'number' && oldVal !== 0 && typeof newVal === 'number'
      ? ((newVal - oldVal) / oldVal) * 100 : undefined;
    table.push({ key, old: oldVal, new: newVal, deltaPct });
  }

  // Log trials to state/calibration/<iso>.jsonl
  if (!opts.dryRun && sweepResult.trials.length > 0) {
    const trialDir = path.join(home, 'state', 'calibration');
    if (!fs.existsSync(trialDir)) fs.mkdirSync(trialDir, { recursive: true });
    const iso = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
    const logPath = path.join(trialDir, `${iso}.jsonl`);
    const lines = sweepResult.trials.map(t => JSON.stringify(t)).join('\n');
    fs.writeFileSync(logPath, lines + '\n');
  }

  const result = {
    values,
    score,
    trials: sweepResult.trials.length,
    mode,
    table,
    hw: hwFp,
    modelId,
    estimates: { vramMB: estimateVramMB(bestFlat, hw, meta), ramMB: bestFlat['server.ram'] ?? hw?.ramMB ?? 0 },
    locked: cfg.locked || [],
    notes: notesAll,
  };

  const winner = sweepResult.trials.findLast(t => t.ok && t.bench && t.score === score);
  result.bench = winner?.bench || null;
  result.estimates.ramMB = winner?.ramMB ?? quick.estimates.ramMB;
  result.throughputBySlots = sweepResult.throughputBySlots;
  result.estimates.headroomMB = hw.gpu?.freeMB == null ? null : Math.max(0,hw.gpu.freeMB-result.estimates.vramMB);
  if (!opts.dryRun) {
    applyCalibration(home,result);
    if (!signal.aborted) saveStage(home,'progress',null);
  }

  return result;
}

/**
 * main(argv): CLI entry. Returns exit code 0 or 1.
 * async function.
 */
export async function main(argv) {
  const args = argv;
  const opts = { mode: 'quick', dryRun: false, json: false, minutes: 20, port: 8099 };
  let help = false;
  let signal = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--quick') opts.mode = 'quick';
    else if (a === '--sweep') opts.mode = 'sweep';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--measure') opts.measure = true;
    else if (a === '--minutes') opts.minutes = Number(args[++i]);
    else if (a === '--port') opts.port = Number(args[++i]);
    else if (a === '--help' || a === '-h') help = true;
    else {
      console.error(`Unknown option: ${a}`);
      printHelp();
      return 1;
    }
  }

  if (help) {
    printHelp();
    return 0;
  }

  // SIGINT handler for sweep mode (keep a reference so finally can remove it)
  const abortController = new AbortController();
  signal = abortController.signal;
  const onSigint = () => {
    console.log('\nInterrupted. Aborting...');
    abortController.abort();
  };

  try {
    process.on('SIGINT', onSigint);
    const result = await runCalibration({ ...opts, home: HOME, signal });
    if (result.error) {
      console.error(result.error);
      return 1;
    }

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    if (result.table.length === 0) {
      console.log('No configuration changes.');
    } else {
      console.log('Key                    | Old        | New        | Delta');
      for (const d of result.table) {
        const fOld = d.old === undefined ? 'N/A' : String(d.old);
        const fNew = d.new === undefined ? 'N/A' : String(d.new);
        const fDelta = d.deltaPct === undefined ? 'N/A' : `${d.deltaPct > 0 ? '+' : ''}${d.deltaPct.toFixed(1)}%`;
        console.log(`${d.key.padEnd(22)} | ${fOld.padEnd(10)} | ${fNew.padEnd(10)} | ${fDelta}`);
      }
    }
    console.log(`VRAM estimate: ${result.estimates.vramMB} MB`);
    if (result.vramSplit) {
      console.log('VRAM split:');
      console.log(`  modelMB: ${result.vramSplit.modelMB} MB`);
      console.log(`  kvMB: ${result.vramSplit.kvMB} MB`);
      console.log(`  computeMB: ${result.vramSplit.computeMB} MB`);
      console.log(`  headroomMB: ${result.vramSplit.headroomMB} MB`);
      console.log(`  capMB: ${result.vramSplit.capMB} MB`);
    }
    // If resolveConfig after writing exposes orchestration, print leads/tasksPerWave
    try {
      const cfg = resolveConfig({ home: HOME });
      if (cfg.orchestration) {
        console.log('Orchestration:');
        console.log(`  leads: ${cfg.orchestration.leads}`);
        console.log(`  tasksPerWave: ${cfg.orchestration.tasksPerWave}`);
      }
    } catch (e) {
      // Ignore errors reading config after write
    }
    for (const n of result.notes) console.log(`  - ${n}`);
    if (opts.measure && !opts.dryRun) { // one button: capability test right after a SUCCESSFUL calibration (a failure here keeps the calibration)
      const { chainMeasure, realEffects } = await import('./calchain.mjs');
      const r = await chainMeasure({ calibration: { state: 'done', error: null }, signal, ...(await realEffects(HOME)), onStatus: s => console.log(s.msg) });
      if (r.state !== 'done') { console.error('calibration saved, but the capability test did not finish: ' + (r.error || r.state)); return 1; }
    }
    return 0;
  } finally {
    // Remove SIGINT listener
    process.removeListener('SIGINT', onSigint);
  }
}

function printHelp() {
  console.log(`usage: lc calibrate [options]

Options:
  --measure     After a successful calibration run lc model measure (starts the server if it is down)
  --quick       Run quick calibration (default)
  --sweep       Run sweep calibration with real trials
  --dry-run     Don't write user.json
  --json        Output JSON instead of table
  --minutes N   Sweep duration in minutes (default: 20)
  --port N      Server port for trials (default: 8099)
  --help, -h    Show this help
`);
}
