// LLM judge for the eval battery. Executable tests say whether code ran; the judge says how GOOD the answer is, blind.
//   node eval/judge.mjs <label> [--judge sonnet|haiku|opus] [--only id,job,...] [--weight 0.5] [--conc 4] [--force]
//        judge every answer captured by `eval/run.mjs run --label <label>` (state/eval/<label>.answers.jsonl),
//        write state/eval/<label>.judged.jsonl and add judge / blend / efficiency fields to eval/cards/<label>.json
//   node eval/judge.mjs selftest [--judge sonnet] [--only id,...]   calibrate the judge: reference answers must score high,
//        garbage low, a reference with ONE subtle bug injected (verified to fail the executable grader) clearly lower
//   node eval/judge.mjs calib <label> [<label> ...]   judge-vs-executable agreement and bias (leniency, verbosity) from judged rows
// The judge never sees the model name or label. It gets the task prompt, the reference solution, the answer and the
// executable-check result as EVIDENCE (a hint, not a verdict), and scores six dimensions 0-5 against a rubric (code or text).
// Quality = weighted mean of spec(2), completeness, robustness, quality, merge (concision is reported, not scored).
// blend = weight * quality + (1 - weight) * executable score  (weight: config/defaults.json modelJudge.judgeWeight, default 0.5).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as L from './lib.mjs';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DIMS = ['spec', 'completeness', 'robustness', 'quality', 'concision', 'merge'];
export const WEIGHTS = { spec: 2, completeness: 1, robustness: 1, quality: 1, concision: 0, merge: 1 };
const TEXT_JOBS = new Set(['triage', 'dedupe', 'summarize', 'review', 'scout', 'text', 'longctx']);
const EXEC_ONLY = new Set(['longctx']); // the needle answer is an exact value; the prompt is too large to judge
export const DEFAULT_JUDGE = { judge: 'sonnet', judgeWeight: 0.5, wasteTok: 1000, wasteQuality: 0.6 };
export const kindOf = c => c.kind || (TEXT_JOBS.has(c.job) ? 'text' : 'code');

export function judgeSettings(home = HOME) {
  try { return { ...DEFAULT_JUDGE, ...(JSON.parse(fs.readFileSync(path.join(home, 'config', 'defaults.json'), 'utf8')).modelJudge || {}) }; } catch { return { ...DEFAULT_JUDGE }; }
}
export const qualityOf = s => { let a = 0, w = 0; for (const d of DIMS) { const k = WEIGHTS[d]; if (!k) continue; a += k * (+s[d] || 0); w += 5 * k; } return w ? +(a / w).toFixed(3) : 0; };
export const execScore = r => (typeof r.score === 'number' ? r.score : r.pass ? 1 : 0);

const clip = (s, n) => { s = String(s ?? ''); return s.length <= n ? s : s.slice(0, n >> 1) + '\n[... ' + (s.length - n) + ' characters omitted ...]\n' + s.slice(-(n >> 1)); };

const RUBRIC = {
  code: `Score each dimension with an integer 0-5 (5 = excellent, 3 = acceptable with flaws, 1 = poor, 0 = absent/unusable):
- spec: does it do what the task asks, including the unstated edge cases a careful reader infers (empty/zero/null/negative input, ordering, error types and messages, boundaries, rounding)? Reason through the behaviour yourself; do not trust the evidence blindly (hidden tests can be wrong or too strict, and can miss bugs).
- completeness: every requirement, export, file and rule in the task is present; nothing required is missing or stubbed.
- robustness: input validation, failure handling, no mutation of inputs, no hidden global state, no crash on odd input.
- quality: readable, idiomatic, follows the repo conventions shown in the task, sensible names and structure, no dead code.
- concision: no needless code, comments or machinery; proportional to the task (this is reported separately).
- merge: could a maintainer merge this after a few minutes of small fixes? 5 = as is, 4 = trivial edits, 3 = a few small fixes, 2 = significant rework, 1 = rewrite, 0 = unusable. The owner accepts imperfect code: judge "close enough", not perfection.`,
  text: `Score each dimension with an integer 0-5 (5 = excellent, 3 = acceptable with flaws, 1 = poor, 0 = absent/unusable):
- spec: is the answer correct and does it satisfy the requested format and constraints exactly? Check every factual claim against the task material.
- completeness: everything the task asked for is covered (all defects found, all items, all required facts).
- robustness: grounded in the given material only: no fabricated facts, files, numbers or defects; no false positives; sensible handling of the trick or ambiguity in the task.
- quality: clear, well organised, precise wording; the reasoning given (if any) is sound.
- concision: no padding or repetition; proportional to what was asked (reported separately).
- merge: usefulness: could someone act on this answer directly? 5 = yes as is, 3 = with small corrections, 1 = mostly misleading, 0 = useless.`,
};

