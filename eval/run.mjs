// Standard model-eval sequence. Measures ONE model (a local server, or Claude through the CLI as a reference) on every
// job type with executable graders, writes a capability card, and turns cards into job routing (bin/route.mjs).
//
//   node eval/run.mjs selftest                          graders accept their reference answers and reject empty answers
//   node eval/run.mjs run --label qwen4-iq2 [--base-url http://127.0.0.1:8088/v1] [--think off|low|high|on]
//                         [--reps 2] [--conc 3] [--only fix,review] [--max-tokens 12000] [--model name]
//   node eval/run.mjs run --label haiku --claude haiku   same battery on Claude (reference; costs a few cents)
//   --suite core (default) | long | hard | practical | all (= core + long, keeps old cards comparable) | everything (= core + long + hard)
//   The hard suite (cases-hard.mjs, 6 task types, graded by fraction of checks) is only run by `lc model measure` for models that already look HIGH.
//   node eval/run.mjs card <label>                      per-job table
//   node eval/run.mjs compare <labelA> <labelB> ...     jobs side by side
//   node eval/run.mjs route <label> [--ref haiku] [--apply]   verdict per job; --apply writes state/routing.local.json
// Verdict (MODEL-EVAL.md): REPLACE >= 90% of attempts passed (and >= 90% of the reference), FALLBACK 60-90% (route locally,
// fall back to Claude on failure), else KEEP CLAUDE. Writer jobs (fix, module, tests, edit, scout, text, longctx, constraint,
// logic) are not routed here: they are what the lc loop already sends to the local model; the card tells you how far to trust it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cases as coreCases, jobs as coreJobs } from './cases.mjs';
import { longCases } from './cases-long.mjs';
import { hardCases } from './cases-hard.mjs';
import { practicalCases } from './cases-practical.mjs';
const SUITE = process.argv.includes('--suite') ? process.argv[process.argv.indexOf('--suite') + 1] : 'core';
const SUITES = { core: [coreCases, coreJobs], long: [longCases, ['long']], hard: [hardCases, ['hard']], all: [[...coreCases, ...longCases], [...coreJobs, 'long']], practical: [practicalCases, ['practical']], everything: [[...coreCases, ...longCases, ...hardCases, ...practicalCases], [...coreJobs, 'long', 'hard', 'practical']] };
if (!SUITES[SUITE]) { console.error('unknown --suite ' + SUITE + ' (core|long|hard|practical|all|everything)'); process.exit(2); }
const [cases, jobs] = SUITES[SUITE];
import { localCall, JOBS as ROUTABLE } from '../bin/route.mjs';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2), cmd = argv.shift();
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const flag = k => argv.includes('--' + k);
const ANS = l => path.join(HOME, 'state', 'eval', l + '.answers.jsonl'); // every model answer, for eval/judge.mjs and inspection
const ROWS = l => path.join(HOME, 'state', 'eval', l + '.jsonl');
const CARD = l => path.join(HOME, 'eval', 'cards', l + '.json');
const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const pct = x => Math.round(x * 100) + '%';
const readRows = l => (fs.existsSync(ROWS(l)) ? fs.readFileSync(ROWS(l), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)) : []);

function cardOf(label, rows) {
  const by = {};
  for (const r of rows) { (by[r.job] ||= []).push(r); }
  const out = { label, at: new Date().toISOString(), jobs: {}, total: { n: rows.length, pass: rows.filter(r => r.pass).length } };
  for (const [j, rs] of Object.entries(by)) {
    out.jobs[j] = { n: rs.length, pass: rs.filter(r => r.pass).length, rate: +(rs.filter(r => r.pass).length / rs.length).toFixed(3), medSec: +med(rs.map(r => r.sec)).toFixed(1),
      meanScore: rs.some(r => r.score !== undefined) ? +(rs.reduce((a, r) => a + (r.score ?? (r.pass ? 1 : 0)), 0) / rs.length).toFixed(2) : undefined, meanOutTok: Math.round(rs.reduce((a, r) => a + (r.outTok || 0), 0) / rs.length), meanThinkTok: Math.round(rs.reduce((a, r) => a + (r.thinkTok || 0), 0) / rs.length), cost: +rs.reduce((a, r) => a + (r.cost || 0), 0).toFixed(4),
      cases: Object.fromEntries([...new Set(rs.map(r => r.id))].map(id => [id, rs.filter(r => r.id === id && r.pass).length + '/' + rs.filter(r => r.id === id).length])) };
  }
  return out;
}
const verdict = (rate, ref) => { const eff = ref ? rate / Math.max(ref, 0.01) : rate; return rate >= 0.9 && eff >= 0.9 ? 'REPLACE' : rate >= 0.6 && eff >= 0.6 ? 'FALLBACK' : 'KEEP CLAUDE'; };

