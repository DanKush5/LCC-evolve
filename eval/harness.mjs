// Harness-mode eval: the same cases as the battery, but the local model works the way a coding agent does: it can write
// files into a throwaway sandbox, RUN them (node only, fs-restricted by `node --permission`, 15 s timeout), read the output
// and revise, and optionally a local reviewer critiques / tests its work. Pattern borrowed from mini-swe-agent / aider
// (run -> read output -> fix; reviewer = a second conversation), implemented in ~200 lines on the OpenAI-compatible endpoint
// so it can run inside the eval without installing anything.
//
//   node eval/harness.mjs run --arm 1,2,3,4,5 [--only id,id] [--reps 2] [--conc 2] [--label h] [--max-runs 4]
//   node eval/harness.mjs report <label-prefix>      per-arm table from the rows (+ judged blend when judged)
//   node eval/harness.mjs selftest                   protocol parser checks (no server)
//
// Arms (thinking is ALWAYS off):
//   1 one-shot                      baseline, same prompt as the battery
//   2 self-run                      writer tests its own code in the sandbox before FINAL (max N runs)
//   3 review                        one-shot, local reviewer gives concrete edits (no execution), writer revises once
//   4 self-run + exec review        arm 2, then a reviewer who gets an execution report; writer (can run) revises once
//   5 reviewer-tests                arm 2, then the reviewer WRITES AND RUNS ITS OWN TESTS against the answer (max 2 cycles)
// Rows/answers are written in the battery's format (state/eval/<label>.rows|answers.jsonl) so `node eval/judge.mjs <label>` judges them.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as L from './lib.mjs';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CASES = ['tests-slugify', 'tests-intervals', 'logic-tictactoe', 'module-duration', 'long-expr', 'hard-multifile', 'hard-cache', 'hard-cron', 'hard-debug', 'prac-retry', 'prac-tests', 'prac-logstats'];

// ---------- protocol (pure, tested by selftest) ----------
export const protocol = maxRuns => `\n\n---\nYou work in a sandbox (Node.js, ES modules, no network). BEFORE you answer, test your work by running it. To run something, reply with the files you want written as code blocks whose FIRST line is "// FILE: name.mjs", then on its own line "RUN: node name.mjs". You get the output (stdout, stderr, exit code) back. Files persist between runs. You may run at most ${maxRuns} times. Write real checks (assert the behaviour the task asks for, do not just print), run them, and fix what fails. When you are satisfied, reply with a line "FINAL:" followed by your final answer in exactly the format the task above asks for (nothing about the sandbox).`;

