import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseVerdict, qualityOf, buildPrompt, judgeAnswer, judgeLabel, summarize, calibrate, sabotage, allCases, kindOf, judgeSettings, execScore } from '../eval/judge.mjs';
import { measureDetailed } from '../bin/modelcap.mjs';
import { readCatalog } from '../bin/config.mjs';

const V = (o = {}) => JSON.stringify({ spec: 5, completeness: 5, robustness: 4, quality: 4, concision: 3, merge: 5, defects: ['minor'], verdict: 'ok', ...o });
const okCall = text => async () => ({ ok: true, text, cost: 0.01 });

test('parseVerdict: strict JSON with all six integer dimensions, clamped 0-5; prose and fences tolerated', () => {
  assert.equal(parseVerdict(V()).spec, 5);
  assert.equal(parseVerdict('```json\n' + V({ spec: 9, merge: -2 }) + '\n```').spec, 5);
  assert.equal(parseVerdict('Here you go: ' + V({ merge: -2 })).merge, 0);
  assert.equal(parseVerdict('{"spec":5}'), null);
  assert.equal(parseVerdict('not json'), null);
  assert.equal(parseVerdict(JSON.stringify({ spec: 'x', completeness: 1, robustness: 1, quality: 1, concision: 1, merge: 1 })), null);
});

test('qualityOf: spec counts double, concision is reported but not scored', () => {
  assert.equal(qualityOf({ spec: 5, completeness: 5, robustness: 5, quality: 5, concision: 0, merge: 5 }), 1);
  assert.equal(qualityOf({ spec: 0, completeness: 0, robustness: 0, quality: 0, concision: 5, merge: 0 }), 0);
  assert.equal(qualityOf({ spec: 5, completeness: 0, robustness: 0, quality: 0, concision: 0, merge: 0 }), +(10 / 30).toFixed(3));
});

test('buildPrompt is blind: task, reference, evidence and answer only; no model or label names', async () => {
  const cases = await allCases(); const c = cases.get('fix-off-by-one');
  const p = buildPrompt(c, 'MY ANSWER', '100% of hidden checks passed.');
  assert.match(p, /TASK GIVEN/); assert.match(p, /REFERENCE ANSWER/); assert.match(p, /MY ANSWER/); assert.match(p, /100% of hidden checks/);
  assert.doesNotMatch(p, /qwen|haiku|sonnet|opus|ornith|label/i);
  assert.equal(kindOf(c), 'code'); assert.equal(kindOf(cases.get('triage-retry')), 'text'); assert.equal(kindOf(cases.get('prac-review')), 'text');
  assert.match(buildPrompt(cases.get('triage-retry'), 'x', 'e'), /grounded in the given material/);
});

test('judgeAnswer: retries on invalid JSON, sums cost, empty answers cost nothing, exact-value cases use the executable result', async () => {
  const cases = await allCases(); const c = cases.get('fix-sort');
  let n = 0; const call = async () => (++n < 3 ? { ok: true, text: 'sorry, here is prose', cost: 0.01 } : { ok: true, text: V(), cost: 0.01 });
  const j = await judgeAnswer({ c, row: { text: 'x', ok: true, pass: true, score: 1, job: 'fix' }, call });
  assert.equal(n, 3); assert.equal(j.by, 'llm'); assert.equal(j.cost, 0.03); assert.ok(j.quality > 0.8);
  let calls = 0; const never = async () => { calls++; return { ok: true, text: V() }; };
  assert.equal((await judgeAnswer({ c, row: { text: '', ok: true, pass: false, job: 'fix' }, call: never })).quality, 0);
  assert.equal((await judgeAnswer({ c, row: { text: 'x', ok: false, pass: false, job: 'fix' }, call: never })).by, 'empty');
  const needle = cases.get('longctx-needle');
  assert.equal((await judgeAnswer({ c: needle, row: { text: '4172', ok: true, pass: true, job: 'longctx' }, call: never })).quality, 1);
  assert.equal(calls, 0);
  const bad = await judgeAnswer({ c, row: { text: 'x', ok: true, pass: true, job: 'fix' }, call: okCall('nope'), tries: 2 });
  assert.match(bad.error, /no valid JSON/);
});

function mkHome(rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-'));
  fs.mkdirSync(path.join(home, 'state', 'eval'), { recursive: true }); fs.mkdirSync(path.join(home, 'eval', 'cards'), { recursive: true }); fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state', 'eval', 'lab.answers.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'eval', 'cards', 'lab.json'), JSON.stringify({ label: 'lab', jobs: { fix: { n: 2, pass: 1 }, summarize: { n: 1, pass: 1 } }, total: { n: 3, pass: 2 } }));
  return home;
}

