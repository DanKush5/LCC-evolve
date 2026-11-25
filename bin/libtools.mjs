// Library v2 tooling: episode importer (from recorded v2/v3 artefacts), migration of the old .lcmem entries, offline retrieval
// measurement with a synthetic library, builder audit and recall replay. Nothing here calls the local model except audit-builder
// (which needs a registered builder runner and is run by the architect, not by tests).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as lib from './library.mjs';

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) : s; };

// ---------- importer ----------
function frontMatter(text) {
  const meta = {};
  let body = String(text || '').replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (m) { for (const l of m[1].split(/\r?\n/)) { const kv = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(l); if (kv) meta[kv[1].toLowerCase()] = kv[2]; } body = body.slice(m[0].length); }
  return { meta, body };
}
export function guessKind(brief, allow, result) {
  const t = `${brief || ''} ${(allow || []).join(' ')}`.toLowerCase();
  if (/\b(test|tests|sim|sims|spec|assert)\b|tools\/sims|\.test\./.test(t) && !/\bpanel|\.tsx\b/.test(t.slice(0, 400))) return 'test';
  if (/\.tsx\b|\bpanel\b|\bui\b|\bcss\b|\bmodal\b|\blayout\b|\bbutton\b/.test(t)) return 'ui';
  if (/\b(refactor|rename|move|extract|restructure)\b/.test(t)) return 'refactor';
  if (/\b(table|catalogue|catalog|data entries|json)\b|\bdata\//.test(t)) return 'data';
  if (/\b(fix|bug|regression|broken|crash)\b/.test(t)) return 'fix';
  if (result && Array.isArray(result.files) && result.files.some(f => f.existed === false) && (result.add || 0) > 120) return 'new-module';
  return 'other';
}
const REVIEW_BODY = /reviewers? (checked|reported)|reported these problems|\[(high|medium)\]/i;
function listWaveDirs(lcDir) {
  const out = [];
  let sessions = [];
  try { sessions = fs.readdirSync(lcDir, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return out; }
  for (const s of sessions) {
    let waves = [];
    try { waves = fs.readdirSync(path.join(lcDir, s.name), { withFileTypes: true }).filter(d => d.isDirectory() && /^w\d+$/i.test(d.name)); } catch { continue; }
    for (const w of waves) { out.push({ session: s.name, wave: w.name, dir: path.join(lcDir, s.name, w.name) }); const sp = path.join(lcDir, s.name, w.name, 'split'); if (fs.existsSync(sp)) out.push({ session: s.name, wave: w.name + '/split', dir: sp }); }
  }
  return out;
}
function readDiff(f) { try { return clip(fs.readFileSync(f, 'utf8'), 2000); } catch { return ''; } }

export function episodeFromTask(root, w, name, ctx = {}) {
  const dir = w.dir;
  const taskFile = path.join(dir, name + '.md'), resFile = path.join(dir, name + '.result.json');
  const result = readJson(resFile, null);
  if (!result) return null;
  const { meta, body } = frontMatter(fs.readFileSync(taskFile, 'utf8'));
  const allow = (meta.allow ? meta.allow.split(',').map(s => s.trim()).filter(Boolean) : result.allow) || [];
  const retryDir = path.join(dir, 'retry');
  const retries = fs.existsSync(retryDir) ? fs.readdirSync(retryDir).filter(f => f.startsWith(name + '.') && f.endsWith('.md') && !/\.(out|bugs|spec)\.md$/.test(f)) : [];
  const v = result.verify || null;
  const exchanges = [];
  const findings = [];
  for (const [lens, c] of Object.entries(result.checks || {})) for (const f of c.findings || []) if (/^\[(high|medium)\]/i.test(f)) findings.push(`(${lens}) ${f}`);
  const status = result.status === 'OK' && !(v && v.pass === false) ? 'PASS' : 'ESCALATE';
  const after = r => (r ? `retry ${r.status}${r.checks ? '; ' + Object.entries(r.checks).map(([k, x]) => `${k} ${x.verdict || x}`).join(', ') : ''}` : status === 'PASS' ? 'accepted' : 'not accepted');
  let reviewRetry = false;
  for (const rf of retries.sort()) {
    const rb = frontMatter(fs.readFileSync(path.join(retryDir, rf), 'utf8')).body.trim();
    const rr = readJson(path.join(retryDir, rf.replace(/\.md$/, '.result.json')), null);
    const isReview = REVIEW_BODY.test(rb);
    if (isReview) reviewRetry = true;
    exchanges.push({ cand: 1, round: exchanges.length + 1, source: isReview ? 'review' : 'engineer', flagged: clip(rb, 600), fixDiff: readDiff(path.join(retryDir, rf.replace(/\.md$/, '.diff'))), before: findings.length ? `${findings.length} high/medium review findings` : 'review/engineer feedback', after: after(rr) });
  }
  if (!reviewRetry) for (const f of findings.slice(0, 4)) exchanges.push({ cand: 1, round: exchanges.length + 1, source: 'review', flagged: clip(f, 600), fixDiff: '', before: 'review finding', after: after(null) });
  if (v && Array.isArray(v.log)) {
    const baseFail = new Set(v.log.filter(l => l.kind === 'baseline' && l.exit !== 0).map(l => l.command));
    const tails = new Map((v.results || []).filter(r => !r.preexisting).map(r => [r.command, r.tail]));
    const seen = new Set();
    for (const l of v.log) if (l.kind === 'check' && l.exit !== 0 && !baseFail.has(l.command) && !seen.has(l.command + l.version)) { seen.add(l.command + l.version); exchanges.push({ cand: 1, round: exchanges.length + 1, source: 'check', flagged: clip(`${l.command} failed (exit ${l.exit})${tails.get(l.command) ? ': ' + String(tails.get(l.command)).slice(-300) : ''}`, 600), fixDiff: '', before: 'checks fail', after: v.pass ? 'checks pass' : 'checks fail' }); }
  }
  for (const t of Array.isArray(result.triage) ? result.triage : []) exchanges.push({ cand: 1, round: exchanges.length + 1, source: 'haiku', flagged: clip(`triage ${t.action}: ${t.reason}`, 600), fixDiff: '', before: 'worker output failing', after: clip(t.outcome || '', 200) });
  if (result.claudePatch && Object.keys(result.claudePatch).length) exchanges.push({ cand: 1, round: exchanges.length + 1, source: 'haiku', flagged: clip('the engineer had to patch lines by hand: ' + Object.entries(result.claudePatch).map(([f, n]) => `${f} (${n})`).join(', '), 600), fixDiff: '', before: 'worker change insufficient', after: 'patched' });
  const retrieved = (result.memUsed || []).map(id => ctx.legacy?.get(id)).filter(Boolean);
  const loopRow = ctx.loopLog?.get(name);
  let mtime = Date.now(); try { mtime = fs.statSync(resFile).mtimeMs; } catch {}
  return {
    v: 1, task: name, session: w.session, wave: w.wave, repo: root, t: new Date(mtime).toISOString(), brief: clip(body.trim(), 3000), allow, role: meta.role || result.role || 'coder',
    kind: meta.kind || guessKind(body, allow, result), retrieved: [...new Set(retrieved)], cited: [],
    candidates: [{ n: 1, checks: v ? (v.pass ? 'pass' : 'fail') : 'blind', findings: findings.length, rounds: v?.rounds || 1, picked: true }],
    exchanges, judge: null, haiku: { called: !!(loopRow || result.triage?.length || result.claudePatch), verdict: loopRow?.verdict || null, notes: '', rules: [] },
    outcome: status, finalDiffStat: { add: result.add || 0, del: result.del || 0, files: Array.isArray(result.files) ? result.files.length : 0 }, harm: [], source: 'import',
  };
}

export function importEpisodes(root, opts = {}) {
  const home = opts.home;
  const lcDir = path.join(root, '.lc');
  const legacy = new Map();
  try { for (const r of lib.loadLib(root, home).rules) if (r.legacy?.id && r.shelf === 'repo') legacy.set(r.legacy.id, r.id); } catch {}
  const loopRows = new Map();
  const logFile = opts.loopLog || path.join(home || path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..'), 'state', 'loopv3-log.jsonl');
  try {
    const rows = new Map();
    for (const l of fs.readFileSync(logFile, 'utf8').split(/\r?\n/)) { if (!l.trim()) continue; try { const r = JSON.parse(l); if (!/replay-v3/.test(r.root || '') && path.resolve(r.root || '') !== path.resolve(root)) continue; (rows.get(r.task) || rows.set(r.task, []).get(r.task)).push(r); } catch {} }
    for (const [t, rs] of rows) if (rs.length === 1) loopRows.set(t, rs[0]);
  } catch {}
  const outDir = lib.episodesDir(root);
  fs.mkdirSync(outDir, { recursive: true });
  const sum = { episodes: 0, withExchanges: 0, exchanges: 0, bySource: {}, sessions: new Set(), skipped: 0, files: [] };
  for (const w of listWaveDirs(lcDir)) {
    if (opts.waveDir && path.resolve(w.dir) !== path.resolve(opts.waveDir)) continue;
    let names = [];
    try { names = fs.readdirSync(w.dir).filter(f => f.endsWith('.md') && !/\.(out|bugs|spec|r\d+)\.md$/.test(f) && !/\.(bugs|spec)\.md$/.test(f)).map(f => f.slice(0, -3)); } catch { continue; }
    for (const name of names) {
      if (!fs.existsSync(path.join(w.dir, name + '.result.json'))) { sum.skipped++; continue; }
      let ep; try { ep = episodeFromTask(root, w, name, { legacy, loopLog: loopRows }); } catch { ep = null; }
      if (!ep) { sum.skipped++; continue; }
      const f = path.join(outDir, `${w.session}__${w.wave.replace(/[\\/]/g, '-')}__${name}.json`);
      fs.writeFileSync(f, JSON.stringify(ep, null, 1));
      sum.episodes++; sum.sessions.add(w.session); sum.files.push(f);
      if (ep.exchanges.length) sum.withExchanges++;
      sum.exchanges += ep.exchanges.length;
      for (const e of ep.exchanges) sum.bySource[e.source] = (sum.bySource[e.source] || 0) + 1;
    }
  }
  sum.sessions = [...sum.sessions];
  return sum;
}
export function loadEpisodes(root) {
  const d = lib.episodesDir(root);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => ({ file: path.join(d, f), ep: readJson(path.join(d, f), null) })).filter(x => x.ep && x.ep.v === 1);
}

// ---------- migration of the old .lcmem entries (memory.mjs format) ----------
const LINE_RE = /^- \[(m-[0-9a-f]{6})\] (.*?)\s*<!-- h:(\d+) x:(\d+) u:(\d+)(?: src:([^ ]*))? -->\s*$/;
function trackedFiles(root) {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true });
  return !r.error && r.status === 0 ? r.stdout.split('\0').filter(Boolean) : [];
}
function resolveFlat(flat, files) {
  const want = flat.replace(/\.md$/, '').split('__').join('/').toLowerCase();
  const exact = files.find(f => f.toLowerCase() === want);
  if (exact) return exact;
  const pre = files.filter(f => f.toLowerCase().startsWith(want + '.') || f.toLowerCase().replace(/\.[a-z0-9]+$/, '') === want);
  return pre.length === 1 ? pre[0] : want;
}
export function migrateMemory(root, opts = {}) {
  const base = path.join(root, '.lcmem');
  const files = trackedFiles(root);
  const res = { migrated: 0, skipped: 0, entries: 0 };
  const entries = [];
  for (const kind of ['playbook', 'files', 'recipes']) {
    const d = path.join(base, kind);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      if (!f.endsWith('.md')) continue;
      for (const l of fs.readFileSync(path.join(d, f), 'utf8').split(/\r?\n/)) { const m = LINE_RE.exec(l); if (m) entries.push({ kind, file: f, id: m[1], text: m[2], h: +m[3], x: +m[4], u: +m[5] }); }
    }
  }
  res.entries = entries.length;
  lib.withLib(root, opts.home, L => {
    const have = new Set(L.rules.filter(r => r.legacy?.id).map(r => r.legacy.id));
    for (const e of entries) {
      if (have.has(e.id)) { res.skipped++; continue; }
      const topic = e.file.replace(/\.md$/, '');
      let when, scope = { langs: [], frameworks: [], kinds: [], areas: [] };
      if (e.kind === 'files') { const p = resolveFlat(e.file, files); when = `When editing ${p}`; scope.areas = [p]; } else if (e.kind === 'recipes') when = `When doing this recurring job: ${topic.replace(/[-_]+/g, ' ')}`;
      else { when = `When working on ${topic.replace(/[-_]+/g, ' ')} in this repo`; if (topic === 'testing') scope.kinds = ['test']; else if (topic === 'ui') scope.kinds = ['ui']; }
      const r = lib.newRule({ shelf: 'repo', when, rule: e.text, scope, support: 1, origin: 'migrated', legacy: { id: e.id, file: `${e.kind}/${e.file}`, h: e.h, x: e.x, u: e.u }, sources: [{ repo: root, task: 'legacy-memory', episode: e.id }] }, L.ids());
      r.log = [{ t: new Date().toISOString(), text: `migrated from .lcmem ${e.kind}/${e.file}` }];
      L.rules.push(r); res.migrated++;
    }
  });
  return res;
}

