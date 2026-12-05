// Context broker prototype: `lc brief "<what I need>"` (CONTEXT-BROKER.md section 3, D105-D111). OFF by default (broker.enabled=false).
// 1) deterministic candidates (git grep + symbol/heading units, no model)  2) local selector (one short JSON call, think off)
// 3) packager (verbatim excerpts copied from disk, summaries only for navigation, every path:line validated).
// Failure never blocks: on timeout / server down / bad selector JSON the deterministic ranking is returned with a note.
// The model call goes straight to the local server (interactive lane: not counted in maxActiveTasks; see report 302).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { symbolsOf, tokenize } from './explore2.mjs';

const est = s => Math.ceil(String(s).length / 4);
const STOPW = new Set('the and for with that this from into what where which when how does should would about need find look show file files code function used uses using make have has not are was will can all any use via per its it is of to in on at as by or an be a'.split(' '));
const BIN = /\.(png|jpe?g|gif|webp|ico|mp3|ogg|wav|woff2?|ttf|gguf|zip|lock|map|svg|pdf|bin)$/i;
const git = (root, args, max = 1 << 26) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: max }).stdout || '';
const SKIP_DIRS = /^(node_modules|\.git|\.lc|\.lcmem|state|logs|models|archive|chats|runtime|secrets|dist|build|backup[^/]*|bench[^/]*|library|vm)\//;
const isGit = root => spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8' }).stdout.trim() === 'true';
function listFiles(root, gitMode) {
  if (gitMode) return git(root, ['ls-files']).split('\n').filter(f => f && !BIN.test(f));
  const out = [];
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel + e.name + (e.isDirectory() ? '/' : ''); if (SKIP_DIRS.test(r) || BIN.test(r)) continue; if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r); } };
  walk(root, ''); return out;
}
const readLines =(root, rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8').split('\n'); } catch { return null; } };

// ---------- step 1: deterministic candidates ----------
export function searchTerms(request) {
  const ids = new Set(), words = new Set();
  for (const m of String(request).matchAll(/[A-Za-z_$][\w$]{4,}/g)) {
    const t = m[0];
    if (/[a-z][A-Z]/.test(t) || t.includes('_') || /\d/.test(t)) ids.add(t);
    else if (!STOPW.has(t.toLowerCase())) words.add(t.toLowerCase());
  }
  const paths = [...String(request).matchAll(/[\w./-]+\.(?:tsx?|mjs|md|json|js|css)\b/g)].map(m => m[0].replace(/^\.\//, ''));
  return { ids: [...ids].slice(0, 8), words: [...words].filter(w => w.length >= 5).slice(0, 6), paths };
}

export function candidates(root, request, { docs = false, maxFiles = 6, maxCands = 14 } = {}) {
  const { ids, words, paths } = searchTerms(request);
  const gitMode = isGit(root), tracked = listFiles(root, gitMode);
  const trackedSet = new Set(tracked);
  const hits = new Map(); // term -> Map(file -> [lines])
  const notFound = [];
  const run = (term, ic) => {
    const out = git(root, ['grep', ...(gitMode ? [] : ['--no-index']), '-n', '-I', '-F', ...(ic ? ['-i'] : ['-w']), '-e', term, '--', ...(gitMode ? [] : ['.', ...['node_modules', '.git', '.lc', '.lcmem', 'state', 'logs', 'models', 'archive', 'chats', 'runtime', 'secrets', 'library', 'vm'].map(x => ':(exclude)' + x)]), ':(exclude)*.before-*', ':(exclude)*.bak*', ':(exclude)*.orig', ':(exclude)*package-lock.json']);
    const m = new Map();
    for (const l of out.split('\n')) { const x = /^([^:]+):(\d+):/.exec(l); if (x) { if (!m.has(x[1])) m.set(x[1], []); m.get(x[1]).push(+x[2]); } }
    if (m.size) hits.set(term, m); else notFound.push(term);
  };
  for (const t of ids) run(t, false);
  for (const t of words) run(t, true);
  const N = tracked.length || 1, score = new Map(), termsOf = new Map();
  for (const [term, m] of hits) {
    if (m.size > 80) continue; // too common to discriminate
    const idf = Math.log(1 + N / m.size) * (ids.includes(term) ? 1.5 : 1);
    for (const [f, lines] of m) {
      if (!docs && /\.md$/.test(f)) continue;
      score.set(f, (score.get(f) || 0) + idf * (1 + Math.log(lines.length)));
      if (!termsOf.has(f)) termsOf.set(f, new Set()); termsOf.get(f).add(term);
    }
  }
  for (const f of tracked) { // file-name matches
    const lf = f.toLowerCase();
    if (!docs && /\.md$/.test(f)) continue;
    for (const t of [...ids, ...words]) if (lf.includes(t.toLowerCase())) { score.set(f, (score.get(f) || 0) + 6); if (!termsOf.has(f)) termsOf.set(f, new Set()); termsOf.get(f).add(t); }
  }
  for (const p of paths) { const hit = trackedSet.has(p) ? p : tracked.find(f => f.endsWith('/' + p)); if (hit) score.set(hit, (score.get(hit) || 0) + 40); }
  const files = [...score].sort((a, b) => b[1] - a[1]).slice(0, maxFiles);
  const cands = [];
  for (const [f, fs0] of files) {
    const lines = readLines(root, f); if (!lines) continue;
    const text = lines.join('\n'), isMd = /\.md$/.test(f);
    let units;
    if (isMd) {
      units = []; lines.forEach((l, i) => { const h = /^(#{1,4})\s+(.*)/.exec(l); if (h) units.push({ line: i + 1, end: lines.length, sig: h[2].slice(0, 100), kind: 'section', depth: h[1].length }); });
      units.forEach((u, i) => { u.end = (units.slice(i + 1).find(v => v.depth <= u.depth)?.line ?? lines.length + 1) - 1; });
    } else units = symbolsOf(text, f).filter(s => s.kind !== 'section');
    const fileHits = []; for (const [term, m] of hits) for (const ln of m.get(f) || []) fileHits.push({ term, ln });
    const per = new Map();
    for (const h of fileHits) {
      const u = units.filter(s => s.line <= h.ln && h.ln <= s.end).sort((a, b) => (a.end - a.line) - (b.end - b.line))[0];
      const key = u ? u.line : 0; if (!per.has(key)) per.set(key, { u, terms: new Set(), lines: [] });
      per.get(key).terms.add(h.term); per.get(key).lines.push(h.ln);
    }
    for (const [, p] of per) {
      const u = p.u, start = u ? u.line : Math.max(1, Math.min(...p.lines) - 3), end = u ? u.end : Math.min(lines.length, Math.max(...p.lines) + 3);
      const sc = fs0 * 0.2 + [...p.terms].reduce((a, t) => a + Math.log(1 + N / (hits.get(t)?.size || 1)), 0);
      cands.push({ file: f, start, end, sig: u ? u.sig : lines[start - 1].trim().slice(0, 100), kind: u?.kind || 'lines', terms: [...p.terms], hitLines: p.lines.slice(0, 12), score: sc, size: end - start + 1 });
    }
  }
  cands.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.start - b.start);
  const top = cands.slice(0, maxCands).map((c, i) => ({ id: i + 1, ...c }));
  return { cands: top, files: files.map(x => x[0]), notFound };
}

// ---------- step 2: selector (local, JSON) ----------
async function localChat(cfg, messages, o) {
  try { return await localChat1(cfg, messages, o); } catch (e) { // one retry for a transient connection error (server recycle, socket reset)
    if (/fetch failed|ECONN|socket/i.test(String(e.message) + String(e.cause?.code))) { await new Promise(r => setTimeout(r, 1500)); return localChat1(cfg, messages, o); }
    throw e;
  }
}
async function localChat1(cfg, messages, { timeoutMs, maxTokens = 400 }) {
  const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(cfg.baseUrl + '/v1/chat/completions', {
      method: 'POST', signal: ac.signal,
      headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: 'Bearer ' + (cfg.apiKey.token ?? cfg.apiKey) } : {}) },
      body: JSON.stringify({ model: 'local', messages, temperature: 0.2, top_p: 0.9, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false } }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return { text: String(j.choices?.[0]?.message?.content || ''), tokens: j.usage?.total_tokens || 0 };
  } finally { clearTimeout(tm); }
}

export async function select(cfg, request, cands, edit, timeoutMs) {
  const list = cands.map(c => `${c.id}. ${c.file}:${c.start}-${c.end} (${c.size} lines) ${c.sig} [terms: ${c.terms.join(',')}]`).join('\n');
  const sys = 'You pick context for a coding agent. Given the request and candidate code/doc units, choose the units the agent needs (at most 8, best first) and a mode for each: "verbatim" (agent needs exact lines: numbers, strings, signatures, short units up to ~60 lines), "summary" (a large unit the agent only needs to navigate), "pointer" (a file the agent will edit; only a location). Reply with ONLY JSON: [{"id":1,"mode":"verbatim"}].';
  const user = `Request: ${request}\n${edit.length ? 'Agent will edit: ' + edit.join(', ') + '\n' : ''}Candidates:\n${list}`;
  const r = await localChat(cfg, [{ role: 'system', content: sys }, { role: 'user', content: user }], { timeoutMs, maxTokens: 300 });
  const m = /\[[\s\S]*\]/.exec(r.text); if (!m) throw new Error('selector gave no JSON');
  const arr = JSON.parse(m[0]);
  const seen = new Set(), out = [];
  for (const x of arr) { const c = cands.find(c => c.id === +x.id); if (c && !seen.has(c.id) && /^(verbatim|summary|pointer)$/.test(x.mode)) { seen.add(c.id); out.push({ c, mode: x.mode }); } }
  if (!out.length) throw new Error('selector chose nothing valid');
  return { picks: out.slice(0, 8), tokens: r.tokens };
}
const fallbackPicks = cands => cands.slice(0, 6).map(c => ({ c, mode: c.size > 90 ? 'summary' : 'verbatim' }));

// ---------- step 3: packager ----------
const inEdit = (c, edit) => edit.some(e => { const [p, reg] = e.split('#'); return c.file === p || c.file.startsWith(p.endsWith('/') ? p : p + '/'); });
function validAnchor(root, file, ln, c) { const L = readLines(root, file); return !!L && ln >= c.start && ln <= Math.min(c.end, L.length); }

async function summarize(cfg, root, c, timeoutMs, stats) {
  const L = readLines(root, c.file); if (!L) return null;
  const body = L.slice(c.start - 1, c.end).join('\n');
  const key = crypto.createHash('sha1').update(c.file + ':' + c.start + '-' + c.end + ':' + body).digest('hex').slice(0, 16);
  const cdir = path.join(root, '.lc', 'brief-cache'); const cf = path.join(cdir, key + '.json');
  if (fs.existsSync(cf)) { stats.cacheHits++; return JSON.parse(fs.readFileSync(cf, 'utf8')); }
  const syms = /\.md$/.test(c.file) ? [] : symbolsOf(body, c.file).filter(s => s.kind !== 'section');
  const outline = syms.length ? syms.slice(0, 80).map(s => `${s.line + c.start - 1}: ${s.sig}`).join('\n') : L.slice(c.start - 1, Math.min(c.end, c.start + 60)).map((l, i) => `${c.start + i}: ${l.slice(0, 140)}`).join('\n');
  const msg = `Summarize what ${c.file} lines ${c.start}-${c.end} contain, for an agent that only needs to navigate. Write 3-8 bullets. Each bullet must end with (line N) copied from the numbered outline below. Use only names that appear in the outline; no numbers or strings of your own.\n\n${outline}`;
  const r = await localChat(cfg, [{ role: 'user', content: msg }], { timeoutMs, maxTokens: 350 });
  stats.slotSec += 0;
  const bullets = []; let dropped = 0;
  for (const b of r.text.split('\n').map(s => s.trim()).filter(s => /^[-*\d]/.test(s))) {
    const m = /\(?line[s]?\s+(\d+)/i.exec(b) || /:(\d+)\)?\s*$/.exec(b);
    if (!m) { dropped++; continue; }
    if (!validAnchor(root, c.file, +m[1], c)) { dropped++; stats.invalid++; continue; }
    bullets.push(b.replace(/^[-*\d.\s]+/, '- ').replace(/\(line[s]?\s+(\d+)\)/i, `(${c.file}:$1)`));
  }
  stats.anchors += bullets.length + dropped;
  const val = { bullets, dropped };
  fs.mkdirSync(cdir, { recursive: true }); fs.writeFileSync(cf, JSON.stringify(val));
  return val;
}

function excerpt(root, c, maxLines) {
  const L = readLines(root, c.file); if (!L) return null;
  let s = c.start, e = Math.min(c.end, L.length);
  if (e - s + 1 > maxLines) { // windows (+-2 lines) around every hit line, merged, then cut at maxLines; "..." marks gaps
    const keep = new Set([c.start]);
    for (const h of (c.hitLines.length ? c.hitLines : [c.start])) for (let k = h - 2; k <= h + 2; k++) if (k >= c.start && k <= e) keep.add(k);
    const ks = [...keep].sort((a, b) => a - b).slice(0, maxLines), rows = []; let prev = 0;
    for (const k of ks) { if (prev && k > prev + 1) rows.push('   ...'); rows.push(`${k}| ${L[k - 1].length > 220 ? L[k - 1].slice(0, 220) + '...' : L[k - 1]}`); prev = k; }
    return { s: ks[0], e: ks[ks.length - 1], text: rows.join('\n'), partial: true };
  }
  return { s, e, text: L.slice(s - 1, e).map((l, i) => `${s + i}| ${l.length > 220 ? l.slice(0, 220) + '...' : l}`).join('\n'), partial: s !== c.start || e !== Math.min(c.end, L.length) };
}

export async function brief({ root, request, edit = [], budget = 1500, docs = false, timeoutS = 120, cfg, noModel = false }) {
  const t0 = Date.now(), stats = { cacheHits: 0, invalid: 0, anchors: 0, slotSec: 0, modelCalls: 0, note: '' };
  const cand = candidates(root, request, { docs });
  const deadline = t0 + timeoutS * 1000;
  let picks;
  if (noModel || !cand.cands.length) { picks = fallbackPicks(cand.cands); stats.note = noModel ? 'deterministic only (--no-model)' : ''; }
  else {
    try { stats.modelCalls++; const t1 = Date.now(); const s = await select(cfg, request, cand.cands, edit, Math.max(5000, deadline - Date.now())); stats.slotSec += (Date.now() - t1) / 1000; picks = s.picks; }
    catch (e) { picks = fallbackPicks(cand.cands); stats.note = `selector unavailable (${String(e.message || e).slice(0, 80)}); deterministic candidates returned`; }
  }
  const id = 'b' + crypto.createHash('sha1').update(request + Date.now()).digest('hex').slice(0, 6);
  const items = []; let used = 60;
  for (const { c, mode: m0 } of picks) {
    const mode = inEdit(c, edit) ? 'pointer' : m0;
    let text = '', conf = 'high';
    if (mode === 'pointer') text = `${c.file}:${c.start}-${c.end}  ${c.sig}   (edit target: Read it yourself)`;
    else if (mode === 'summary' && !noModel && Date.now() < deadline) {
      try { stats.modelCalls++; const t1 = Date.now(); const s = await summarize(cfg, root, c, Math.max(5000, deadline - Date.now()), stats); stats.slotSec += (Date.now() - t1) / 1000;
        text = s && s.bullets.length ? `${c.file}:${c.start}-${c.end} [summary, navigation only]\n${s.bullets.join('\n')}` : ''; conf = 'medium'; } catch { text = ''; }
    }
    if (!text) { // verbatim (also fallback for summaries that failed)
      const room = Math.max(8, Math.floor((budget - used) * 4 / 60)); // lines that still fit
      const x = excerpt(root, c, Math.min(60, room));
      if (!x) continue;
      text = `${c.file}:${x.s}-${x.e}${x.partial ? ` (of ${c.start}-${c.end})` : ''} ${c.sig}\n${x.text}`;
      if (x.partial) conf = 'medium';
    }
    const cost = est(text);
    if (used + cost > budget && items.length) { items.push({ skipped: true, c }); continue; }
    used += cost; items.push({ c, mode: text.includes('[summary') ? 'summary' : mode === 'pointer' ? 'pointer' : 'verbatim', text, conf });
  }
  const shown = items.filter(i => !i.skipped);
  const lines = [`BRIEF ${id} (~${used} of ${budget} tokens, ${Math.round((Date.now() - t0) / 1000)}s)${stats.note ? ' NOTE: ' + stats.note : ''}`];
  shown.forEach((it, i) => lines.push(`--- ${i + 1}. [${it.mode}, confidence ${it.conf}] ${it.text}`));
  const left = items.filter(i => i.skipped);
  if (left.length) lines.push(`(over budget, not shown: ${left.map(i => `${i.c.file}:${i.c.start}-${i.c.end}`).join(', ')})`);
  if (cand.notFound.length) lines.push(`Not found in repo: ${cand.notFound.join(', ')}`);
  if (!shown.length) lines.push('No candidates: rephrase with exact identifiers, or use `lc where <regex>`.');
  lines.push(`More: lc brief --more ${id} <item number>   (exact lines of that item)`);
  const out = lines.join('\n');
  try {
    const dir = path.join(root, '.lc', 'brief', id); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify({ request, edit, items: shown.map(i => ({ file: i.c.file, start: i.c.start, end: i.c.end, mode: i.mode })) }));
    fs.appendFileSync(path.join(root, '.lc', 'brief', 'index.jsonl'), JSON.stringify({ id, ts: new Date().toISOString(), files: shown.map(i => ({ f: i.c.file, mode: i.mode })) }) + '\n');
  } catch {}
  return { text: out, id, shown, cands: cand.cands, stats: { ...stats, tokens: used, seconds: (Date.now() - t0) / 1000 } };
}

export function more(root, id, n) {
  const f = path.join(root, '.lc', 'brief', id, 'items.json');
  if (!fs.existsSync(f)) return `lc brief --more: no brief '${id}'. Run lc brief "<what you need>" first.`;
  const j = JSON.parse(fs.readFileSync(f, 'utf8')), it = j.items[(+n || 0) - 1];
  if (!it) return `lc brief --more ${id}: item ${n} does not exist (1-${j.items.length}).`;
  const L = readLines(root, it.file); if (!L) return `${it.file} is gone.`;
  const s = Math.max(1, it.start - 5), e = Math.min(L.length, it.end + 5);
  return `${it.file}:${s}-${e} (exact lines)\n` + L.slice(s - 1, Math.min(e, s + 200)).map((l, i) => `${s + i}| ${l}`).join('\n');
}

// `lc brief` dispatch. ctx: { cfg, root, flag, args }.
export async function main(ctx) {
  const { cfg, root, flag, args } = ctx;
  if (!cfg.broker?.enabled) {
    console.log('lc brief is off (broker.enabled=false; prototype, see dev-notes/reports/302-context-broker-bench.md). The owner can turn it on with: lc config set broker.enabled true');
    return 1;
  }
  if (flag('more')) { console.log(more(root, String(flag('more')), args[0])); return 0; }
  const request = args.join(' ').trim();
  if (!request) { console.log('usage: lc brief "<what I need>" [--edit <path[#region]>,...] [--budget 1500] [--docs] [--no-model] | lc brief --more <id> <item>'); return 2; }
  const edit = typeof flag('edit') === 'string' ? String(flag('edit')).split(',').filter(Boolean) : [];
  const r = await brief({ root, request, edit, budget: +(flag('budget') || cfg.broker.budget || 1500), docs: !!flag('docs'), timeoutS: +(cfg.broker.timeoutS || 120), cfg, noModel: !!flag('no-model') });
  console.log(r.text);
  return 0;
}