test('judgeLabel: judged rows, blend, tokens per quality point, waste flag, card update, cache on rerun', async () => {
  const home = mkHome([
    { id: 'fix-sort', job: 'fix', rep: 0, text: 'good', ok: true, pass: true, score: undefined, outTok: 100 },
    { id: 'fix-sort', job: 'fix', rep: 1, text: 'long bad', ok: true, pass: false, outTok: 3000 },
    { id: 'summarize-log', job: 'summarize', rep: 0, text: 's', ok: true, pass: true, outTok: 50 },
  ]);
  let n = 0; const call = async prompt => { n++; return { ok: true, text: /long bad/.test(prompt) ? V({ spec: 1, completeness: 1, robustness: 1, quality: 1, merge: 1 }) : V({ spec: 5, completeness: 5, robustness: 5, quality: 5, merge: 5 }), cost: 0.02 }; };
  const r = await judgeLabel('lab', { home, call, weight: 0.5, conc: 2 });
  assert.equal(r.rows.length, 3); assert.equal(n, 3); assert.equal(r.failed, 0); assert.equal(r.cost, 0.06);
  const good = r.rows.find(x => x.rep === 0 && x.id === 'fix-sort'), badr = r.rows.find(x => x.rep === 1);
  assert.equal(good.quality, 1); assert.equal(good.exec, 1); assert.equal(good.blend, 1);
  assert.equal(badr.exec, 0); assert.equal(badr.blend, +(0.5 * badr.quality).toFixed(3));
  const fix = r.summary.jobs.fix; assert.equal(fix.n, 2); assert.deepEqual(fix.waste, ['fix-sort']); assert.ok(fix.tokPerPoint > 100);
  const card = JSON.parse(fs.readFileSync(path.join(home, 'eval', 'cards', 'lab.json'), 'utf8'));
  assert.equal(card.jobs.fix.judge.n, 2); assert.equal(card.judged.weight, 0.5); assert.ok(card.judged.blend > 0);
  assert.equal(fs.readFileSync(path.join(home, 'state', 'eval', 'lab.judged.jsonl'), 'utf8').trim().split('\n').length, 3);
  n = 0; const again = await judgeLabel('lab', { home, call, weight: 0.5 }); assert.equal(n, 0); assert.equal(again.rows.length, 3); // cached
  n = 0; await judgeLabel('lab', { home, call, weight: 0.5, force: true }); assert.equal(n, 3);
  n = 0; const only = await judgeLabel('lab', { home, call, only: 'summarize', force: true }); assert.equal(only.rows.length, 1);
});

test('judgeLabel: no captured answers is an error, a judge that never answers is counted as failed, not fatal', async () => {
  const home = mkHome([{ id: 'fix-sort', job: 'fix', rep: 0, text: 'x', ok: true, pass: true, outTok: 1 }]);
  assert.match((await judgeLabel('nolabel', { home, call: okCall(V()) })).error, /no captured answers/);
  const r = await judgeLabel('lab', { home, call: okCall('garbage') }); assert.equal(r.failed, 1); assert.equal(r.rows.length, 0);
});

test('calibrate: agreement, leniency, strictness and a verbosity correlation within a case', () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push({ id: 'a', by: 'llm', quality: 0.9, exec: 1, len: 100 + i * 10, outTok: 50 });
  for (let i = 0; i < 4; i++) rows.push({ id: 'b', by: 'llm', quality: 0.2, exec: 0, len: 100 + i * 10, outTok: 50 });
  rows.push({ id: 'c', by: 'llm', quality: 0.8, exec: 0.1, len: 5, outTok: 1 }); // lenient
  const c = calibrate(rows);
  assert.equal(c.n, 11); assert.ok(c.pearson > 0.7); assert.equal(c.agree, +(10 / 11).toFixed(3)); assert.equal(c.lenient, +(1 / 5).toFixed(3)); assert.equal(c.strict, 0);
  assert.ok(c.meanWhenExecPass > c.meanWhenExecFail);
  assert.equal(calibrate([{ id: 'x', by: 'exec', quality: 1, exec: 1 }]).n, 0);
});

test('sabotage: injects one subtle bug that the executable grader notices but does not zero', async () => {
  const cases = await allCases(); const c = cases.get('prac-logstats');
  const s = await sabotage(c); assert.ok(s, 'a mutation was found'); assert.ok(s.score < s.base && s.score > 0.05); assert.notEqual(s.text, c.ref);
  const fixc = cases.get('fix-off-by-one'); const f = await sabotage(fixc); if (f) assert.ok(f.score < 1);
});

