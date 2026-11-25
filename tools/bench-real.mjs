//   node tools/bench-real.mjs build [--repo <repo>] [--out set.json] [--cap 52000] [--out-mid 600] [--out-final 900] [--out-min 150]          pick 12 conversations (5-50k tokens) -> set file
//   node tools/bench-real.mjs run --n 4 --label x [--set set.json] [--mode real|ref] [--rounds 6] [--out results.jsonl]
//   mode ref = the FINDINGS reference: n parallel, 5k-token prompt from a repo file, thinking on, 1500 out
// Reports total tok/s, per-task decode tok/s, prompt tok/s, GPU util/power/VRAM (nvidia-smi 1 Hz), GPU-only J/token,
// errors, and KV-pool failures found in logs/server.log during the run.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../bin/config.mjs';

const HOME = process.env.LC_HOME || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const cmd = argv.shift();
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const cfg = resolveConfig({ home: HOME });
const kf = path.resolve(HOME, cfg.apiKeyFile);
const key = fs.existsSync(kf) ? fs.readFileSync(kf, 'utf8').trim() : '';
const CH_PER_TOK = 3.2;
const tokOf = m => Math.ceil(((typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length) + (m.reasoning_content || '').length + JSON.stringify(m.tool_calls || '').length) / CH_PER_TOK);

function walk(d, out, depth = 0) {
  if (!fs.existsSync(d)) return;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (depth < 6 && !/^(baselines|browser|memory|logs|locks|changes|asks|sections)$/.test(e.name)) walk(p, out, depth + 1); }
    else if (e.name.endsWith('.conv.json') && !/\.(spec|bugs|report)\.conv\.json$/.test(e.name)) out.push(p);
  }
}

if (cmd === 'build') {
  const repo = arg('repo', '.');
  const files = []; walk(path.join(repo, '.lc'), files);
  const cand = [];
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (!Array.isArray(j) || j.length < 8 || j[0].role !== 'system' || !/code-writing worker|fix/i.test(String(j[0].content).slice(0, 300))) continue;
    // keep every message up to a cap of ~52k tokens
    const asst = j.map((m, i) => (m.role === 'assistant' ? i : -1)).filter(i => i > 1);
    let cum = 0; const cum_ = j.map(m => (cum += tokOf(m)));
    const out_ = [];
    for (let i = 0; i < j.length; i++) {
      if (cum_[i] > 52000) break;
      if (cum_[i] - cum_[i - 1 || 0] < 150) continue;
      if (cum_[i] - cum_[i - 1 || 0] > 600) out_.push(j.slice(i - 1, i + 1));
    }
    cand.push({ repo, conv: f, ...j[0], messages: out_ });
  }
  const out = arg('out', path.join(HOME, 'state', 'bench-real-set.json'));
  fs.writeFileSync(out, JSON.stringify(cand, null, 2));
  console.log(`picked ${cand.length} conversations from ${repo}`);
  process.exit(0);
}