async function pool(items, conc, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }

if (cmd === 'selftest') {
  let bad = 0;
  for (const c of cases) {
    const good = await c.grade(c.ref || ''), empty = await c.grade('');
    const ok = good.pass && !empty.pass; if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.id.padEnd(24)} ref ${good.pass ? 'pass' : 'FAIL (' + String(good.note).slice(0, 80) + ')'}  empty ${empty.pass ? 'PASSES (bad grader)' : 'fails'}`);
  }
  console.log(bad ? `${bad} grader problem(s)` : `all ${cases.length} graders sound`); process.exit(bad ? 1 : 0);
}

if (cmd === 'run') {
  const label = arg('label'); if (!label) { console.error('--label required'); process.exit(2); }
  const reps = +arg('reps', 2), conc = +arg('conc', 3), only = arg('only', '') ? arg('only').split(',') : null;
  const claude = arg('claude', ''), maxTokens = +arg('max-tokens', 12000), think = arg('think', 'low');
  const cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  const spec = { kind: 'local', baseUrl: arg('base-url', `http://${cfg.server.host}:${cfg.server.port}/v1`), model: arg('model'), think, maxTokens, temperature: +arg('temp', 0.6), timeoutSec: +arg('timeout', 900) };
  process.env.LC_NO_ROUTE = '1';
  let runAgent; if (claude) ({ runAgent } = await import(pathToFileURL(path.join(HOME, 'bin', 'agentcli.mjs')).href));
  const todo = []; for (const c of cases) if (!only || only.includes(c.job) || only.includes(c.id)) for (let r = 0; r < reps; r++) todo.push({ c, r });
  fs.mkdirSync(path.dirname(ROWS(label)), { recursive: true }); fs.writeFileSync(ROWS(label), ''); fs.writeFileSync(ANS(label), '');
  const t0 = Date.now(); let done = 0;
  await pool(todo, claude ? Math.min(conc, 4) : conc, async ({ c, r }) => {
    const s = Date.now(); let res;
    if (claude) { res = await runAgent({ role: 'checker', harness: 'claude-code', model: claude, prompt: c.prompt, cwd: path.join(HOME, 'state', 'eval', 'cwd'), timeoutMs: 300000, tools: 'none' }); }
    else res = await localCall(spec, c.prompt, { home: HOME });
    const text = res.ok ? res.text : '';
    let g; try { g = await c.grade(text); } catch (e) { g = { pass: false, note: 'grader error ' + e.message }; }
    const row = { label, id: c.id, job: c.job, rep: r, pass: !!g.pass, note: res.ok ? g.note : 'CALL FAILED: ' + res.error, score: g.score, outTok: res.usage?.output || 0, sec: +((Date.now() - s) / 1000).toFixed(1), cost: res.cost || 0, thinkTok: res.thinkTok || 0 };
    fs.appendFileSync(ROWS(label), JSON.stringify(row) + '\n'); fs.appendFileSync(ANS(label), JSON.stringify({ id: c.id, job: c.job, rep: r, text, pass: row.pass, score: g.score, note: g.note || '', outTok: row.outTok, thinkTok: row.thinkTok, sec: row.sec, ok: !!res.ok }) + '\n'); done++;
    process.stderr.write(`[${done}/${todo.length}] ${row.pass ? 'PASS' : 'fail'} ${c.id}#${r} ${row.sec}s ${row.outTok}tok ${row.note ? '- ' + String(row.note).slice(0, 70) : ''}\n`);
  });
  const card = cardOf(label, readRows(label)); card.config = claude ? { claude } : { baseUrl: spec.baseUrl, think, maxTokens, model: spec.model || null }; card.wallSec = Math.round((Date.now() - t0) / 1000); card.reps = reps;
  fs.mkdirSync(path.dirname(CARD(label)), { recursive: true }); fs.writeFileSync(CARD(label), JSON.stringify(card, null, 1));
  console.log(`card -> ${CARD(label)}  total ${card.total.pass}/${card.total.n}  wall ${card.wallSec}s`); process.exit(0);
}

