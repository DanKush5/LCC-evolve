// One button: the capability test (`lc model measure`) runs directly after a SUCCESSFUL calibration.
// Pure orchestration with injected effects, so it is tested with mocks (no server, no eval). Rules:
//   - calibration not ok (error / aborted / no result)  -> measure is NOT run (state 'skipped')
//   - server not answering                              -> `ensureServer()` starts it (it then runs with the new settings)
//   - measure failure or throw                          -> state 'error'; calibration stays saved (never undone here)
// chainMeasure() resolves { state: 'skipped'|'done'|'error'|'aborted', capability, measured, error, steps }.
export const calibrationOk = c => !!c && c.state === 'done' && !c.error;

export async function chainMeasure({ calibration, serverUp, ensureServer, measureFn, onStatus = () => {}, signal }) {
  const steps = [], say = (state, msg) => { steps.push(msg); onStatus({ state, msg }); };
  if (!calibrationOk(calibration)) { const why = calibration?.state === 'aborted' ? 'calibration stopped' : 'calibration did not succeed'; say('skipped', `capability test skipped: ${why}`); return { state: 'skipped', error: why, steps }; }
  try {
    if (signal?.aborted) { say('aborted', 'capability test stopped'); return { state: 'aborted', steps }; }
    say('checking', 'checking the model server ...');
    if (!(await serverUp())) {
      say('starting', 'starting the model server with the calibrated settings ...');
      if (!(await ensureServer())) { say('error', 'capability test not run: the model server did not start'); return { state: 'error', error: 'model server did not start', steps }; }
    }
    if (signal?.aborted) { say('aborted', 'capability test stopped'); return { state: 'aborted', steps }; }
    say('running', 'measuring capability (core, long and, for strong models, hard suites; this takes a while) ...');
    const r = await measureFn({ signal, log: m => say('running', String(m).split('\n')[0]) });
    if (signal?.aborted) { say('aborted', 'capability test stopped'); return { state: 'aborted', steps }; }
    if (r && r.code === 0 && r.capability) { say('done', `capability: ${r.capability}`); return { state: 'done', capability: r.capability, measured: r.measured, steps }; }
    const error = (r && r.error) || 'capability test failed';
    say('error', `capability test failed: ${error}`);
    return { state: 'error', error, capability: r?.capability || null, measured: r?.measured || null, steps };
  } catch (e) {
    if (signal?.aborted) { say('aborted', 'capability test stopped'); return { state: 'aborted', steps }; }
    say('error', `capability test failed: ${e.message}`); return { state: 'error', error: e.message, steps };
  }
}

// The real effects (GUI and `lc calibrate --measure`): server probe, `lc start`, `lc model measure` (force: results go to
// state/models.local.json only). Config is re-read each time so the calibrated settings are used.
export async function realEffects(home) {
  const [{ resolveConfig }, { probeUp, runLc }] = await Promise.all([import('./config.mjs'), import('./gui-http.mjs')]);
  const srv = () => resolveConfig({ home }).server;
  const up = () => probeUp(srv().host || '127.0.0.1', srv().port || 8088);
  return {
    serverUp: up,
    ensureServer: async () => (await runLc(home, 'start', [], { timeoutMs: 600000 })).ok && await up(),
    measureFn: async o => (await import('./modelcap.mjs')).measureDetailed({ home, cfg: resolveConfig({ home }), flags: { force: true }, ...o }),
  };
}