// `lc model measure`: measure a RUNNING local model with the eval battery (eval/run.mjs), compare it to a cached Claude
// reference card and store its capability tier (low | medium | high) for bin/tier.mjs and the tiered skills.
//   lc model measure [--model <catalogue id>] [--base-url URL] [--claude-ref <label>] [--force]
// Every answer is also judged blind by an LLM (eval/judge.mjs) and blended with the executable score (modelJudge in defaults.json;
// --no-judge = executable only). Core suite at thinking 'low' (2 reps); long suite at 'off' and 'high' (3 reps, mean score). A model that is HIGH after that also runs the HARD and PRACTICAL suites
// (eval/cases-hard.mjs, eval/cases-practical.mjs) at the thinking level that did best on long; a mean score below modelCap.highHard demotes it to
// MEDIUM. Models that are not HIGH skip it (hard: null). Never starts/stops servers, never touches config.json.
// Result goes to state/models.local.json (overlay read by config.mjs readCatalog); a shipped capability in
// config/models.json is only overridden with --force. Thresholds: config/defaults.json "modelCap".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { normTier } from './tier.mjs';
import { judgeSettings } from '../eval/judge.mjs';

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

// Catalogue thinkPolicy 'off' (config/models.json): the model must never run with thinking (time cost not worth it): measure runs core at 'off',
// skips the long-high run (longHigh = null) and runs hard/practical at 'off'. Other models are unchanged.
export function thinkPolicyOf(home, id) { try { return String(JSON.parse(fs.readFileSync(path.join(home, 'config', 'models.json'), 'utf8'))[id]?.thinkPolicy || ''); } catch { return ''; } }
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

const hasAnswers = (home, label) => { try { return fs.statSync(path.join(home, 'state', 'eval', label + '.answers.jsonl')).size > 0; } catch { return false; } };