test('judge settings come from defaults.json modelJudge', () => {
  const st = judgeSettings(path.resolve(import.meta.dirname, '..'));
  assert.equal(st.judge, 'sonnet'); assert.equal(st.judgeWeight, 0.5); assert.ok(st.wasteTok > 0); assert.equal(execScore({ pass: true }), 1); assert.equal(execScore({ pass: false, score: 0.4 }), 0.4);
});

// ---- measureDetailed in deep mode with a mocked runner and a mocked judge
function mockDeep(rates, judgeBlend) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcap-d-'));
  fs.mkdirSync(path.join(home, 'config'), { recursive: true }); fs.mkdirSync(path.join(home, 'eval', 'cards'), { recursive: true }); fs.mkdirSync(path.join(home, 'state', 'eval'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'models.json'), JSON.stringify({ m1: { file: 'M1.gguf' } }));
  const card = (l, rate, jobs) => fs.writeFileSync(path.join(home, 'eval', 'cards', l + '.json'), JSON.stringify({ total: { n: 10, pass: Math.round(rate * 10) }, jobs: jobs || {} }));
  card('haiku-v2', 1); card('haiku-long', 1); // reference cards exist but have NO captured answers yet
  const calls = [], judged = [];
  const run = async (h, node, args) => {
    const label = args[args.indexOf('--label') + 1], suite = args[args.indexOf('--suite') + 1], think = args[args.indexOf('--think') + 1];
    calls.push(suite + ':' + (args.includes('--think') ? think : 'claude') + ':' + (args.includes('--reps') ? args[args.indexOf('--reps') + 1] : '-'));
    fs.writeFileSync(path.join(home, 'state', 'eval', label + '.answers.jsonl'), '{}\n');
    card(label, rates[suite + (suite === 'long' ? '-' + think : '')] ?? 0.9, { [suite]: { n: 4, pass: 3, rate: 0.75, meanScore: 0.8 } });
    return true;
  };
  const judge = async (label, o) => { judged.push(label); const b = typeof judgeBlend === 'function' ? judgeBlend(label) : judgeBlend; return { summary: { total: { n: 4, blend: b, mean: b, exec: 0.9 } }, cost: 0.5, failed: 0 }; };
  return { home, calls, judged, run, judge };
}
const withServer = async fn => { const f = globalThis.fetch; globalThis.fetch = async () => ({ ok: true }); try { return await fn(); } finally { globalThis.fetch = f; } };

test('measureDetailed deep: reruns the reference to capture its answers, judges everything, practical joins hard, blended numbers decide', async () => {
  const m = mockDeep({ core: 0.9, 'long-off': 0.9, 'long-high': 0.9 }, label => (/haiku/.test(label) ? 0.95 : 0.9));
  const r = await withServer(() => measureDetailed({ home: m.home, cfg: {}, flags: { model: 'm1', force: true }, log: () => {}, run: m.run, judge: m.judge, deep: true }));
  assert.deepEqual(m.calls.slice(0, 2), ['core:claude:2', 'long:claude:3']); // reference rerun (answers were missing)
  assert.ok(m.calls.includes('core:low:2') && m.calls.includes('long:off:3') && m.calls.includes('long:high:3'));
  assert.ok(m.calls.some(c => c.startsWith('hard:')) && m.calls.some(c => c.startsWith('practical:')));
  assert.ok(m.judged.includes('cap-m1-core') && m.judged.includes('haiku-v2') && m.judged.includes('cap-m1-practical'));
  assert.equal(r.capability, 'high'); assert.equal(r.measured.judged, true); assert.equal(r.measured.judge, 'sonnet'); assert.equal(r.measured.hard, 0.9); assert.equal(r.measured.practical, 0.9);
  assert.ok(r.measured.judgeCost > 0); assert.equal(readCatalog(m.home).m1.capability, 'high');
});

test('measureDetailed deep: a weak judged practical/hard score demotes; a failing judge falls back to executable scores', async () => {
  const lowHard = mockDeep({}, label => (/practical|hard/.test(label) ? 0.3 : 0.95));
  const r = await withServer(() => measureDetailed({ home: lowHard.home, cfg: {}, flags: { model: 'm1', force: true }, log: () => {}, run: lowHard.run, judge: lowHard.judge, deep: true }));
  assert.equal(r.capability, 'medium'); assert.equal(r.measured.demoted, true);
  const broken = mockDeep({ core: 0.9, 'long-off': 0.9, 'long-high': 0.9 }, 0.9);
  const r2 = await withServer(() => measureDetailed({ home: broken.home, cfg: {}, flags: { model: 'm1', force: true }, log: () => {}, run: broken.run, judge: async () => ({ error: 'claude unavailable' }), deep: true }));
  assert.equal(r2.code, 0); assert.equal(r2.measured.judged, false); assert.equal(r2.capability, 'high');
});