// The final answer must be in the task's fenced format; small models sometimes drop the fences: re-fence raw code / "// FILE:" sections.
export function fenceFinal(text) {
  const s = String(text || '').trim(); if (!s || s.includes('```')) return s;
  const re = /^[ \t]*\/\/\s*FILE:\s*([\w.\/-]+)[ \t]*$/gm, marks = []; let m; while ((m = re.exec(s))) marks.push({ n: m[1], end: m.index + m[0].length, at: m.index });
  if (marks.length) return marks.map((k, i) => '```js\n// FILE: ' + k.n + '\n' + s.slice(k.end, i + 1 < marks.length ? marks[i + 1].at : s.length).trim() + '\n```').join('\n\n');
  return /\bexport\b|\bfunction\b|=>|\bimport\b/.test(s) ? '```js\n' + s + '\n```' : s;
}
export function parseTurn(text) {
  const t = String(text || '');
  const f = /^[ \t>*#]*FINAL:?[ \t*]*$/im.exec(t) || /^[ \t>*#]*FINAL:[ \t]*/im.exec(t);
  const files = {};
  for (const b of L.blocks(t)) { const m = /^\s*\/\/\s*FILE:\s*([\w.\/-]+)\s*\n/.exec(b.body); if (m) files[m[1]] = b.body.slice(m[0].length); }
  const run = /^[ \t>*#]*RUN:[ \t]*(.+?)[ \t*]*$/im.exec(t);
  // the model often writes "// FILE: name" sections WITHOUT code fences: take them too (a section ends at the next FILE line, a fence line, RUN: or FINAL:)
  { const re = /^[ \t]*\/\/\s*FILE:\s*([\w.\/-]+)[ \t]*$/gm, marks = []; let m; while ((m = re.exec(t))) marks.push({ n: m[1], end: m.index + m[0].length, at: m.index });
    marks.forEach((k, i) => { if (k.n in files) return; let body = t.slice(k.end, i + 1 < marks.length ? marks[i + 1].at : t.length); const cut = /^[ \t>*#]*(?:RUN:|FINAL:|```)/m.exec(body); if (cut) body = body.slice(0, cut.index); files[k.n] = body.replace(/^\r?\n/, '').replace(/\s+$/, '') + '\n'; }); }
  if (f && (!run || f.index < run.index)) return { kind: 'final', final: fenceFinal(t.slice(f.index + f[0].length)), files };
  if (run) { // a code block without a FILE header goes to the file the RUN line names (small models forget the header)
    const tgt = (/^node\s+([\w.\/-]+)/.exec(run[1].trim()) || [])[1], loose = L.blocks(t).filter(b => /^(js|javascript|mjs|node|)$/.test(b.lang) && !/^\s*\/\/\s*FILE:/.test(b.body)).map(b => b.body);
    if (tgt && !(tgt in files) && loose.length) files[tgt] = loose.sort((a, b) => b.length - a.length)[0];
    return { kind: 'run', cmd: run[1].trim(), files }; }
  return { kind: 'final', final: fenceFinal(t), files, implicit: true };
}

// ---------- sandbox ----------
export function makeSandbox(seed = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-hsb-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const sb = { dir, runs: 0, log: [], vmMs: 0, vmN: 0,
    write(files) { for (const [n, c] of Object.entries(files)) { const p = path.resolve(dir, n); if (!p.startsWith(dir)) continue; fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); } },
    async exec(cmd) {
      sb.runs++;
      const m = /^node\s+([\w.\/-]+)((?:\s+[\w.=\/-]+)*)$/.exec(cmd);
      if (!m) { const o = '[sandbox] only "node <file>" can be run'; sb.log.push({ cmd, out: o }); return o; }
      const file = path.resolve(dir, m[1]);
      if (!file.startsWith(dir) || !fs.existsSync(file)) { const o = '[sandbox] no such file: ' + m[1]; sb.log.push({ cmd, out: o }); return o; }
      const tx = Date.now(); const r = L.sandboxExec(dir, file, m[2].trim().split(/\s+/).filter(Boolean), 15000);
      const body = r.full.trim();
      const out = `[exit ${r.timedOut ? 'timeout' : r.status}]\n` + (body.length > 2200 ? body.slice(0, 1100) + '\n[...]\n' + body.slice(-1000) : body);
      sb.vmMs += Date.now() - tx; sb.vmN++; sb.log.push({ cmd, out }); return out;
    },
    async done() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } };
  sb.write(seed); return sb;
}

// ---------- model calls (thinking always off) ----------
const meterStore = new AsyncLocalStorage();
let CFG = null;
const cfg = () => (CFG ||= (() => { const c = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8')); let key = ''; try { key = fs.readFileSync(path.join(HOME, 'secrets', 'api-key.txt'), 'utf8').trim(); } catch {} return { base: `http://${c.server.host}:${c.server.port}/v1`, key }; })());
export async function chat(messages, { maxTokens = 8000, temperature = 0.6, call } = {}) {
  if (call) return call(messages);
  const { base, key } = cfg(); const t0 = Date.now();
  const res = await fetch(base + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(600000),
    body: JSON.stringify({ messages, max_tokens: maxTokens, temperature, top_p: 0.95, top_k: 20, chat_template_kwargs: { enable_thinking: false } }) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json(); const u = j.usage || {}, tm = j.timings || {}; const sec = (Date.now() - t0) / 1000;
  const m = meterStore.getStore(); if (m) { m.calls++; m.inTok += u.prompt_tokens || 0; m.outTok += u.completion_tokens || 0; m.genSec += sec; m.promptMs += tm.prompt_ms || 0; m.decMs += tm.predicted_ms || 0; m.promptN += tm.prompt_n || 0; m.cacheN += tm.cache_n || 0; }
  return { text: String(j.choices?.[0]?.message?.content ?? ''), out: u.completion_tokens || 0, sec };
}

// A writer/reviewer conversation with the sandbox. -> { final, out, turns, runs, transcript }
export async function agentLoop({ messages, sandbox, maxRuns, call, tally, mustRun = false }) {
  const msgs = [...messages]; let final = '', last = '', turns = 0, nudges = 0;
  for (let i = 0; i < maxRuns + 5; i++) {
    const r = await chat(msgs, { call }); turns++; tally.out += r.out || 0; last = r.text;
    msgs.push({ role: 'assistant', content: r.text });
    const p = parseTurn(r.text);
    if (p.kind === 'final' && mustRun && sandbox.runs === 0 && nudges < 2) { nudges++; msgs.push({ role: 'user', content: 'You have not run anything yet. Do it now: reply with your test/check file as a code block whose first line is "// FILE: name.mjs" (include the code under test in a file too), then a line "RUN: node name.mjs". Only after you have seen the output may you reply with FINAL:.' }); continue; }
    if (p.kind === 'final') { final = p.final; break; }
    if (sandbox.runs >= maxRuns) { msgs.push({ role: 'user', content: `Run budget used (${maxRuns}). Reply now with "FINAL:" and your final answer.` }); continue; }
    sandbox.write(p.files); const out = await sandbox.exec(p.cmd);
    if (/^\[sandbox\] (no such file|only)/.test(out)) sandbox.runs--; // an invalid command does not use up a run
    msgs.push({ role: 'user', content: `${out}\n\n(${maxRuns - sandbox.runs} run(s) left. Fix what failed, or reply "FINAL:" with the answer.)` });
  }
  if (!final) { const p = parseTurn(last); final = p.kind === 'final' ? p.final : ''; }
  return { final, turns, runs: sandbox.runs, msgs };
}

// ---------- reviewer ----------
const REVIEW = (task, answer, extra = '') => `You are a strict senior code reviewer. TASK given to the author:\n\n${task}\n\n=== AUTHOR'S ANSWER ===\n${answer}\n=== END ===\n${extra}\nList the concrete defects that would make this answer fail the task's requirements (think about the edge cases the task implies). For EACH give the exact edit: quote the faulty lines and write the replacement. Maximum 8 items, most important first, no praise, no full rewrite. If you find nothing wrong reply exactly: LGTM`;
const isLgtm = t => /^\s*LGTM\b/i.test(String(t || '')) && String(t).length < 80;

// files of an answer for the sandbox: "// FILE:" blocks, else the main code block named after the first *.mjs in the task
export function answerFiles(prompt, answer) {
  const files = {}; for (const b of L.blocks(answer)) { const m = /^\s*\/\/\s*FILE:\s*([\w.\/-]+)\s*\n/.exec(b.body); if (m) files[m[1]] = b.body.slice(m[0].length); }
  if (Object.keys(files).length) return files;
  const c = L.code(answer); if (!c) return {};
  const nm = (/\b([A-Za-z][\w-]*\.mjs)\b/.exec(prompt) || [])[1] || 'sol.mjs'; return { [nm]: c };
}

const REVISE = fb => `A reviewer gave this feedback on your answer:\n\n${fb}\n\nCheck each point yourself (some may be wrong). Apply the valid ones. Reply with your COMPLETE corrected final answer in exactly the original format.`;

export async function runArm(arm, c, o = {}) {
  const meter = { calls: 0, inTok: 0, outTok: 0, genSec: 0, promptMs: 0, decMs: 0, promptN: 0, cacheN: 0, vmMs: 0, vmN: 0 };
  const res = await meterStore.run(meter, () => runArmInner(arm, c, o));
  return { ...res, meter };
}
async function runArmInner(arm, c, { pb = 2, call, sbFactory = makeSandbox } = {}) {
  const maxRuns = pb;
  const tally = { out: 0 }; const t0 = Date.now(); const prompt = c.prompt; let rounds = 0, runs = 0, answer = '', tests = '';
  const sbs = []; const mk = seed => { const s = sbFactory(seed); sbs.push(s); return s; };
  try {
    if (arm === 1) { const r = await chat([{ role: 'user', content: prompt }], { call }); tally.out += r.out || 0; answer = r.text; rounds = 1; }
    else if (arm === 2 || arm === 4 || arm === 5 || arm === 6) {
      const sb = mk({}); const w = await agentLoop({ messages: [{ role: 'user', content: prompt + protocol(maxRuns) }], sandbox: sb, maxRuns, call, tally, mustRun: true });
      answer = w.final; rounds = w.turns; runs = w.runs;
      if (arm === 4 && answer) {
        const files = answerFiles(prompt, answer), sb2 = mk(files);
        const smoke = [];
        for (const f of Object.keys(files).filter(f => /\.mjs$/.test(f))) { const sm = '__smoke_' + f.replace(/\W/g, '_') + '.mjs'; sb2.write({ [sm]: `import * as m from './${f}'; console.log(${JSON.stringify(f)}, 'loads; exports:', Object.keys(m).join(', ') || '(none)');` }); smoke.push(await sb2.exec('node ' + sm)); }
        const own = sb.log.slice(-2).map(x => `$ ${x.cmd}\n${x.out}`).join('\n\n');
        const rv = await chat([{ role: 'user', content: REVIEW(prompt, answer, `\n=== EXECUTION REPORT (harness ran it) ===\n${smoke.join('\n') || '(nothing to load)'}\n--- author's own last runs ---\n${own || '(the author never ran anything)'}\n=== END ===\n`) }], { call }); tally.out += rv.out || 0; rounds++;
        if (!isLgtm(rv.text)) { const sb3 = mk(files); const w2 = await agentLoop({ messages: [{ role: 'user', content: prompt + protocol(pb) }, { role: 'assistant', content: 'FINAL:\n' + answer }, { role: 'user', content: REVISE(rv.text) + ' You may run code first (RUN:) to verify, then reply with FINAL:.' }], sandbox: sb3, maxRuns: pb, call, tally }); if (w2.final) answer = w2.final; rounds += w2.turns; runs += w2.runs; }
      }
      if (arm === 6 && answer) { // cheap handoff: a SEPARATE tester writes + runs + fixes its own tests (max 3 runs), no writer revision; Claude fixes afterwards
        const files = answerFiles(prompt, answer), sbt = mk(files);
        const intro = `You are a tester. TASK given to the author:\n\n${prompt}\n\nThe author's answer is saved in your sandbox as: ${Object.keys(files).join(', ') || '(no file could be extracted)'}.\nWrite tests in check.mjs asserting the behaviour the TASK describes (derive expected values from the task text only, never from the author's output). Run them with "RUN: node check.mjs". If a test fails, decide whether the author's code or YOUR test misreads the TASK; fix your own test mistakes and rerun (at most 3 runs). Finish with "FINAL:" followed by your final check.mjs in a "// FILE: check.mjs" section and then the last run's output (or ALL PASS).` + protocol(3).split('\n\n---\n')[0];
        const tv = await agentLoop({ messages: [{ role: 'user', content: intro }], sandbox: sbt, maxRuns: 3, call, tally, mustRun: true }); rounds += tv.turns; runs += tv.runs; tests = tv.final || '(the tester produced nothing)';
      }
      if (arm === 5 && answer) {
        for (let cycle = 0; cycle < pb; cycle++) {
          const files = answerFiles(prompt, answer), sbr = mk(files);
          const intro = `You are a strict tester. TASK given to the author:\n\n${prompt}\n\nThe author's answer is saved in your sandbox as: ${Object.keys(files).join(', ') || '(no file could be extracted)'}.\nWrite YOUR OWN tests in check.mjs that assert the behaviour the TASK requires (derive expected values by reasoning from the task text, never from the author's output). Run them with "RUN: node check.mjs". If a test fails decide whether the author's code or your test is wrong. You may run at most ${pb} times. Finish with "FINAL:" followed by either exactly OK (the answer meets everything you tested) or FAILURES: and, for each GENUINE bug in the author's code, the failing input, expected vs actual, and the exact edit to make.` + protocol(pb).split('\n\n---\n')[0];
          const rv = await agentLoop({ messages: [{ role: 'user', content: intro }], sandbox: sbr, maxRuns: pb, call, tally, mustRun: true }); rounds += rv.turns; runs += rv.runs;
          if (!rv.final || /^\s*OK\b/i.test(rv.final)) break;
          const sbw = mk(files); const w2 = await agentLoop({ messages: [{ role: 'user', content: prompt + protocol(pb) }, { role: 'assistant', content: 'FINAL:\n' + answer }, { role: 'user', content: REVISE('A tester wrote and ran their own tests against your code:\n' + rv.final) + ' You may run code first (RUN:) to verify, then reply with FINAL:.' }], sandbox: sbw, maxRuns: pb, call, tally });
          rounds += w2.turns; runs += w2.runs; if (w2.final) answer = w2.final; else break;
        }
      }
    } else if (arm === 3) {
      const r = await chat([{ role: 'user', content: prompt }], { call }); tally.out += r.out || 0; answer = r.text; rounds = 1;
      const rv = await chat([{ role: 'user', content: REVIEW(prompt, answer) }], { call }); tally.out += rv.out || 0; rounds++;
      if (!isLgtm(rv.text)) { const r2 = await chat([{ role: 'user', content: prompt }, { role: 'assistant', content: answer }, { role: 'user', content: REVISE(rv.text) }], { call }); tally.out += r2.out || 0; answer = r2.text; rounds++; }
    } else throw new Error('unknown arm ' + arm);
  } finally { const mt = meterStore.getStore(); for (const s of sbs) { if (mt) { mt.vmMs += s.vmMs || 0; mt.vmN += s.vmN || 0; } await s.done(); } }
  return { used: sbs.length > 0, trace: sbs.flatMap(s => s.log.map(x => x.cmd + ' -> ' + String(x.out).slice(0, 240))), text: answer, tests, outTok: tally.out, sec: +((Date.now() - t0) / 1000).toFixed(1), rounds, runs };
}

// Claude fixer for arm 6: short fix pass over the local draft + the tester's tests/failing output. No tools, 2 turns max. -> { ok, text, inTok, outTok, cost, sec, error }
async function claudeFix(c, res, model) {
  const { runAgent } = await import(pathToFileURL(path.join(HOME, 'bin', 'agentcli.mjs')).href);
  const prompt = `A small local model drafted this solution to a task. Make the smallest edit that makes it correct and keep the output format the task requires.\n\n=== TASK ===\n${c.prompt}\n=== LOCAL DRAFT ===\n${res.text}\n=== INDEPENDENT TESTER (its tests may themselves be wrong; judge against the TASK) ===\n${String(res.tests).slice(0, 6000)}\n=== END ===\nReply with the COMPLETE corrected final answer only, in the format the task asks for, no commentary.`;
  const t0 = Date.now(); const a = await runAgent({ role: 'checker', harness: 'claude-code', model, prompt, cwd: path.join(HOME, 'state', 'eval', 'cwd'), timeoutMs: 300000, tools: 'none', maxTurns: 2 });
  return { ok: !!a.ok, text: a.text || '', inTok: a.usage?.input || 0, outTok: a.usage?.output || 0, cost: a.cost || 0, sec: +((Date.now() - t0) / 1000).toFixed(1), error: a.ok ? '' : a.error };
}
const lineSet = s => new Set(String(s).split('\n').map(x => x.trim()).filter(Boolean));
const changedFrac = (a, b) => { const A = lineSet(a), B = lineSet(b); if (!B.size) return 1; let k = 0; for (const x of B) if (!A.has(x)) k++; return +(k / B.size).toFixed(2); };

// ---------- CLI ----------
const argv = process.argv.slice(2), cmd = argv[0] && !argv[0].startsWith('--') ? argv.shift() : '';
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const rowsF = l => path.join(HOME, 'state', 'eval', l + '.jsonl'), ansF = l => path.join(HOME, 'state', 'eval', l + '.answers.jsonl');
const readJ = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)) : []);
const avg = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
// per-arm averages that explain wall time: rounds (model calls), tokens per round, decode tok/s (server timings), generation and VM seconds
export const perfOf = rs => ({ rounds: +avg(rs.map(x => x.rounds || 0)).toFixed(2), tokPerRound: Math.round(avg(rs.map(x => x.tokPerRound || 0))), decTps: +avg(rs.filter(x => x.decTps).map(x => x.decTps)).toFixed(1), inTok: Math.round(avg(rs.map(x => x.inTok || 0))), genSec: +avg(rs.map(x => x.genSec || 0)).toFixed(1), promptSec: +avg(rs.map(x => x.promptSec || 0)).toFixed(1), vmExecSec: +avg(rs.map(x => x.vmSec || 0)).toFixed(1), vmResetSec: +avg(rs.map(x => x.resetSec || 0)).toFixed(1), sec: +avg(rs.map(x => x.sec || 0)).toFixed(1) });
// timing / token breakdown of one case (meter filled by chat() and the sandboxes): decode tok/s comes from the server's own timings
export const metrics = res => { const m = res.meter || {}; return { promptN: m.promptN || 0, cacheN: m.cacheN || 0, calls: m.calls || 0, inTok: m.inTok || 0, genSec: +(m.genSec || 0).toFixed(1), decTps: m.decMs ? +((m.outTok || 0) / (m.decMs / 1000)).toFixed(1) : 0, promptSec: +((m.promptMs || 0) / 1000).toFixed(1), vmSec: +((m.vmMs || 0) / 1000).toFixed(1), vmN: m.vmN || 0, resetSec: res.resetSec || 0, tokPerRound: m.calls ? Math.round((m.outTok || 0) / m.calls) : 0 }; };
async function pool(items, conc, fn) { let i = 0; await Promise.all(Array.from({ length: conc }, async (_, w) => { while (i < items.length) { const k = i++; await fn(items[k], k, w); } })); }

if (cmd === 'selftest') {
  let bad = 0; const ok = (n, v) => { if (!v) { bad++; console.log('FAIL', n); } else console.log('ok  ', n); };
  ok('final', parseTurn('thinking\nFINAL:\n```js\nx\n```').kind === 'final' && parseTurn('FINAL:\n```js\nx\n```').final.includes('x'));
  ok('run', (() => { const p = parseTurn('```js\n// FILE: a.mjs\nconsole.log(1)\n```\nRUN: node a.mjs'); return p.kind === 'run' && p.cmd === 'node a.mjs' && p.files['a.mjs'].includes('console'); })());
  ok('unfenced FILE sections', (() => { const p = parseTurn('// FILE: a.mjs\nexport const a = 1;\n// FILE: t.mjs\nimport { a } from "./a.mjs";\nconsole.log(a);\nRUN: node t.mjs'); return p.kind === 'run' && p.cmd === 'node t.mjs' && /export const a/.test(p.files['a.mjs']) && /console.log/.test(p.files['t.mjs']) && !/RUN/.test(p.files['t.mjs']); })());
  ok('fenceFinal', fenceFinal('// FILE: a.mjs\nexport const a = 1;').startsWith('```js') && fenceFinal('```js\nx\n```') === '```js\nx\n```');
  ok('implicit final', parseTurn('```js\nexport const a=1\n```').kind === 'final');
  ok('sandbox run', await (async () => { const s = makeSandbox({ 'a.mjs': 'console.log("hi")' }); const o = await s.exec('node a.mjs'); const e = await s.exec('rm -rf /'); await s.done(); return /exit 0/.test(o) && /hi/.test(o) && /only "node/.test(e); })());
  ok('sandbox blocks outside read', await (async () => { const s = makeSandbox({ 'a.mjs': `import fs from 'fs'; try{fs.readFileSync(${JSON.stringify(process.execPath)});console.log('LEAK')}catch{console.log('blocked')}` }); const o = await s.exec('node a.mjs'); await s.done(); return /blocked/.test(o); })());
  process.exit(bad ? 1 : 0);
}

if (cmd === 'run') {
  const { allCases } = await import('./judge.mjs');
  const execKind = arg('exec', 'vm'), vms = String(arg('vms', 'ev1,ev2')).split(',').filter(Boolean);
  const arms = String(arg('arm', '1,2,3,4,5')).split(',').map(Number), reps = +arg('reps', 2), conc = +arg('conc', execKind === 'vm' ? vms.length : 2), shared = execKind === 'vm' && conc > vms.length, resume = argv.includes('--resume'), pb = +arg('max-passbacks', (() => { try { return JSON.parse(fs.readFileSync(path.join(HOME, 'config', 'defaults.json'), 'utf8')).harnessEval?.maxPassbacks; } catch { return undefined; } })() ?? 2), pfx = arg('label', 'h');
  const only = arg('only', '') ? arg('only').split(',') : CASES; const all = await allCases(); const cases = only.map(id => all.get(id)).filter(Boolean);
  const doneKeys = new Set(); if (resume) for (const a of arms) { try { for (const x of readJ(rowsF(`${pfx}-arm${a}`))) if (!/ARM FAILED|fetch failed/.test(String(x.note || '')) && (x.rounds || x.pass)) doneKeys.add(`${a}|${x.id}|${x.rep}`); } catch {} }
  const todo = []; for (const a of arms) for (const c of cases) for (let r = 0; r < reps; r++) if (!doneKeys.has(`${a}|${c.id}|${r}`)) todo.push({ a, c, r });
  for (const a of arms) { const l = `${pfx}-arm${a}`; fs.mkdirSync(path.dirname(rowsF(l)), { recursive: true }); if (!resume) { fs.writeFileSync(rowsF(l), ''); fs.writeFileSync(ansF(l), ''); } }
  let done = 0; const t0 = Date.now(); let vmx = null, lastProbe = null, lowStreak = 0;
  const minTps = +arg('min-tps', 40); // abort when >=3 slots (or all conc) are busy and total decode stays under this for 2 samples
  const probeTimer = setInterval(async () => { try { const p = await decodeProbe(4000); lastProbe = p; if (p.busy >= Math.min(3, conc) && p.busy >= 2 && p.tps < minTps) { if (++lowStreak >= 2) { process.stderr.write('ABORT: decode collapse (busy ' + p.busy + ', ' + p.tps + ' tok/s total, ' + p.gpu + ') - lower -c / -np\n'); fs.appendFileSync(path.join(HOME, 'state', 'eval', pfx + '-gpu.log'), new Date().toISOString() + ' COLLAPSE ' + JSON.stringify(p) + '\n'); process.exit(4); } } else lowStreak = 0; } catch {} }, 25000); probeTimer.unref();
  if (execKind === 'vm') { // model code runs inside leased lc VMs (never on the host); host-restricted is opt-in with --exec host
    vmx = await import('./vmexec.mjs');
    for (const v of vms) if (!(await vmx.vmReady(v))) { console.error(`VM ${v} is not ready (needs node at C:\\lc\\node\\node.exe; see header of eval/vmexec.mjs)`); process.exit(2); }
    for (const v of vms) await vmx.vmReset(v);
  }
  await pool(todo, conc, async ({ a, c, r }, _k, w) => {
    const l = `${pfx}-arm${a}`; let res;
    try { res = await runArm(a, c, { pb, ...(vmx ? { sbFactory: seed => vmx.vmSandbox(vms[w % vms.length], seed) } : {}) }); if (vmx && res.used && !shared) { const tr = Date.now(); await vmx.vmReset(vms[w]); res.resetSec = +((Date.now() - tr) / 1000).toFixed(1); } } catch (e) { res = { text: '', outTok: 0, sec: 0, rounds: 0, runs: 0, error: String(e.message || e) }; }
    let g; try { g = await c.grade(res.text); } catch (e) { g = { pass: false, note: 'grader error ' + e.message }; }
    let fixer = null, local = null;
    if (a === 6 && res.text && !res.error) {
      local = { pass: !!g.pass, score: g.score }; res.localText = res.text; fixer = { tries: [], cost: 0, inTok: 0, outTok: 0, sec: 0 };
      for (const model of ['haiku', 'sonnet']) {
        const fx = await claudeFix(c, res, model); fixer.tries.push({ model, ok: fx.ok, error: fx.error }); fixer.cost += fx.cost; fixer.inTok += fx.inTok; fixer.outTok += fx.outTok; fixer.sec += fx.sec; fixer.model = model;
        if (!fx.text) continue;
        res.text = fx.text; fixer.changed = changedFrac(res.localText, fx.text); try { g = await c.grade(fx.text); } catch (e) { g = { pass: false, note: 'grader error ' + e.message }; }
        if (g.pass) break;
      }
      fixer.cost = +fixer.cost.toFixed(5);
    }
    const row = { label: l, id: c.id, job: c.job, rep: r, pass: !!g.pass, note: res.error ? 'ARM FAILED: ' + res.error : g.note, score: g.score, outTok: res.outTok, sec: res.sec, cost: fixer ? fixer.cost : 0, thinkTok: 0, rounds: res.rounds, runs: res.runs, ...(fixer ? { local, fixer } : {}), ...metrics(res) };
    fs.appendFileSync(rowsF(l), JSON.stringify(row) + '\n');
    fs.appendFileSync(ansF(l), JSON.stringify({ id: c.id, job: c.job, rep: r, text: res.text, pass: row.pass, score: g.score, note: g.note || '', outTok: res.outTok, thinkTok: 0, sec: res.sec, ok: !res.error && !!res.text, rounds: res.rounds, runs: res.runs, trace: res.trace }) + '\n');
    gpuSample(l, a, c.id, r, res, lastProbe); if (/fetch failed|ECONNREFUSED/.test(String(res.error || ''))) { process.stderr.write(`ABORT: server not answering (${res.error}) at ${c.id}#${r}
`); process.exit(3); }
    process.stderr.write(`[${++done}/${todo.length}] arm${a} ${row.pass ? 'PASS' : 'fail'} ${c.id}#${r} ${res.sec}s ${res.outTok}tok rounds ${res.rounds} runs ${res.runs} ${g.score !== undefined ? 'score ' + g.score : ''}\n`);
  });
  // minimal card per arm so eval/judge.mjs can attach judged numbers
  for (const a of arms) {
    const l = `${pfx}-arm${a}`, rows = readJ(rowsF(l)), by = {};
    for (const x of rows) (by[x.job] ||= []).push(x);
    const jobs = {}; for (const [j, rs] of Object.entries(by)) jobs[j] = { n: rs.length, pass: rs.filter(x => x.pass).length, rate: +(rs.filter(x => x.pass).length / rs.length).toFixed(3), meanScore: +(rs.reduce((s, x) => s + (x.score ?? (x.pass ? 1 : 0)), 0) / rs.length).toFixed(2), meanOutTok: Math.round(rs.reduce((s, x) => s + x.outTok, 0) / rs.length), medSec: +(rs.reduce((s, x) => s + x.sec, 0) / rs.length).toFixed(1), cost: 0, cases: {}, perf: perfOf(rs) };
    fs.mkdirSync(path.join(HOME, 'eval', 'cards'), { recursive: true });
    fs.writeFileSync(path.join(HOME, 'eval', 'cards', l + '.json'), JSON.stringify({ label: l, at: new Date().toISOString(), jobs, total: { n: rows.length, pass: rows.filter(x => x.pass).length }, config: { harness: true, arm: a, think: 'off', maxRuns }, wallSec: Math.round((Date.now() - t0) / 1000), reps }, null, 1));
  }
  if (vmx) { const s = vmx.stats; console.log(`VM timings: exec ${s.execN} calls avg ${(s.execMs / Math.max(1, s.execN) / 1000).toFixed(1)}s (total ${Math.round(s.execMs / 1000)}s), reset ${s.resetN} calls avg ${(s.resetMs / Math.max(1, s.resetN) / 1000).toFixed(1)}s (total ${Math.round(s.resetMs / 1000)}s)`); }
  console.log('done in ' + Math.round((Date.now() - t0) / 1000) + 's'); process.exit(0);
}

// GPU temperature and power once per finished case (side file) so a crash can be correlated; -> state/eval/<label>-gpu.log
function gpuSample(label, arm, id, rep, res, probe) { try { const o = spawnSync('nvidia-smi', ['--query-gpu=temperature.gpu,power.draw,memory.used', '--format=csv,noheader'], { encoding: 'utf8', timeout: 5000 }); fs.appendFileSync(path.join(HOME, 'state', 'eval', label + '-gpu.log'), `${new Date().toISOString()} arm${arm} ${id}#${rep} ${res.sec}s gpu ${String(o.stdout || "").trim()} dec ${res.meter ? metrics(res).decTps : ""}tok/s probe ${probe ? 'busy ' + probe.busy + ' total ' + probe.tps + 'tok/s' : '-'}
`); } catch {} }

// Concurrent decode probe: sample /slots twice and sum n_decoded deltas over the busy slots -> { busy, tps, vram }. A collapse
// (spill: 3 busy slots decoding at a few tok/s each) shows here long before a case finishes; 'run' aborts on it (exit 4).
export async function decodeProbe(ms = 4000) {
  const base = cfg().base.replace(/[/]v1[/]?$/, ''), h = { Authorization: 'Bearer ' + (cfg().key || '') };
  const get = async () => { const j = await (await fetch(base + '/slots', { headers: h })).json(); return j.map(s => ({ busy: !!(s.is_processing), n: s.next_token?.[0]?.n_decoded ?? 0 })); };
  const a = await get(); await new Promise(res => setTimeout(res, ms)); const b = await get();
  let d = 0, busy = 0; b.forEach((s, i) => { if (s.busy && a[i]?.busy) { busy++; d += Math.max(0, s.n - a[i].n); } });
  const o = spawnSync('nvidia-smi', ['--query-gpu=memory.used,power.draw', '--format=csv,noheader'], { encoding: 'utf8', timeout: 5000 });
  return { busy, tps: +(d / (ms / 1000)).toFixed(1), gpu: String(o.stdout || '').trim() };
}
if (cmd === 'probe') { // node eval/harness.mjs probe [--n 3] [--ptoks 4000] [--out 600]: n concurrent generations with distinct long prompts; total decode tok/s, prompt tok/s, VRAM
  const n = +arg('n', 3), ptoks = +arg('ptoks', 4000), outN = +arg('out', 600);
  const filler = i => Array.from({ length: Math.ceil(ptoks / 12) }, (_, k) => 'function helper' + i + '_' + k + '(a, b) { return (a * ' + (k + i + 3) + ' + b) % ' + (97 + i) + '; }').join(' ');
  const body = i => ({ messages: [{ role: 'user', content: 'Variant ' + i + '. Context follows, then write a long, detailed JavaScript module (about 500 lines) with an event scheduler and tests. ' + filler(i) }], max_tokens: outN, chat_template_kwargs: { enable_thinking: false } });
  const t0 = Date.now(); const reqs = Array.from({ length: n }, (_, i) => fetch(cfg().base + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (cfg().key || '') }, body: JSON.stringify(body(i)) }).then(x => x.json()));
  const samples = []; let live = true; const sampler = (async () => { while (live) { try { samples.push(await decodeProbe(3000)); } catch {} } })();
  const out = await Promise.all(reqs); live = false; await sampler; const wall = (Date.now() - t0) / 1000;
  const tm = out.map(o => o.timings || {}); const gen = tm.reduce((s, x) => s + (x.predicted_n || 0), 0);
  console.log(JSON.stringify({ n, promptTok: tm.map(x => (x.prompt_n || 0) + (x.cache_n || 0)), promptTps: tm.map(x => +(x.prompt_per_second || 0).toFixed(0)), decodeTps: tm.map(x => +(x.predicted_per_second || 0).toFixed(1)), totalDecodeTps: +tm.reduce((s, x) => s + (x.predicted_per_second || 0), 0).toFixed(1), genTok: gen, wallSec: +wall.toFixed(1), busySamples: samples.map(s => s.busy + 'x' + s.tps + 'tok/s ' + s.gpu) }));
  process.exit(0);
}

if (cmd === 'report') {
  const pfx = argv[0] || 'h'; const mean = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const per = {}; // arm -> rows
  for (const f of fs.readdirSync(path.join(HOME, 'state', 'eval'))) { const m = new RegExp('^' + pfx + '-arm(\\d)\\.jsonl$').exec(f); if (m) per[m[1]] = readJ(path.join(HOME, 'state', 'eval', f)); }
  const jud = a => readJ(path.join(HOME, 'state', 'eval', `${pfx}-arm${a}.judged.jsonl`));
  console.log('arm  n  pass  exec  judged blend  outTok/case  sec/case  rounds  runs');
  for (const a of Object.keys(per).sort()) {
    const rs = per[a], j = jud(a);
    const ex = mean(rs.map(x => x.score ?? (x.pass ? 1 : 0)));
    console.log(`${a}    ${String(rs.length).padStart(2)}  ${String(rs.filter(x => x.pass).length).padStart(2)}/${rs.length}  ${(ex * 100).toFixed(0).padStart(3)}%  ${j.length ? (mean(j.map(x => x.quality)) * 100).toFixed(0).padStart(3) + '%' : '  - '}   ${j.length ? (mean(j.map(x => x.blend)) * 100).toFixed(0).padStart(3) + '%' : '  - '}   ${String(Math.round(mean(rs.map(x => x.outTok)))).padStart(8)}     ${mean(rs.map(x => x.sec)).toFixed(0).padStart(6)}   ${mean(rs.map(x => x.rounds || 0)).toFixed(1)}    ${mean(rs.map(x => x.runs || 0)).toFixed(1)}`);
  }
  const ids = [...new Set(Object.values(per).flat().map(x => x.id))];
  console.log('\nexec score per case (mean over reps), by arm');
  console.log('case'.padEnd(18) + Object.keys(per).sort().map(a => ('arm' + a).padStart(7)).join(''));
  for (const id of ids) console.log(id.padEnd(18) + Object.keys(per).sort().map(a => { const r = per[a].filter(x => x.id === id); return (r.length ? (mean(r.map(x => x.score ?? (x.pass ? 1 : 0))) * 100).toFixed(0) + '%' : '-').padStart(7); }).join(''));
  process.exit(0);
}
if (!cmd) console.log('usage: node eval/harness.mjs run|report|selftest  (see the header of this file)');