// ---------- synthetic library for scale tests ----------
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const SYL = ['ka', 'lo', 'mi', 'ra', 'ten', 'vo', 'su', 'dan', 'fel', 'gor', 'hin', 'jus', 'nar', 'pel', 'qui', 'zor'];
export function synthLibrary(n, seed = 7) {
  const R = rng(seed), pick = a => a[Math.floor(R() * a.length)];
  const word = () => pick(SYL) + pick(SYL) + (R() < 0.5 ? pick(SYL) : '');
  const topics = Array.from({ length: 60 }, () => Array.from({ length: 8 }, word));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsynth-home-')), root = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsynth-repo-'));
  const dirs = Array.from({ length: 25 }, () => `${word()}/${word()}`);
  const fileOf = () => `${pick(dirs)}/${word()}.ts`;
  const kinds = ['test', 'ui', 'data', 'refactor', 'new-module', 'fix', 'other'];
  const rules = { global: [], repo: [] };
  for (let i = 0; i < n; i++) {
    const shelf = i < n * 0.3 ? 'global' : 'repo';
    const t = pick(topics), ws = Array.from({ length: 6 }, () => pick(t));
    const scope = { langs: shelf === 'global' && R() < 0.7 ? [pick(['typescript', 'python', 'rust', 'go'])] : [], frameworks: shelf === 'global' && R() < 0.2 ? ['react'] : [], kinds: R() < 0.3 ? [pick(kinds)] : [], areas: [] };
    if (shelf === 'repo') { const x = R(); if (x < 0.35) scope.areas = [fileOf()]; else if (x < 0.7) scope.areas = [pick(dirs) + '/']; }
    rules[shelf].push(lib.newRule({ shelf, when: `When working on ${ws.slice(0, 3).join(' ')}`, rule: `Always ${ws.slice(2).join(' ')} before changing ${pick(t)}.`, scope, refs: [], ev: { shown: Math.floor(R() * 10), cited: Math.floor(R() * 5), pos: Math.floor(R() * 4), neg: Math.floor(R() * 2) }, origin: 'synthetic' }, new Set(Object.values(rules).flat().map(r => r.id))));
  }
  for (const shelf of ['global', 'repo']) {
    const dir = shelf === 'global' ? lib.globalDir(home) : lib.repoDir(root);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rules.jsonl'), rules[shelf].map(r => { const { shelf: _s, ...x } = r; return JSON.stringify(x); }).join('\n') + '\n');
  }
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(lib.repoDir(root), 'profile.json'), JSON.stringify({ t: new Date().toISOString(), langs: ['typescript'], frameworks: ['react'], files: 100 }));
  return { home, root, topics, dirs, kinds, word, pick, R };
}
export const cleanSynth = s => { for (const d of [s.home, s.root]) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };

// ---------- offline retrieval measurement ----------
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };
export function measureRetrieval(root, opts = {}) {
  const eps = loadEpisodes(root);
  const home = opts.home;
  const run = (r, h, queries, extra = {}) => {
    const ms = [], cands = [], elig = [], chars = [], picked = [], fill = {};
    for (const q of queries) {
      const t0 = process.hrtime.bigint();
      const out = lib.retrieveForTask(r, { allow: q.allow, brief: q.brief, kind: q.kind, home: h, exists: opts.exists || (() => true), ...extra });
      ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
      const s = out.stats || {};
      cands.push(s.candidates || 0); elig.push(s.eligible || 0); chars.push(s.chars || 0); picked.push(out.ids.length);
      for (const [k, v] of Object.entries(s.fill || {})) { const [a] = v.split('/'); (fill[k] ||= []).push(+a); }
    }
    const avg = a => a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : 0;
    return { queries: queries.length, candidates: { avg: avg(cands), p95: pct(cands, 0.95), max: Math.max(0, ...cands) }, eligible: { avg: avg(elig), max: Math.max(0, ...elig) }, picked: { avg: avg(picked), max: Math.max(0, ...picked) }, chars: { avg: avg(chars), max: Math.max(0, ...chars) },
      quotaFillAvg: Object.fromEntries(Object.entries(fill).map(([k, v]) => [k, avg(v)])), ms: { avg: avg(ms), p95: +pct(ms, 0.95).toFixed(2), max: +Math.max(0, ...ms).toFixed(2) } };
  };
  const real = eps.map(x => ({ allow: x.ep.allow, brief: x.ep.brief, kind: x.ep.kind }));
  const out = { episodes: eps.length, migrated: real.length ? run(root, home, real) : null };
  const n = opts.synthetic ?? 2000;
  if (n) {
    const s = synthLibrary(n);
    try {
      const qs = real.length ? real.map(q => ({ ...q, allow: [...(q.allow || []), s.pick(s.dirs) + '/' + s.word() + '.ts'] })) : [];
      const synthQ = Array.from({ length: 100 }, () => { const t = s.pick(s.topics); return { allow: [`${s.pick(s.dirs)}/${s.word()}.ts`], brief: Array.from({ length: 30 }, () => s.pick(t)).join(' '), kind: s.pick(s.kinds) }; });
      out.synthetic = { rules: n, realBriefs: qs.length ? run(s.root, s.home, qs) : null, topicBriefs: run(s.root, s.home, synthQ) };
    } finally { cleanSynth(s); }
  }
  return out;
}

