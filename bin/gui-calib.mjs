import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
let _cache = null;

export function createCalibrator(home) {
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
  };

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

  async function start({ mode, minutes }) {
    if (state.running) return { status: 409, body: { error: 'calibration already running' } };
    if (!(await available())) return { status: 503, body: { error: 'calibration is not installed' } };
    if (mode !== 'quick' && mode !== 'sweep') return { status: 400, body: { error: 'mode must be quick or sweep' } };
    const mins = Math.max(1, Math.min(120, minutes ?? 20));
    state.state = 'running';
    state.mode = mode;
    state.startedAt = new Date().toISOString();
    state.events = [];
    state.nextIndex = 0;
    state.best = null;
    state.result = null;
    state.error = null;
    state.controller = new AbortController();
    state.running = true;
    const onProgress = (progress) => {
      state.events.push({ index: state.nextIndex, ...progress });
      state.nextIndex++;
    };
    const ctl = state.controller;
    const onDone = (res) => {
      if (state.controller !== ctl) return; // aborted meanwhile
      state.running = false;
      state.controller = null;
      if (!res || res.error) { state.state = 'error'; state.error = (res && res.error) || 'calibration failed'; return; }
      state.result = { values: res.values, score: res.score, trials: res.trials, mode: res.mode };
      state.best = res.values || null;
      state.state = 'done';
    };
    const onFail = (e) => {
      if (state.controller !== ctl) return;
      state.running = false; state.controller = null; state.state = 'error'; state.error = String((e && e.message) || e);
    };
    // runs in the background: the POST returns at once, the page polls /api/calibrate
    Promise.resolve().then(() => _cache.runCalibration({ mode, minutes: mins, signal: ctl.signal, onProgress })).then(onDone, onFail);
    return { status: 200, body: { ok: true, state: 'running' } };
  }

  function abort() {
    if (state.controller) {
      state.controller.abort();
      state.controller = null;
      state.error = 'stopped by user';
      state.state = 'aborted';
      state.running = false;
    }
    return { ok: true };
  }

  async function poll(since = 0) {
    const avail = await available();
    if (!avail) return { state: 'unavailable', mode: null, startedAt: null, events: [], next: 0, best: null, result: null, error: null, available: false };
    if (state.state === 'idle') return { state: 'idle', mode: null, startedAt: null, events: [], next: 0, best: null, result: null, error: null, available: true };
    const evts = state.events.map(e => ({ ...e, index: e.index }));
    const filtered = evts.filter(e => e.index >= since);
    return { state: state.state, mode: state.mode, startedAt: state.startedAt, events: filtered, next: state.nextIndex, best: state.best, result: state.result, error: state.error, available: true };
  }

  return { start, abort, poll, available };
}