// Same as measure() but returns { code, capability, measured, saved, error } for callers that chain (GUI after calibration).
// `run` is injectable (tests): run(home, node, args, signal) -> Promise<boolean>.
// `deep` (default: true unless `run` is injected) = the full battery: every answer is also judged blind by an LLM (eval/judge.mjs,
// blended with the executable score, modelCap.judgeWeight) and a HIGH model also runs the practical suite next to the hard suite.
// `judge` is injectable: judge(label, { weight, judge }) -> { summary: { total: { blend, mean, exec } }, cost, failed } | { error }.
// A judge that fails or has no captured answers falls back to the executable score for that label (never blocks a measurement).
export async function measureDetailed({ home, cfg, flags = {}, node = process.execPath, log = console.log, signal, run = runEval, deep, judge }) {
  const bad = (code, error) => ({ code, error, capability: null, measured: null, saved: false });
  deep = deep ?? ((run === runEval) && !flags['no-judge']);
  const th = thresholds(home);
  const id = flags.model || cfg?.server?.modelId;
  if (!id || id === true) { log('lc model measure: pass --model <catalogue id> (none configured)'); return bad(2, 'no model id'); }
  const baseUrl = String(flags['base-url'] || `http://${cfg?.server?.host || '127.0.0.1'}:${cfg?.server?.port || 8088}/v1`).replace(/\/$/, '');
  let key = ''; try { key = fs.readFileSync(path.join(home, 'secrets', 'api-key.txt'), 'utf8').trim(); } catch {} // same key the eval client sends (servers started with --api-key-file answer 401 without it)
  try { const r = await fetch(baseUrl + '/models', { signal: AbortSignal.timeout(4000), headers: key ? { authorization: 'Bearer ' + key } : {} }); if (!r.ok) throw new Error('HTTP ' + r.status); }
  catch (e) { log(`lc model measure: no server answers at ${baseUrl} (${e.message}). Start the model first (lc start); measure never starts or stops servers.`); return bad(2, 'no server'); }
  const ref = String(flags['claude-ref'] && flags['claude-ref'] !== true ? flags['claude-ref'] : 'haiku');
  const refCoreLabel = ref === 'haiku' ? 'haiku-v2' : ref + '-v2', refLongLabel = ref + '-long';
  for (const [label, suite, reps] of [[refCoreLabel, 'core', 2], [refLongLabel, 'long', 3]]) {
    if (loadCard(home, label) && (!deep || hasAnswers(home, label))) continue; // deep needs the reference's answers too (judged like the model's)
    log(`reference card ${label} ${loadCard(home, label) ? 'has no captured answers' : 'missing'}: running ${ref} on the ${suite} suite (costs cents)`);
    if (!(await run(home, node, ['run', '--suite', suite, '--label', label, '--claude', ref, '--reps', String(reps)], signal)) || !loadCard(home, label)) { log('reference run failed'); return bad(1, 'reference run failed'); }
  }
  const st = judgeSettings(home), judgeModel = String(flags.judge && flags.judge !== true ? flags.judge : st.judge), weight = st.judgeWeight;
  const doJudge = judge || (async (label, o) => (await import('../eval/judge.mjs')).judgeLabel(label, { home, ...o }));
  let judgeCost = 0, judgedAny = false;
  // metric(label, fallbackFromCard): blended judge+executable mean when the label could be judged, else the executable score
  const metric = async (label, fallback) => {
    if (!deep || signal?.aborted) return { v: fallback(loadCard(home, label)), judged: false };
    log(`judging ${label} (blind LLM judge ${judgeModel}, weight ${weight}) ...`);
    let r; try { r = await doJudge(label, { judge: judgeModel, weight, conc: 4, log: () => {} }); } catch (e) { r = { error: String(e.message || e) }; }
    judgeCost += r?.cost || 0;
    if (!r || r.error || !r.summary?.total?.n) { log(`  judge unavailable for ${label} (${r?.error || 'nothing judged'}): using the executable score`); return { v: fallback(loadCard(home, label)), judged: false }; }
    judgedAny = true; return { v: r.summary.total.blend, judged: true, exec: r.summary.total.exec, mean: r.summary.total.mean };
  };
  const tag = 'cap-' + id.replace(/[^\w.-]/g, '_'), common = ['--base-url', baseUrl, ...(flags.model && cfg?.server?.apiModel ? ['--model', cfg.server.apiModel] : [])];
  const noThink = thinkPolicyOf(home, id) === 'off', coreThink = noThink ? 'off' : 'low';
  const plan = noThink ? [[tag + '-core', 'core', 'off', 2], [tag + '-long-off', 'long', 'off', 3]] : [[tag + '-core', 'core', 'low', 2], [tag + '-long-off', 'long', 'off', 3], [tag + '-long-high', 'long', 'high', 3]];
  const got = {};
  for (const [label, suite, think, reps] of plan) {
    log(`running ${suite} suite, thinking ${think} ...`);
    if (!(await run(home, node, ['run', '--suite', suite, '--think', think, '--label', label, '--reps', String(reps), ...common], signal)) || !loadCard(home, label)) { log(`battery run ${label} failed`); return bad(1, `battery run ${label} failed`); }
    got[label] = await metric(label, suite === 'core' ? rateOf : c => meanScoreOf(c, 'long') ?? rateOf(c));
  }
  const refCore = await metric(refCoreLabel, rateOf), refLongM = await metric(refLongLabel, c => meanScoreOf(c, 'long') ?? rateOf(c));
  // never compare a judged model score with an unjudged reference (or the reverse): fall back to executable scores for both
  const coreJudged = got[tag + '-core'].judged && refCore.judged;
  const core = coreJudged ? got[tag + '-core'].v : (got[tag + '-core'].exec ?? got[tag + '-core'].v), refCoreV = coreJudged ? refCore.v : (refCore.exec ?? refCore.v);
  const longOff = got[tag + '-long-off'].v, longHigh = noThink ? null : got[tag + '-long-high'].v, longBest = Math.max(longOff, longHigh ?? -1);
  const first = capabilityFrom({ core, ref: refCoreV, longBest }, th);
  const hardThink = !noThink && longHigh > longOff ? 'high' : 'off';
  const parts = {};
  const hr = await applyHard(first, th, async () => {
    const out = [];
    for (const [suite, short] of [['hard', 'hard'], ...(deep ? [['practical', 'prac']] : [])]) {
      log(`HIGH so far: running the ${suite} suite, thinking ${hardThink} ...`);
      const label = tag + '-' + suite;
      if (!(await run(home, node, ['run', '--suite', suite, '--think', hardThink, '--label', label, ...common], signal)) || !loadCard(home, label)) { log(`${suite} run ${label} failed (not counted)`); continue; }
      const m = await metric(label, c => meanScoreOf(c, suite)); if (typeof m.v === 'number' && !Number.isNaN(m.v)) { out.push(m.v); parts[short] = +m.v.toFixed(3); }
    }
    return out.length ? out.reduce((a, b) => a + b, 0) / out.length : null;
  });
  const capability = hr.capability, refHardCard = loadCard(home, 'haiku-hard'), refHard = deep && refHardCard?.judged ? refHardCard.judged.blend : meanScoreOf(refHardCard, 'hard'); // same units as the model's number
  const wasteJobs = []; if (deep) for (const label of [tag + '-core', tag + '-long-off', tag + '-long-high']) { const c = loadCard(home, label); for (const [j, v] of Object.entries(c?.jobs || {})) if (v.judge?.waste?.length) wasteJobs.push(...v.judge.waste.map(x => x)); }
  const measured = { date: new Date().toISOString(), battery: batteryVersion(home), reference: ref, core: +core.toFixed(3), refCore: +refCoreV.toFixed(3), coreRatio: +(core / Math.max(refCoreV, 0.01)).toFixed(3), longOff: +longOff.toFixed(3), longHigh: longHigh === null ? null : +longHigh.toFixed(3), ...(noThink ? { thinkPolicy: 'off' } : {}), refLong: +refLongM.v.toFixed(3), hard: hr.hard, hardThink: hr.hard === null ? null : hardThink, ...(refHard !== null ? { refHard: +refHard.toFixed(3) } : {}), ...(parts.prac !== undefined ? { practical: parts.prac, hardOnly: parts.hard } : {}), demoted: hr.demoted, thresholds: th,
    judged: judgedAny, ...(judgedAny ? { judge: judgeModel, judgeWeight: weight, judgeCost: +judgeCost.toFixed(2), coreExec: got[tag + '-core'].exec !== undefined ? +got[tag + '-core'].exec.toFixed(3) : undefined, wasteCases: [...new Set(wasteJobs)].slice(0, 12) } : {}) };
  const what = judgedAny ? 'blended judge+executable score' : 'executable pass rate';
  log(`model ${id}  (${what}${judgedAny ? `, judge ${judgeModel}, ~$${judgeCost.toFixed(2)}` : ''})\n  core (think ${coreThink})   ${pct(core)}  ref ${pct(refCoreV)}  ratio ${pct(measured.coreRatio)}  (high >= ${pct(th.highCore)}, medium >= ${pct(th.mediumCore)})\n  long off / high    ${pct(longOff)} / ${longHigh === null ? 'never (policy)' : pct(longHigh)}  ref ${pct(refLongM.v)}  (high needs >= ${pct(th.highLong)})\n  hard${parts.prac !== undefined ? '+practical' : ''} (think ${hardThink})   ${hr.hard === null ? 'skipped (not HIGH or run failed)' : pct(hr.hard) + (parts.prac !== undefined ? ` (hard ${pct(parts.hard)}, practical ${pct(parts.prac)})` : '') + (refHard !== null ? '  ref ' + pct(refHard) : '') + `  (high needs >= ${pct(th.highHard)})${hr.demoted ? '  DEMOTED to medium' : ''}`}\n  capability         ${capability.toUpperCase()}`);
  try { const f = writeCapability(home, id, capability, measured, !!flags.force); log(`saved to ${path.relative(home, f)}`); }
  catch (e) { log('not saved: ' + e.message); return { code: e.refused ? 3 : 1, error: e.message, capability, measured, saved: false }; }
  return { code: 0, capability, measured, saved: true };
}