export function buildPrompt(c, answer, evidence) {
  const kind = kindOf(c);
  return `You are a strict but fair senior engineer grading ONE anonymous answer to a task given to a coding assistant. You do not know who or what wrote it. Judge only the answer in front of you.

## TASK GIVEN TO THE ASSISTANT
${clip(c.prompt, 12000)}

## REFERENCE ANSWER (one valid solution; a different but correct approach is just as good)
${c.ref ? clip(c.ref, 9000) : '(none)'}

## AUTOMATED CHECK EVIDENCE (a hint, not a verdict: it can be too strict or miss bugs)
${evidence}

## ANSWER TO GRADE
<answer>
${clip(answer || '(empty answer)', 14000)}
</answer>

## RUBRIC
${RUBRIC[kind]}

Also list the concrete defects you found (each one short and specific: what is wrong and where; empty list if none) and a one-line verdict.
Reply with ONLY one JSON object, no prose, no code fence:
{"spec":0,"completeness":0,"robustness":0,"quality":0,"concision":0,"merge":0,"defects":["..."],"verdict":"..."}`;
}

export const evidenceOf = row => {
  if (row.ok === false || !String(row.text || '').trim()) return 'The assistant returned no answer.';
  const sc = typeof row.score === 'number' ? `${Math.round(row.score * 100)}% of hidden checks passed` : row.pass ? 'the automated check passed' : 'the automated check FAILED';
  return `${sc}${row.note ? ' (' + String(row.note).slice(0, 300) + ')' : ''}.`;
};

export function parseVerdict(text) {
  const j = L.json(text); if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const s = {}; for (const d of DIMS) { const v = Number(j[d]); if (!Number.isFinite(v)) return null; s[d] = Math.max(0, Math.min(5, Math.round(v))); }
  return { ...s, defects: Array.isArray(j.defects) ? j.defects.map(x => String(x).slice(0, 300)).slice(0, 8) : [], verdict: String(j.verdict || '').slice(0, 300) };
}

// call(prompt) -> { ok, text, cost }. Default: Claude through agentcli.runAgent (role checker, no tools), like the Claude reference run.
export async function makeCall(judge = DEFAULT_JUDGE.judge, home = HOME) {
  process.env.LC_NO_ROUTE = '1';
  const { runAgent } = await import(pathToFileURL(path.join(home, 'bin', 'agentcli.mjs')).href);
  fs.mkdirSync(path.join(home, 'state', 'eval', 'cwd'), { recursive: true });
  return prompt => runAgent({ role: 'checker', harness: 'claude-code', model: judge, prompt, cwd: path.join(home, 'state', 'eval', 'cwd'), timeoutMs: 300000, tools: 'judge' });
}

