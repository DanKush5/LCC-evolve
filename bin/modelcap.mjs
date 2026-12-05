// `lc model measure`: measure a RUNNING local model with the eval battery (eval/run.mjs), compare it to a cached Claude
// reference card and store its capability tier (low | medium | high) for bin/tier.mjs and the tiered skills.
//   lc model measure [--model <catalogue id>] [--base-url URL] [--claude-ref <label>] [--force]
// Core suite at thinking 'low'; long suite at 'off' and 'high'. A model that is HIGH after that also runs the HARD suite
// (eval/cases-hard.mjs) at the thinking level that did best on long; a mean score below modelCap.highHard demotes it to
// MEDIUM. Models that are not HIGH skip it (hard: null). Never starts/stops servers, never touches config.json.
// Result goes to state/models.local.json (overlay read by config.mjs readCatalog); a shipped capability in
// config/models.json is only overridden with --force. Thresholds: config/defaults.json "modelCap".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { normTier } from './tier.mjs';

export const DEFAULT_CAP = { highCore: 0.85, highLong: 0.8, mediumCore: 0.6, highHard: 0.6 };

export function thresholds(home) {
  try { return { ...DEFAULT_CAP, ...(JSON.parse(fs.readFileSync(path.join(home, 'config', 'defaults.json'), 'utf8')).modelCap || {}) }; } catch { return { ...DEFAULT_CAP }; }
}

// core/ref: pass rates 0..1 (ref = Claude reference on the same battery); longBest: best long-suite rate over thinking levels.
export function capabilityFrom({ core, ref, longBest }, th = DEFAULT_CAP) {
  const ratio = core / Math.max(ref || 0, 0.01);
  if (ratio >= th.highCore && longBest >= th.highLong) return 'high';
  if (ratio >= th.mediumCore) return 'medium';
  return 'low';
}

// Hard-suite gate (pure). Only a HIGH capability runs it: runHard() returns the mean score 0..1 (null/NaN = the run
// failed). Below th.highHard the model is demoted to MEDIUM. Not HIGH (or no score) -> hard: null, no demotion.
export async function applyHard(capability, th, runHard) {
  if (capability !== 'high') return { capability, hard: null, demoted: false };
  const hard = await runHard();
  if (typeof hard !== 'number' || Number.isNaN(hard)) return { capability, hard: null, demoted: false };
  const demoted = hard < (th.highHard ?? DEFAULT_CAP.highHard);
  return { capability: demoted ? 'medium' : capability, hard: +hard.toFixed(3), demoted };
}

// Write capability + measured summary into state/models.local.json. Refuses when config/models.json already ships a
// capability (or legacy tier) for this id and force is false.
export function writeCapability(home, id, capability, measured, force = false) {
  const cap = normTier(capability); if (!cap) throw new Error('bad capability: ' + capability);
  const readJ = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
  const shipped = readJ(path.join(home, 'config', 'models.json'))[id];
  if (!shipped) throw new Error(`model "${id}" is not in config/models.json (add it to the catalogue first)`);
  const had = shipped.capability || shipped.tier;
  if (had && !force) { const e = new Error(`config/models.json ships capability "${had}" for ${id}; refusing to override without --force`); e.refused = true; throw e; }
  const f = path.join(home, 'state', 'models.local.json'), cur = readJ(f);
  cur[id] = { ...(cur[id] || {}), capability: cap, measured };
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(cur, null, 2) + '\n');
  return f;
}

export const rateOf = card => (card && card.total && card.total.n ? card.total.pass / card.total.n : 0);
// Mean score of one job in a card (graded-by-fraction suites), else its pass rate; null when the job is absent.
export const meanScoreOf = (card, job) => { const j = card?.jobs?.[job]; return j ? (typeof j.meanScore === 'number' ? j.meanScore : j.rate) : null; };
export function batteryVersion(home) {
  const h = crypto.createHash('sha1');
  for (const f of ['cases.mjs', 'cases-long.mjs', 'cases-hard.mjs']) { try { h.update(fs.readFileSync(path.join(home, 'eval', f))); } catch {} }
  return h.digest('hex').slice(0, 8);
}

const pct = x => Math.round(x * 100) + '%';
const loadCard = (home, l) => { try { return JSON.parse(fs.readFileSync(path.join(home, 'eval', 'cards', l + '.json'), 'utf8')); } catch { return null; } };

// Async (never blocks the GUI event loop); resolves false on failure or when `signal` aborts.
function runEval(home, node, args, signal) {
  return new Promise(resolve => {
    let p; try { p = spawn(node, [path.join(home, 'eval', 'run.mjs'), ...args], { cwd: home, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true, signal }); } catch { return resolve(false); }
    p.on('error', () => resolve(false)); p.on('close', c => resolve(c === 0));
  });
}

export async function measure(o) { return (await measureDetailed(o)).code; }