// ---------- recall replay (no model): would an addressing rule have been retrieved? ----------
export function recallReplay(root, opts = {}) {
  const cut = Date.parse(opts.cut || '');
  if (!cut) return { error: 'recall needs --cut <date>' };
  const home = opts.home;
  const lb = lib.loadLib(root, home);
  const before = lb.active().filter(r => r.origin === 'migrated' || !r.created || Date.parse(r.created) < cut || (r.sources || []).some(s => s.task === 'legacy-memory'));
  const eps = loadEpisodes(root).map(x => x.ep).filter(ep => Date.parse(ep.t) >= cut && ep.exchanges?.length);
  const res = { cut: opts.cut, rules: before.length, episodes: eps.length, exchanges: 0, addressable: 0, retrieved: 0, misses: [] };
  const allowed = new Set(before.map(r => r.id));
  for (const ep of eps) {
    const out = lib.retrieveForTask(root, { allow: ep.allow, brief: ep.brief, kind: ep.kind, home, exists: opts.exists || (() => true), wave: 'recall' });
    const got = new Set(out.ids.filter(i => allowed.has(i)));
    for (const e of ep.exchanges) {
      res.exchanges++;
      const f = lib.tok(e.flagged);
      const fs_ = new Set(f);
      const addr = before.filter(r => { const w = new Set(lib.tok(r.when)); return w.size >= 2 && lib.containment(w, fs_) >= 0.5 || lib.overlaps(r, e.flagged); });
      if (!addr.length) continue;
      res.addressable++;
      if (addr.some(r => got.has(r.id))) res.retrieved++; else if (res.misses.length < 15) res.misses.push({ task: ep.task, flagged: clip(e.flagged, 120), rules: addr.slice(0, 3).map(r => r.id) });
    }
  }
  res.recallAtQuota = res.addressable ? +(res.retrieved / res.addressable).toFixed(3) : null;
  return res;
}