// Judge one answer. row = { text, ok, pass, score, note, job }. -> { quality, ...dims, defects, verdict, cost, by }
export async function judgeAnswer({ c, row, call, tries = 3 }) {
  const empty = (row.ok === false) || !String(row.text || '').trim();
  const ex = execScore(row);
  if (empty) return { ...Object.fromEntries(DIMS.map(d => [d, 0])), quality: 0, defects: ['no answer'], verdict: 'no answer', cost: 0, by: 'empty' };
  if (EXEC_ONLY.has(c.job)) return { ...Object.fromEntries(DIMS.map(d => [d, Math.round(ex * 5)])), quality: +ex.toFixed(3), defects: [], verdict: 'exact-value case: executable result only', cost: 0, by: 'exec' };
  let prompt = buildPrompt(c, row.text, evidenceOf(row)), cost = 0, last = '';
  for (let i = 0; i < tries; i++) {
    const res = await call(prompt); cost += res?.cost || 0;
    if (res && res.ok) { last = res.text; const v = parseVerdict(res.text); if (v) return { ...v, quality: qualityOf(v), cost: +cost.toFixed(4), by: 'llm' }; }
    prompt = buildPrompt(c, row.text, evidenceOf(row)) + '\n\nYour previous reply was not the required JSON object (integers 0-5 for spec, completeness, robustness, quality, concision, merge; defects array; verdict string). Reply again with ONLY that JSON object.';
  }
  return { error: 'judge gave no valid JSON: ' + String(last).slice(0, 120), cost: +cost.toFixed(4), by: 'failed' };
}

async function pool(items, conc, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: Math.max(1, conc) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }

export async function allCases() {
  const imp = f => import(pathToFileURL(path.join(HOME, 'eval', f)).href);
  const [a, b, h, p] = await Promise.all([imp('cases.mjs'), imp('cases-long.mjs'), imp('cases-hard.mjs'), imp('cases-practical.mjs')]);
  return new Map([...a.cases, ...b.longCases, ...h.hardCases, ...p.practicalCases].map(c => [c.id, c]));
}

const readJsonl = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)) : []);
export const answersFile = (home, label) => path.join(home, 'state', 'eval', label + '.answers.jsonl');
export const judgedFile = (home, label) => path.join(home, 'state', 'eval', label + '.judged.jsonl');
const cardFile = (home, label) => path.join(home, 'eval', 'cards', label + '.json');
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

// Per-job + total summary of judged rows: judge mean, blend, tokens per quality point, waste list.
export function summarize(rows, st = DEFAULT_JUDGE) {
  const by = {}; for (const r of rows) (by[r.job] ||= []).push(r);
  const jobs = {};
  for (const [j, rs] of Object.entries(by)) {
    const pts = rs.reduce((a, r) => a + r.quality * 5, 0), tok = rs.reduce((a, r) => a + (r.outTok || 0), 0);
    const dims = Object.fromEntries(DIMS.map(d => [d, +mean(rs.map(r => r[d] ?? 0)).toFixed(2)]));
    jobs[j] = { n: rs.length, mean: +mean(rs.map(r => r.quality)).toFixed(3), exec: +mean(rs.map(r => r.exec)).toFixed(3), blend: +mean(rs.map(r => r.blend)).toFixed(3), dims, tokPerPoint: pts > 0 ? Math.round(tok / pts) : null,
      waste: [...new Set(rs.filter(r => r.outTok >= st.wasteTok && r.quality < st.wasteQuality).map(r => r.id))] };
  }
  return { jobs, total: { n: rows.length, mean: +mean(rows.map(r => r.quality)).toFixed(3), exec: +mean(rows.map(r => r.exec)).toFixed(3), blend: +mean(rows.map(r => r.blend)).toFixed(3), cost: +rows.reduce((a, r) => a + (r.cost || 0), 0).toFixed(3) } };
}

