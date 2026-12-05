import { createHostSampler } from './host-samples.mjs';
import { undoCalibration, stage, onBattery } from './calibration-state.mjs';
import { readUser, resolveConfig } from './config.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { chainMeasure, realEffects } from './calchain.mjs';
const run = promisify(execFile);
let _cache = null;

// deps (tests): { chain, serverUp, ensureServer, measureFn } replace the real server/eval effects.
export function createCalibrator(home, deps = {}) {
  const state = {
    state: 'idle',
    mode: null,
    startedAt: null,
    events: [],
    nextIndex: 0,
    best: null,
    result: null,
    error: null,
    controller: null,
    running: false,
    samples: [],
    measure: null,
    measureCtl: null,
  };
  // One button: after a calibration ends, the capability test runs directly after it (only when it succeeded).
  // The measure never changes or undoes the saved calibration; its own failure is shown as measure.state = 'error'.
  async function afterCalibration(cal) {
    const ctl = new AbortController();
    const m = { state: 'running', msg: '', steps: [], capability: null, measured: null, error: null };
    state.measure = m; state.measureCtl = ctl;
    const real = deps.serverUp && deps.ensureServer && deps.measureFn ? {} : await realEffects(home);
    const r = await (deps.chain || chainMeasure)({
      calibration: cal, signal: ctl.signal,
      serverUp: deps.serverUp || real.serverUp, ensureServer: deps.ensureServer || real.ensureServer, measureFn: deps.measureFn || real.measureFn,
      onStatus: s => { m.msg = s.msg; m.steps.push(s.msg); },
    }).catch(e => ({ state: 'error', error: String(e.message || e) }));
    state.measure = { ...m, state: r.state, capability: r.capability || null, measured: r.measured || null, error: r.error || null, msg: m.msg };
    state.measureCtl = null;
  }
  const measuring = () => state.measure?.state === 'running';

  async function available() {
    if (_cache) return true;
    try {
      const url = new URL('./calibrate.mjs', import.meta.url).href;
      _cache = await import(url);
      return typeof _cache.runCalibration === 'function';
    } catch {
      _cache = null;
      return false;
    }
  }

  async function start({ mode, minutes, consent, measure = true }) {
    if (mode === 'sweep' && consent !== true) return {status:400,body:{error:'Confirm the high-load sweep first'}};
    if (resolveConfig({home}).fleet?.enabled && resolveConfig({home}).fleet.useLocal === false) return {status:409,body:{error:'Calibrate each worker locally'}};
    if (state.running || measuring()) return { status: 409, body: { error: state.running ? 'calibration already running' : 'capability test still running' } };
    if (!(await available())) return { status: 503, body: { error: 'calibration is not installed' } };
    if (mode !== 'quick' && mode !== 'sweep') return { status: 400, body: { error: 'mode must be quick or sweep' } };
    const mins = Number(minutes ?? 30);
    if (!Number.isFinite(mins) || mins < 1 || mins > 120) return {status:400,body:{error:'Choose 1–120 minutes'}};
    state.state = 'running';
    state.mode = mode;
    state.startedAt = new Date().toISOString();
    state.events = [];
    state.nextIndex = 0;
    state.best = null;
    state.result = null;
    state.error = null;
    state.measure = null;
    state.controller = new AbortController();
    state.running = true;
    const onProgress = (progress) => {
      state.events.push({ index: state.nextIndex, ...progress });
      state.nextIndex++;
    };
    const ctl = state.controller;
    const sampler = createHostSampler();
    state.samples = [];
    let measuring = false, checkedPower = 0;
    async function observe() {
      if (measuring || ctl.signal.aborted) return;
      measuring = true;
      try {
        const reading = sampler.read();
        const row = {at:Date.now(),...Object.fromEntries(Object.entries(reading.averages).map(([k,v])=>[k,v.mean]))};
        try {
          const {stdout} = await run('nvidia-smi',['--query-gpu=temperature.gpu,clocks_throttle_reasons.hw_thermal_slowdown','--format=csv,noheader,nounits'],{timeout:3500,windowsHide:true});
          const lines=stdout.trim().split(/\r?\n/).map(s=>s.split(',').map(v=>v.trim()));
          const temps=lines.map(l=>Number(l[0])).filter(Number.isFinite);
          row.tempC=temps.length?Math.max(...temps):null;
          if(lines.some(l=>l[1]?.toLowerCase()==='active')) throw new Error('GPU thermal throttle detected');
        } catch(e) { if(e.message==='GPU thermal throttle detected') throw e; }
        if (os.freemem() < Math.min(os.totalmem()*0.025,512*1024*1024)) throw new Error('Low system memory');
        if (Date.now()-checkedPower>60000) { checkedPower=Date.now(); if(onBattery()) throw new Error('AC power disconnected'); }
        if (state.controller === ctl) {state.samples.push(row);if(state.samples.length>480)state.samples.shift();}
      } catch(e) {state.error=e.message; ctl.abort();}
      finally {measuring=false;}
    }
    const monitor=mode==='sweep' ? setInterval(observe,5000) : null;
    const onDone = (res) => {
      if (state.controller !== ctl) return; // aborted meanwhile
      state.running = false;
      state.controller = null;
      if (ctl.signal.aborted) { state.state='aborted';state.error ||= 'Stopped by user'; return; }
      if (!res || res.error) { state.state = 'error'; state.error = (res && res.error) || 'calibration failed'; return; }
      state.result = res;
      state.best = res.values || null;
      state.state = 'done';
      if (measure !== false) afterCalibration({ state: 'done', error: null }); // fire and forget: never blocks the sampler cleanup
    };
    const onFail = (e) => {
      if (state.controller !== ctl) return;
      state.running = false; state.controller = null; state.state = 'error'; state.error = String((e && e.message) || e);
    };
    // runs in the background: the POST returns at once, the page polls /api/calibrate
    Promise.resolve().then(() => _cache.runCalibration({ home, mode, minutes: mins, signal: ctl.signal, onProgress })).then(onDone, onFail).finally(()=>{clearInterval(monitor);sampler.stop();});
    return { status: 200, body: { ok: true, state: 'running' } };
  }

  function abort() {
    if (state.controller) {
      state.controller.abort();
      state.error = 'Stopped by user';
    }
    if (state.measureCtl) state.measureCtl.abort();
    return { ok: true };
  }

  async function poll(since = 0) {
    const avail = await available();
    if (!avail) return { state: 'unavailable', mode: null, startedAt: null, events: [], next: 0, best: null, result: null, error: null, available: false, measure: null };
    const saved=readUser(home).calibration;
    const canUndo=!!saved?.id && stage(home,'before')?.id===saved.id;
    if (state.state === 'idle') return {state:'idle',available:true,events:[],next:0,canUndo,measure:state.measure,
      result:saved && {values:saved.values,score:saved.score,mode:saved.mode,...saved.report}};
    const evts = state.events.map(e => ({ ...e, index: e.index }));
    const filtered = evts.filter(e => e.index >= since);
    return { canUndo,measure:state.measure,samples:state.samples, state: state.state, mode: state.mode, startedAt: state.startedAt, events: filtered, next: state.nextIndex, best: state.best, result: state.result, error: state.error, available: true };
  }

  function undo() {
    if (state.running || measuring()) throw new Error('Wait for calibration and the capability test to finish');
    undoCalibration(home);state.state='idle';state.result=null;return {ok:true};
  }
  return { start, abort, poll, available, undo };
}