// ---------- builder audit (needs a registered builder runner; the checker part is optional) ----------
export async function auditBuilder(root, cfg, opts = {}) {
  const n = opts.n || 30;
  const all = loadEpisodes(root).filter(x => x.ep.exchanges?.length);
  if (!all.length) return { error: 'no imported episodes with exchanges: run lc library import-episodes first' };
  const step = Math.max(1, all.length / n), chosen = [];
  for (let i = 0; i < all.length && chosen.length < n; i += step) chosen.push(all[Math.floor(i)]);
  const runner = opts.builderRunner || lib.getBuilderRunner();
  if (!runner) return { error: 'no builder runner registered (run through lc)' };
  const lb = lib.loadLib(root, opts.home);
  const results = [];
  for (const { ep } of chosen) {
    const near = lb.active().slice(0, 0);
    let built = null, err = '';
    try { built = lib.parseBuilder(await runner(lib.builderBody(ep, near), { root, task: ep.task })); if (!built) err = 'unparsable'; } catch (e) { err = e.message; }
    results.push({ task: ep.task, session: ep.session, wave: ep.wave, exchanges: ep.exchanges.length, flagged: ep.exchanges.map(e => clip(e.flagged, 160)), error: err || undefined, card: built?.card, proposals: built?.proposals, notes: built?.notes });
  }
  const dir = path.join(lib.repoDir(root), 'audit');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `builder-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
  const summary = { n: results.length, parsed: results.filter(r => r.card).length, withProposals: results.filter(r => r.proposals?.length).length, proposals: results.reduce((a, r) => a + (r.proposals?.length || 0), 0) };
  let audit = null;
  if (opts.haiku) {
    const run = opts.runner || lib.getLibrarianRunner() || ((p, o) => import('./loopv3.mjs').then(m => m.callVerifier(p, o)));
    const payload = results.filter(r => r.card).slice(0, 30).map(r => { const ep = chosen.find(c => c.ep.task === r.task && c.ep.session === r.session).ep; return { task: r.task, exchanges: ep.exchanges.slice(0, 4).map(e => ({ flagged: clip(e.flagged, 300), fixDiff: clip(e.fixDiff, 500), after: e.after })), card: r.card, proposals: r.proposals }; });
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-audit-'));
    try {
      const prompt = `Audit a local model's evidence cards and rule proposals against the recorded artefacts. For each item score accuracy (1-5: does the card describe what the artefacts show) and generality (1-5: is the proposed rule a reusable rule, not a one-off detail; 0 if no proposal). Answer ONLY with JSON {"scores":[{"task":"...","accuracy":n,"generality":n,"notes":"..."}]}.\n\n${JSON.stringify(payload, null, 1)}`;
      const r = await run(prompt, { model: opts.model || 'checker', cwd: scratch, timeoutSec: 300 });
      audit = r && r.ok ? lib.parseJsonObject(r.text) : { error: r?.error };
    } finally { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {} }
  }
  fs.writeFileSync(file, JSON.stringify({ summary, audit, results }, null, 1));
  return { ...summary, file, audit: audit && audit.scores ? { n: audit.scores.length, accuracy: +(audit.scores.reduce((a, s) => a + (+s.accuracy || 0), 0) / (audit.scores.length || 1)).toFixed(2), generality: +(audit.scores.reduce((a, s) => a + (+s.generality || 0), 0) / (audit.scores.length || 1)).toFixed(2) } : audit };
}