// Judge a captured run. opts: { home, judge, only, weight, conc, force, call, log }. -> { rows, summary, cost, failed }
export async function judgeLabel(label, opts = {}) {
  const home = opts.home || HOME, st = judgeSettings(home), log = opts.log || (() => {});
  const judge = opts.judge || st.judge, weight = opts.weight ?? st.judgeWeight;
  const answers = readJsonl(answersFile(home, label)); if (!answers.length) return { rows: [], failed: 0, error: 'no captured answers for ' + label + ' (run eval/run.mjs run first)' };
  const cases = opts.cases || await allCases();
  const old = new Map(opts.force ? [] : readJsonl(judgedFile(home, label)).filter(r => r.judge === judge && !r.error).map(r => [r.id + '#' + r.rep, r]));
  const call = opts.call || await makeCall(judge, home);
  const only = opts.only ? String(opts.only).split(',') : null;
  const todo = answers.filter(a => cases.has(a.id) && (!only || only.includes(a.id) || only.includes(a.job)));
  let done = 0, failed = 0;
  const rows = await pool(todo, opts.conc ?? 4, async a => {
    const key = a.id + '#' + a.rep; const prev = old.get(key);
    let r = prev && prev.exec === execScore(a) ? prev : null;
    if (!r) {
      const j = await judgeAnswer({ c: cases.get(a.id), row: a, call });
      if (j.error) { failed++; log(`[${++done}/${todo.length}] JUDGE FAILED ${key}: ${j.error}`); return { id: a.id, job: a.job, rep: a.rep, judge, error: j.error, cost: j.cost }; }
      const exec = execScore(a); r = { id: a.id, job: a.job, rep: a.rep, judge, ...Object.fromEntries(DIMS.map(d => [d, j[d]])), quality: j.quality, exec, blend: +(weight * j.quality + (1 - weight) * exec).toFixed(3), pass: !!a.pass, outTok: a.outTok || 0, thinkTok: a.thinkTok || 0, sec: a.sec, len: String(a.text || '').length, defects: j.defects, verdict: j.verdict, cost: j.cost, by: j.by };
    } else r = { ...r, blend: +(weight * r.quality + (1 - weight) * r.exec).toFixed(3) };
    log(`[${++done}/${todo.length}] ${key} quality ${Math.round(r.quality * 100)}% exec ${Math.round(r.exec * 100)}%`);
    return r;
  });
  const good = rows.filter(r => !r.error);
  fs.writeFileSync(judgedFile(home, label), good.map(r => JSON.stringify(r)).join('\n') + (good.length ? '\n' : ''));
  const summary = summarize(good, st); const cost = +rows.reduce((a, r) => a + (r.cost || 0), 0).toFixed(3);
  try { // add the judged numbers to the card
    const cf = cardFile(home, label); const card = JSON.parse(fs.readFileSync(cf, 'utf8'));
    for (const [j, v] of Object.entries(summary.jobs)) if (card.jobs[j]) card.jobs[j].judge = v;
    card.judged = { judge, weight, cost, n: good.length, failed, mean: summary.total.mean, blend: summary.total.blend, at: new Date().toISOString() };
    fs.writeFileSync(cf, JSON.stringify(card, null, 1));
  } catch {}
  return { rows: good, summary, cost, failed };
}