const loadCard = l => JSON.parse(fs.readFileSync(CARD(l), 'utf8'));

if (cmd === 'card') {
  const c = loadCard(argv[0]);
  console.log(`${c.label}  ${c.total.pass}/${c.total.n}  ${JSON.stringify(c.config)}${c.judged ? '  judged by ' + c.judged.judge + ' (weight ' + c.judged.weight + ', cost $' + c.judged.cost + ')' : ''}\njob          pass   med s  out tok  think  judged  blend  tok/pt  cases`);
  for (const [j, v] of Object.entries(c.jobs)) { const q = v.judge; console.log(`${j.padEnd(12)} ${pct(v.rate).padStart(4)}${v.meanScore !== undefined ? ' (score ' + v.meanScore + ')' : ''}  ${String(v.medSec).padStart(6)}  ${String(v.meanOutTok).padStart(7)}  ${String(v.meanThinkTok ?? '-').padStart(5)}  ${q ? pct(q.mean).padStart(5) : '    -'}  ${q ? pct(q.blend).padStart(5) : '    -'}  ${q && q.tokPerPoint != null ? String(q.tokPerPoint).padStart(6) : '     -'}  ${Object.entries(v.cases).map(([k, x]) => k + ' ' + x).join(', ')}${q && q.waste && q.waste.length ? '  WASTE: ' + q.waste.join(',') : ''}`); }
  process.exit(0);
}

if (cmd === 'compare') {
  const cs = argv.filter(a => !a.startsWith('--')).map(loadCard);
  console.log('job'.padEnd(12) + cs.map(c => c.label.padEnd(22)).join(''));
  for (const j of jobs) console.log(j.padEnd(12) + cs.map(c => (c.jobs[j] ? `${pct(c.jobs[j].rate)} (${c.jobs[j].medSec}s, ${c.jobs[j].meanOutTok}t)` : '-').padEnd(22)).join(''));
  console.log('TOTAL'.padEnd(12) + cs.map(c => `${pct(c.total.pass / c.total.n)} (${c.total.pass}/${c.total.n}, ${c.wallSec ?? '?'}s wall)`.padEnd(22)).join(''));
  process.exit(0);
}

if (cmd === 'route') {
  const label = argv[0], ref = arg('ref', ''), c = loadCard(label), rc = ref ? loadCard(ref) : null;
  const routes = {}, lines = [];
  for (const [j, v] of Object.entries(c.jobs)) {
    const rr = rc?.jobs[j]?.rate, vd = verdict(v.rate, rr), routable = Object.keys(ROUTABLE).filter(k => ROUTABLE[k].tools === 'none');
    const evalJobToRoute = { review: 'review', triage: 'triage', dedupe: 'dedupe', summarize: 'summarize' }[j];
    lines.push(`${j.padEnd(11)} ${pct(v.rate).padStart(4)}${rr !== undefined ? ` (ref ${pct(rr)})` : ''}  ${vd.padEnd(11)} ${evalJobToRoute && routable.includes(evalJobToRoute) ? '-> routable job "' + evalJobToRoute + '"' : 'writer job (lc loop decides; see card)'}`);
    if (evalJobToRoute && routable.includes(evalJobToRoute) && vd !== 'KEEP CLAUDE') routes[evalJobToRoute] = { backend: 'local', fallback: 'claude-checker', verdict: vd };
  }
  console.log(lines.join('\n'));
  if (flag('apply')) {
    const f = path.join(HOME, 'state', 'routing.local.json'); const cur = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
    const out = { ...cur, backends: { ...(cur.backends || {}), local: { kind: 'local', baseUrl: c.config?.baseUrl || 'http://127.0.0.1:8088/v1', think: c.config?.think || 'low', maxTokens: c.config?.maxTokens || 8000, temperature: 0.3, timeoutSec: 300 } },
      routes: { ...(cur.routes || {}), ...Object.fromEntries(Object.entries(routes).map(([k, v]) => [k, { backend: v.backend, fallback: v.fallback }])) }, from: { card: label, ref: ref || null, at: new Date().toISOString() } };
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(out, null, 1)); console.log('wrote ' + f + ' (' + Object.keys(routes).length + ' route(s))');
  } else console.log('(dry run; add --apply to write state/routing.local.json)');
  process.exit(0);
}

console.log('usage: node eval/run.mjs selftest | run --label L [...] | card L | compare A B | route L [--ref R] [--apply]'); process.exit(2);