// ---------- lc library measure (citation evidence) ----------
// From episodes whose writer gave a citation line (citeLine: true): per rule and per topic, how often a rule was shown,
// followed (cited) and violated (cited but the picked change still hit a check/high finding, or an exchange flagged the
// very thing the rule warns about although the writer was shown it). Judges topic retrieval once the citer runs.
const wordsOf = s => new Set(String(s || '').toLowerCase().match(/[a-z0-9_]{3,}/g) || []);
export function citationMeasure(root, opts = {}) {
  const L = lib.loadLib(root, opts.home);
  const byRule = new Map(L.rules.map(r => [r.id, r]));
  const per = new Map(), perTopic = new Map();
  const bump = (m, k, f) => { const x = m.get(k) || { shown: 0, followed: 0, violated: 0 }; x[f]++; m.set(k, x); };
  let episodes = 0, used = 0;
  for (const { ep } of loadEpisodes(root)) {
    episodes++;
    if (ep.citeLine !== true) continue;
    used++;
    const retrieved = [...new Set(ep.retrieved || [])], cited = new Set(ep.cited || []);
    const harm = new Set([...(ep.harm || []).map(h => h.rule), ...(ep.violated || [])]); // citer's violated list (brief 181)
    const flagged = (ep.exchanges || []).map(e => wordsOf(e.flagged));
    for (const id of retrieved) {
      const r = byRule.get(id), topic = r?.topic || '(no topic)';
      const w = wordsOf(r?.when);
      const flaggedHit = w.size >= 3 && flagged.some(f => { let c = 0; for (const t of w) if (f.has(t)) c++; return c / w.size >= 0.5; });
      const violated = harm.has(id) || flaggedHit;
      for (const [m, k] of [[per, id], [perTopic, topic]]) {
        bump(m, k, 'shown');
        if (cited.has(id)) bump(m, k, 'followed');
        if (violated) bump(m, k, 'violated');
      }
    }
  }
  const rows = m => [...m].map(([k, v]) => ({ key: k, ...v, followRate: v.shown ? +(v.followed / v.shown).toFixed(2) : 0 })).sort((a, b) => b.shown - a.shown);
  return { episodes, withCitations: used, rules: rows(per), topics: rows(perTopic) };
}