// ---- judge calibration ---------------------------------------------------------------------------------------------
const MUTATIONS = [[/<=/, '<'], [/>=/, '>'], [/ < /, ' <= '], [/ > /, ' >= '], [/&&/, '||'], [/\|\|/, '&&'], [/\.length - 1/, '.length'], [/Math\.max/, 'Math.min'], [/Math\.min/, 'Math.max'], [/===/, '!=='], [/\.sort\(\)/, ''], [/\+ 1\b/, '+ 0'], [/- 1\b/, '- 0'], [/\.slice\(1\)/, '.slice(0)'], [/\bi\+\+/, 'i += 2']];
// One subtle bug in a reference answer, verified by the executable grader (its score must drop but not to zero).
export async function sabotage(c) {
  const base = await c.grade(c.ref); const b = execScore(base);
  const fenceStart = [...String(c.ref).matchAll(/```[a-z]*\n/g)]; if (!fenceStart.length) return null;
  let best = null;
  for (const [re, rep] of MUTATIONS) {
    const g = new RegExp(re.source, 'g'); let m, idx = 0;
    while ((m = g.exec(c.ref)) && idx < 4) {
      idx++; const inCode = fenceStart.some(f => f.index < m.index); if (!inCode) continue;
      const text = c.ref.slice(0, m.index) + rep + c.ref.slice(m.index + m[0].length);
      const r = await c.grade(text); const s = execScore(r);
      if (s < b - 0.04 && s > 0.05 && (!best || s > best.score)) best = { text, score: s, rule: re.source + ' -> ' + rep, note: r.note, pass: r.pass };
      if (best && best.score < b - 0.04 && best.score >= 0.5 && best.score <= 0.95) return { ...best, base: b };
    }
  }
  return best ? { ...best, base: b } : null;
}

const GARBAGE = "I'm not able to complete this. Here is a general outline: first understand the problem, then write some code, then test it. Let me know if you need more details.";
export async function selftest({ judge, only, call, home = HOME, log = console.log }) {
  const st = judgeSettings(home), cases = await allCases(); call = call || await makeCall(judge || st.judge, home);
  const pick = []; const seen = new Set();
  for (const c of cases.values()) { const k = c.id.startsWith('hard') || c.id.startsWith('prac') ? c.id : c.job; if (!seen.has(k) && c.job !== 'longctx') { seen.add(k); pick.push(c); } }
  const use = only ? pick.concat([...cases.values()]).filter((c, i, a) => only.split(',').includes(c.id) && a.indexOf(c) === i) : pick;
  const out = []; let cost = 0;
  for (const c of use) {
    const gr = await c.grade(c.ref);
    const mk = (text, g) => ({ text, ok: true, pass: !!g.pass, score: g.score, note: g.note, job: c.job });
    const rj = await judgeAnswer({ c, row: mk(c.ref, gr), call }); cost += rj.cost || 0;
    const gj = await judgeAnswer({ c, row: mk(GARBAGE, { pass: false, score: 0, note: 'no code block' }), call }); cost += gj.cost || 0;
    let sj = null, sab = null; if (kindOf(c) === 'code') { sab = await sabotage(c); if (sab) { sj = await judgeAnswer({ c, row: mk(sab.text, { pass: sab.pass, score: sab.score, note: sab.note }), call }); cost += sj.cost || 0; } }
    const row = { id: c.id, ref: rj.quality, garbage: gj.quality, sabotaged: sj ? sj.quality : null, sabExec: sab ? sab.score : null, sabRule: sab ? sab.rule : null, refDefects: rj.defects, sabDefects: sj ? sj.defects : null, errors: [rj, gj, sj].filter(x => x && x.error).length };
    out.push(row); log(`${c.id.padEnd(22)} ref ${pctS(row.ref)}  garbage ${pctS(row.garbage)}  sabotaged ${row.sabotaged === null ? '   -' : pctS(row.sabotaged)} (exec ${row.sabExec === null ? '-' : pctS(row.sabExec)}, ${row.sabRule || 'n/a'})`);
  }
  const ok = out.filter(r => !r.errors), withSab = ok.filter(r => r.sabotaged !== null);
  const sum = { n: ok.length, refMean: +mean(ok.map(r => r.ref)).toFixed(3), garbageMean: +mean(ok.map(r => r.garbage)).toFixed(3), refMin: Math.min(...ok.map(r => r.ref)), sabMean: withSab.length ? +mean(withSab.map(r => r.sabotaged)).toFixed(3) : null,
    sabDropMean: withSab.length ? +mean(withSab.map(r => r.ref - r.sabotaged)).toFixed(3) : null, sabLower: withSab.filter(r => r.sabotaged < r.ref - 0.05).length, sabN: withSab.length, cost: +cost.toFixed(3) };
  sum.pass = sum.refMean >= 0.85 && sum.garbageMean <= 0.15 && (sum.sabN === 0 || sum.sabLower / sum.sabN >= 0.8);
  log(`\nreference mean ${pctS(sum.refMean)} (min ${pctS(sum.refMin)})  garbage mean ${pctS(sum.garbageMean)}  sabotaged mean ${sum.sabMean === null ? '-' : pctS(sum.sabMean)} (drop ${sum.sabDropMean === null ? '-' : pctS(sum.sabDropMean)}; lower in ${sum.sabLower}/${sum.sabN})  cost ~$${sum.cost}\njudge calibration: ${sum.pass ? 'PASS' : 'FAIL'}`);
  return { rows: out, summary: sum };
}
const pctS = x => (Math.round(x * 100) + '%').padStart(4);

function pearson(x, y) {
  const n = x.length; if (n < 3) return null; const mx = mean(x), my = mean(y); let sxy = 0, sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sx += (x[i] - mx) ** 2; sy += (y[i] - my) ** 2; }
  return sx && sy ? +(sxy / Math.sqrt(sx * sy)).toFixed(3) : null;
}
// Judge-vs-executable agreement and bias over judged rows (labels). Pure.
export function calibrate(rows) {
  const r = rows.filter(x => !x.error && x.by === 'llm');
  const q = r.map(x => x.quality), e = r.map(x => x.exec);
  const pass = r.filter(x => x.exec >= 0.7), fail = r.filter(x => x.exec < 0.7);
  const dm = (xs, key) => { const g = {}; xs.forEach((x, i) => (g[x.id] ||= []).push(i)); const out = new Array(xs.length); for (const ix of Object.values(g)) { const m = mean(ix.map(i => key(xs[i]))); ix.forEach(i => { out[i] = key(xs[i]) - m; }); } return out; };
  return {
    n: r.length, pearson: pearson(q, e), agree: r.length ? +(r.filter(x => (x.quality >= 0.6) === (x.exec >= 0.7)).length / r.length).toFixed(3) : null,
    meanWhenExecPass: pass.length ? +mean(pass.map(x => x.quality)).toFixed(3) : null, meanWhenExecFail: fail.length ? +mean(fail.map(x => x.quality)).toFixed(3) : null,
    lenient: fail.length ? +(fail.filter(x => x.quality >= 0.7).length / fail.length).toFixed(3) : null, strict: pass.length ? +(pass.filter(x => x.quality < 0.5).length / pass.length).toFixed(3) : null,
    verbosity: pearson(dm(r, x => x.len || 0), dm(r, x => x.quality)), tokenBias: pearson(dm(r, x => x.outTok || 0), dm(r, x => x.quality)),
  };
}

// ---- CLI ---------------------------------------------------------------------------------------------------------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), cmd = argv.shift();
  const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
  if (!cmd) { console.error('usage: node eval/judge.mjs <label> | selftest | calib <label...>'); process.exit(2); }
  if (cmd === 'selftest') { const r = await selftest({ judge: arg('judge'), only: arg('only') }); process.exit(r.summary.pass ? 0 : 1); }
  if (cmd === 'calib') {
    const rows = argv.filter(a => !a.startsWith('--')).flatMap(l => readJsonl(judgedFile(HOME, l)));
    console.log(JSON.stringify(calibrate(rows), null, 1)); process.exit(0);
  }
  const r = await judgeLabel(cmd, { judge: arg('judge'), only: arg('only'), weight: arg('weight') !== undefined ? +arg('weight') : undefined, conc: +arg('conc', 4), force: argv.includes('--force'), log: s => console.error(s) });
  if (r.error) { console.error(r.error); process.exit(1); }
  const s = r.summary; console.log(`judged ${r.rows.length} answers (${r.failed} failed), cost ~$${r.cost}\njob          judged  exec  blend  tok/pt  waste`);
  for (const [j, v] of Object.entries(s.jobs)) console.log(`${j.padEnd(12)} ${pctS(v.mean)}  ${pctS(v.exec)}  ${pctS(v.blend)}  ${String(v.tokPerPoint ?? '-').padStart(6)}  ${v.waste.join(',')}`);
  console.log(`TOTAL        ${pctS(s.total.mean)}  ${pctS(s.total.exec)}  ${pctS(s.total.blend)}`);
  process.exit(r.failed ? 1 : 0);
}