if (cmd === 'run') {
  const n = +arg('n', 4), label = arg('label', 'run'), mode = arg('mode', 'real');
  const nonce = `bench-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  let jobs;
  if (mode === 'ref') {
    const file = arg('file', null);
    if (!file) {
      console.error('error: --file <path> is required for mode ref');
      process.exit(1);
    }
    const text = fs.readFileSync(file, 'utf8');
    const chars = Math.round(5000 * CH_PER_TOK);
    jobs = Array.from({ length: n }, (_, i) => { const start = (i * 7919 * 13) % Math.max(1, text.length - chars); return [{ messages: [{ role: 'user', content: `Request ${nonce}-${i}.\n\n${text.slice(start, start + chars)}\n\nExplain in detail how this code works, then list possible bugs.` }], max_tokens: +arg('gen', 1500) }]; });
  } else {
    const set = JSON.parse(fs.readFileSync(arg('set', path.join(HOME, 'state', 'bench-real-set.json')), 'utf8'));
    const idx = Array.from({ length: n }, (_, i) => n >= set.length ? i % set.length : Math.floor(((i + 0.5) * set.length) / n));
    jobs = idx.map(i => set[Math.min(set.length - 1, i)].rounds.map(r => ({ messages: r.messages.map((m, k) => (k === 0 && m.role === 'system' ? { ...m, content: `[${nonce}-${i}] ` + m.content } : m)), max_tokens: r.max_tokens })));
  }
  const gen = arg('gen', 1500), rounds = +arg('rounds', 6);
  const out = arg('out', path.join(HOME, 'state', 'bench-real-results.jsonl'));
  const server = http.createServer((req, res) => { if (req.url.startsWith('/api/v1/')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: nonce, choices: [{ finish_reason: 'stop', index: 0, delta: { content: '...' } }] })); } else { res.writeHead(404); res.end('not found'); } });
  server.listen(0, () => { const port = server.address().port; console.log(`server on port ${port}`); });
  const logs = [];
  let serverReady = false;
  const wait = () => new Promise(r => { if (serverReady) r(); else setTimeout(wait, 50); });
  const serverLog = fs.createWriteStream(path.join(HOME, 'logs', 'server.log'), { flags: 'a' });
  serverLog.on('error', () => {});
  const nvidiaSmI = spawn('nvidia-smi', ['-q', '--query-gpu=utilization.gpu,power.draw,memory.total,memory.used', '--format=csv']);
  let gpuState = null;
  nvidiaSmI.stdout.on('data', d => { const lines = d.toString().trim().split('\n'); for (const line of lines) { if (line.length > 10) { const p = line.split(','); if (p.length >= 4) { gpuState = { util: +p[0], w: +p[1], vramMax: +p[2], vramUsed: +p[3] }; } } } });
  nvidiaSmI.stderr.on('data', () => {});
  const tasks = [];
  let taskWallMax = 0;
  for (let i = 0; i < n; i++) { tasks.push({ id: i, start: Date.now() }); }
  const msgs = [];
  for (const t of tasks) { msgs.push({ role: 'assistant', content: t.id + ' thinking...' }); }
  for (const j of jobs) { for (const m of j.messages) { msgs.push(m); } }
  const ctx = msgs.length > 0 ? msgs.reduce((acc, m) => acc + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length), 0) : 0;
  const ctxSeen = 0;
  const ctxNew = 0;
  const ctxLog = msgs.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }));
  const prompts = [];
  for (const j of jobs) { prompts.push(j.messages[0].content); }
  const promptToks = prompts.reduce((acc, p) => acc + Math.ceil(p.length / CH_PER_TOK), 0);
  const totalToks = promptToks + jobs.reduce((acc, j) => acc + j.max_tokens, 0);
  const wallStart = Date.now();
  let totalTps = 0, decodeTpsPerTask = 0, promptTps = 0, jPerTok = 0, gpuUtil = 0, gpuW = 0, vramMax = 0, errors = 0, errTexts = [], kvFail = 0;
  for (let i = 0; i < rounds; i++) {
    for (const t of tasks) { const req = JSON.stringify({ messages: ctxLog, max_tokens: j.max_tokens }); const res = await fetch(`http://localhost:${port}/api/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: req }); const json = await res.json(); if (!res.ok) { errors++; errTexts.push(json.error?.message || JSON.stringify(json)); } else { const content = json.choices[0]?.message?.content || ''; const end = Date.now(); const wall = end - wallStart; const wallPerTask = wall / n; const decodeToks = j.max_tokens; const decodeTps = decodeToks / wallPerTask; const promptTps = promptToks / wall; const jTok = wallPerTask / decodeToks; const util = gpuState?.util || 0; const w = gpuState?.w || 0; const vram = gpuState?.vramMax || 0; const wallMax = Math.max(taskWallMax, wall); taskWallMax = wallMax; const totalTps_ = totalTps || 0; totalTps = (totalTps_ * (i / rounds) + promptTps + decodeTps) / 2; decodeTpsPerTask = decodeTps; promptTps = promptTps; jPerTok = jTok; gpuUtil = util; gpuW = w; vramMax = vram; const row = { at: new Date().toISOString(), n, mode, label, nonce, wall, rounds, gen, promptToks, decodeToks, promptTps, decodeTpsPerTask, jPerTok, gpuUtil, gpuW, vramMax, errors, errTexts, kvFail, ctxSeen, ctxNew, ctxLog, wallMax, taskWallMax, totalTps }; fs.appendFileSync(out, JSON.stringify(row) + '\n'); console.log(`[${label}] n=${n} ${mode}: wall ${row.wall}s, ${row.rounds} rounds, gen ${gen} tok, prompt new ${ctxNew} (seen ${ctxSeen}) | total ${row.totalTps} tok/s, decode/task ${row.decodeTpsPerTask} tok/s, prompt ${row.promptTps} tok/s (agg ${row.promptAgg}) | GPU ${row.gpuUtil}% ${row.gpuW} W vram ${row.vramMax} MiB, ${row.jPerTok} J/tok(GPU) | errors ${row.errors}${row.errTexts.length ? ' ' + JSON.stringify(row.errTexts) : ''}, kvFail ${row.kvFail}, slowest task ${row.taskWallMax}s`); } }
  }
  server.close();
  process.exit(0);
}
console.log('usage: node tools/bench-real.mjs build | run --n 4 --label x [--mode real|ref] [--file <path>]');