// ---------- automatic librarian: starts when the proposed-rules file (pending) reaches the threshold ----------
// Starts the checker librarian (`lc library review`) detached when enough lessons are pending and none ran lately.
// Never throws, never blocks. opts.spawn(cmd, args, {logFile}) and opts.now are injectable for tests.
export function maybeAutoLibrarian(root, cfg, opts = {}) {
  try {
    const L = lib.libCfg(cfg), c = (cfg && cfg.library) || {};
    if (c.autoLibrarian !== true) return { started: false, why: 'off' };
    const minPending = c.librarianMinPending ?? opts.minPending ?? L.reviewAt ?? 40, gapMin = c.librarianMinGapMin ?? 15, now = opts.now ?? Date.now();
    const dir = lib.repoDir(root), stateF = path.join(dir, 'librarian.json'), logF = path.join(dir, 'librarian.log');
    const l = lib.loadLib(root, opts.home);
    const byShelf = {};
    for (const q of l.pending) { const s = q.shelf || (q.p && q.p.shelf) || 'repo'; byShelf[s] = (byShelf[s] || 0) + 1; }
    const max = Math.max(0, ...Object.values(byShelf));
    if (max < minPending) return { started: false, why: `pending ${max} < ${minPending}` };
    const last = readJson(stateF, {}).lastStart || 0;
    if (now - last < gapMin * 60000) return { started: false, why: 'ran recently' };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateF, JSON.stringify({ lastStart: now, pending: max }));
    const args = [path.join(path.dirname(fileURLToPath(import.meta.url)), 'lc.mjs'), 'library', 'review', '--root', root];
    (opts.spawn || defaultSpawn)(process.execPath, args, { logFile: logF });
    return { started: true, pending: max };
  } catch (e) { return { started: false, why: 'error: ' + e.message }; }
}
function defaultSpawn(cmd, args, { logFile }) {
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(cmd, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
  child.unref();
}