// Same as measure() but returns { code, capability, measured, saved, error } for callers that chain (GUI after calibration).
// `run` is injectable (tests): run(home, node, args, signal) -> Promise<boolean>.
export async function measureDetailed({ home, cfg, flags = {}, node = process.execPath, log = console.log, signal, run = runEval }) {
  const bad = (code, error) => ({ code, error, capability: null, measured: null, saved: false });
  const th = thresholds(home);
  const id = flags.model || cfg?.server?.modelId;
  if (!id || id === true) { log('lc model measure: pass --model <catalogue id> (none configured)'); return bad(2, 'no model id'); }
  const baseUrl = String(flags['base-url'] || `http://${cfg?.server?.host || '127.0.0.1'}:${cfg?.server?.port || 8088}/v1`).replace(/\/$/, '');
  let key = ''; try { key = fs.readFileSync(path.join(home, 'secrets', 'api-key.txt'), 'utf8').trim(); } catch {} // same key the eval client sends (servers started with --api-key-file answer 401 without it)
  try { const r = await fetch(baseUrl + '/models', { signal: AbortSignal.timeout(4000), headers: key ? { authorization: 'Bearer ' + key } : {} }); if (!r.ok) throw new Error('HTTP ' + r.status); }
  catch (e) { log(`lc model measure: no server answers at ${baseUrl} (${e.message}). Start the model first (lc start); measure never starts or stops servers.`); return bad(2, 'no server'); }
  const ref = String(flags['claude-ref'] && flags['claude-ref'] !== true ? flags['claude-ref'] : 'haiku');
  const refCoreLabel = ref === 'haiku' ? 'haiku-v2' : ref + '-v2', refLongLabel = ref + '-long';
  for (const [label, suite] of [[refCoreLabel, 'core'], [refLongLabel, 'long']]) {
    if (loadCard(home, label)) continue;
    log(`reference card ${label} missing: running ${ref} on the ${suite} suite (costs cents)`);
    if (!(await run(home, node, ['run', '--suite', suite, '--label', label, '--claude', ref], signal)) || !loadCard(home, label)) { log('reference run failed'); return bad(1, 'reference run failed'); }
  }
  const refCore = rateOf(loadCard(home, refCoreLabel)), refLong = rateOf(loadCard(home, refLongLabel));
  const tag = 'cap-' + id.replace(/[^\w.-]/g, '_'), common = ['--base-url', baseUrl, ...(flags.model && cfg?.server?.apiModel ? ['--model', cfg.server.apiModel] : [])];
  const plan = [[tag + '-core', 'core', 'low'], [tag + '-long-off', 'long', 'off'], [tag + '-long-high', 'long', 'high']];
  const rates = {};
  for (const [label, suite, think] of plan) {
    log(`running ${suite} suite, thinking ${think} ...`);
    if (!(await run(home, node, ['run', '--suite', suite, '--think', think, '--label', label, ...common], signal)) || !loadCard(home, label)) { log(`battery run ${label} failed`); return bad(1, `battery run ${label} failed`); }
    rates[label] = rateOf(loadCard(home, label));
  }
  const core = rates[tag + '-core'], longOff = rates[tag + '-long-off'], longHigh = rates[tag + '-long-high'], longBest = Math.max(longOff, longHigh);
  const first = capabilityFrom({ core, ref: refCore, longBest }, th);
  const hardThink = longHigh > longOff ? 'high' : 'off';
  const hr = await applyHard(first, th, async () => {
    log(`HIGH so far: running the hard suite, thinking ${hardThink} ...`);
    const label = tag + '-hard';
    if (!(await run(home, node, ['run', '--suite', 'hard', '--think', hardThink, '--label', label, ...common], signal)) || !loadCard(home, label)) { log(`hard run ${label} failed (capability not demoted)`); return null; }
    return meanScoreOf(loadCard(home, label), 'hard');
  });
  const capability = hr.capability, refHard = meanScoreOf(loadCard(home, 'haiku-hard'), 'hard');
  const measured = { date: new Date().toISOString(), battery: batteryVersion(home), reference: ref, core: +core.toFixed(3), refCore: +refCore.toFixed(3), coreRatio: +(core / Math.max(refCore, 0.01)).toFixed(3), longOff: +longOff.toFixed(3), longHigh: +longHigh.toFixed(3), refLong: +refLong.toFixed(3), hard: hr.hard, hardThink: hr.hard === null ? null : hardThink, ...(refHard !== null ? { refHard: +refHard.toFixed(3) } : {}), demoted: hr.demoted, thresholds: th };
  log(`model ${id}\n  core (think low)   ${pct(core)}  ref ${pct(refCore)}  ratio ${pct(measured.coreRatio)}  (high >= ${pct(th.highCore)}, medium >= ${pct(th.mediumCore)})\n  long off / high    ${pct(longOff)} / ${pct(longHigh)}  ref ${pct(refLong)}  (high needs >= ${pct(th.highLong)})\n  hard (think ${hardThink})   ${hr.hard === null ? 'skipped (not HIGH or run failed)' : pct(hr.hard) + (refHard !== null ? '  ref ' + pct(refHard) : '') + `  (high needs >= ${pct(th.highHard)})${hr.demoted ? '  DEMOTED to medium' : ''}`}\n  capability         ${capability.toUpperCase()}`);
  try { const f = writeCapability(home, id, capability, measured, !!flags.force); log(`saved to ${path.relative(home, f)}`); }
  catch (e) { log('not saved: ' + e.message); return { code: e.refused ? 3 : 1, error: e.message, capability, measured, saved: false }; }
  return { code: 0, capability, measured, saved: true };
}
