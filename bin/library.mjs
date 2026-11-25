// Rule library v2 (replaces the ACE memory of memory.mjs when config memory.version = 2). See DESIGN-V4.md sections 3-5.
// Two shelves: global <lc home>/library/ (language, framework, process rules) and repo <repo>/.lcmem/library/ (git-excluded).
// The local model only PROPOSES (builder); lc filters deterministically and updates evidence counters from episodes (no model call);
// only the checker librarian (or a checker verifier RULE: line, which goes to pending first) creates or changes active rule text.
// Nothing here throws into a caller: learnFromEpisode / retrieveForTask return an error field instead.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { callVerifier } from './loopv3.mjs';

const LC_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const LIB_DEFAULTS = {
  maxRuleChars: 300, maxWhenChars: 200, dupSim: 0.6, reviewAt: 40, batch: 30, maxBatches: 3, autoReview: true, builder: true,
  maxPromptChars: 4000, quotas: { repoFile: 4, repoArea: 6, repoGeneral: 4, global: 5, explore: 1 },
  factors: { file: 1.3, area: 1.15, general: 1.0 }, mWeight: 0.1, prior: 2, maxRevisions: 2, maxSources: 15, librarianTimeoutSec: 300,
  uselessShown: 16, uselessRatio: 0.2, badCited: 6, badMean: -0.4, catalogueMax: 250, dupAccept: 0.65, topicTop: 3, topicWeight: 2, topicAncestorDecay: 0.8,
};
export const libCfg = cfg => {
  const l = (cfg && cfg.library) || {}, m = (cfg && cfg.memory) || {};
  return { ...LIB_DEFAULTS, ...(m.maxPromptChars ? { maxPromptChars: m.maxPromptChars } : {}), ...l, quotas: { ...LIB_DEFAULTS.quotas, ...(l.quotas || {}) }, factors: { ...LIB_DEFAULTS.factors, ...(l.factors || {}) } };
};
export const memoryVersion = cfg => ((cfg && cfg.memory && cfg.memory.version) === 2 ? 2 : 1);

// ---------- paths ----------
export const globalDir = home => path.join(home || LC_HOME, 'library');
export const repoDir = root => path.join(root, '.lcmem', 'library');
const shelfDir = (shelf, root, home) => (shelf === 'global' ? globalDir(home) : repoDir(root));
export const episodesDir = root => path.join(repoDir(root), 'episodes');

// ---------- small utils ----------
const nowIso = () => new Date().toISOString();
const rid = (p, taken) => { let id; do id = p + crypto.randomBytes(2).toString('hex'); while (taken && taken.has(id)); return id; };
const sleepSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
function readJsonl(f) {
  if (!fs.existsSync(f)) return [];
  const out = [];
  for (const l of fs.readFileSync(f, 'utf8').split(/\r?\n/)) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}
function atomicWrite(f, text) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const t = `${f}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(t, text);
  fs.renameSync(t, f);
}
const writeJsonl = (f, rows) => atomicWrite(f, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const uniq = a => [...new Set(a)];
const arr = x => (Array.isArray(x) ? x.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : []);
const normPath = p => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/#.*$/, '').trim();

function lockSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const l = path.join(dir, '.lock');
  for (let i = 0; i < 400; i++) {
    try { fs.mkdirSync(l); return () => { try { fs.rmSync(l, { recursive: true, force: true }); } catch {} }; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(l).mtimeMs > 30000) fs.rmSync(l, { recursive: true, force: true }); } catch {}
      sleepSync(25);
    }
  }
  throw new Error('library lock busy: ' + dir);
}

// ---------- text: tokens, similarity, BM25 ----------
const STOP = new Set('the and for that this with from when use used using are not but you your any all can has have had was were will would should must into onto out over per via its it is be to of in on at by as or an if do does did than then them they their there here also each more most only other some such new add adds adding make makes made'.split(' '));
export function tok(s) {
  const t = String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z][a-z0-9]{2,}/g) || [];
  const out = [];
  for (let w of t) { if (STOP.has(w)) continue; if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1); out.push(w); }
  return out;
}
const tset = s => new Set(tok(s));
export function jaccard(a, b) { const A = a instanceof Set ? a : tset(a), B = b instanceof Set ? b : tset(b); let i = 0; for (const w of A) if (B.has(w)) i++; return A.size + B.size ? i / (A.size + B.size - i) : 0; }
export function containment(a, b) { const A = a instanceof Set ? a : tset(a), B = b instanceof Set ? b : tset(b); if (!A.size) return 0; let i = 0; for (const w of A) if (B.has(w)) i++; return i / A.size; }

// BM25 over docs [{id, f: [{text, w}]}] (field weight w multiplies term frequency). Returns Map id -> score.
export function bm25(docs, queryText, k1 = 1.2, b = 0.75) {
  const q = uniq(tok(queryText));
  const scores = new Map();
  if (!docs.length || !q.length) { for (const d of docs) scores.set(d.id, 0); return scores; }
  const tf = docs.map(d => { const m = new Map(); let len = 0; for (const f of d.f) for (const t of tok(f.text)) { m.set(t, (m.get(t) || 0) + f.w); len += f.w; } return { m, len }; });
  const avg = tf.reduce((a, x) => a + x.len, 0) / docs.length || 1;
  const df = new Map();
  for (const t of q) { let n = 0; for (const x of tf) if (x.m.has(t)) n++; df.set(t, n); }
  const N = docs.length;
  docs.forEach((d, i) => {
    let s = 0;
    for (const t of q) { const f = tf[i].m.get(t); if (!f) continue; const n = df.get(t); const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5)); s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * tf[i].len / avg)); }
    scores.set(d.id, s);
  });
  return scores;
}

// ---------- references (symbols/paths a rule names) ----------
const IDENT = /^[A-Za-z_$][\w$.]*(\(\))?$/;
export function extractRefs(text) {
  const t = String(text || ''), refs = [];
  for (const m of t.matchAll(/`([^`\s]{3,120})`/g)) {
    let r = m[1].replace(/\(\)$/, '').replace(/[:,;.]+$/, '').replace(/:\d+(-\d+)?$/, '').replace(/#.*$/, '');
    if (!r) continue;
    if (/[\\/]/.test(r) || /\.[A-Za-z]{1,5}$/.test(r)) { if (/^[\w@.\-/\\]+$/.test(r)) refs.push(r.replace(/\\/g, '/')); } else if (IDENT.test(m[1]) && r.length >= 4 && (/[a-z][A-Z]/.test(r) || r.includes('_') || /\(\)$/.test(m[1]) || /^[A-Z][A-Z0-9_]{3,}$/.test(r))) refs.push(r);
  }
  for (const m of t.replace(/`[^`]*`/g, ' ').matchAll(/(?:^|[\s(])((?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,6})(?=$|[\s),.;:])/g)) refs.push(m[1]);
  return uniq(refs).slice(0, 8);
}
// a ref is a path when it has a slash or ends in a known file extension ("ledger.add" or "obj.field" are symbols)
const FILE_EXT = /\.(tsx?|jsx?|mjs|cjs|json|md|css|scss|less|html?|py|rs|go|java|kt|cs|c|cc|cpp|h|hpp|rb|php|swift|vue|svelte|ya?ml|toml|ini|sql|sh|ps1|bat|cmd|txt|lock|xml|gradle|proto)$/i;
export const refKind = r => (/[\\/]/.test(r) || FILE_EXT.test(r) ? 'path' : 'symbol');
// basenames of every repo file (tracked + untracked, not ignored), cached per root: a bare "foo.ts" exists if any file has that name
const baseCache = new Map();
function repoBasenames(root) {
  if (baseCache.has(root)) return baseCache.get(root);
  let set = null;
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 27, windowsHide: true });
  if (!r.error && r.status === 0) set = new Set(String(r.stdout).split(/\r?\n/).filter(Boolean).map(p => p.split('/').pop().toLowerCase()));
  baseCache.set(root, set);
  return set;
}
const isRepoPathRef = r => refKind(r) === 'path' && r.includes('/');

const symCache = new Map(); // root -> Map(symbol -> bool), process lifetime (cleared by tests via resetCaches)
export function resetCaches() { symCache.clear(); baseCache.clear(); }
// Which of `syms` appear in the repo (one batched rg / git grep call). Unknown tool failure counts as "exists".
export function symbolsExist(root, syms) {
  const res = new Map();
  let cache = symCache.get(root); if (!cache) symCache.set(root, cache = new Map());
  const todo = [];
  for (const s of syms) { if (cache.has(s)) res.set(s, cache.get(s)); else todo.push(s); }
  for (let i = 0; i < todo.length; i += 60) {
    const chunk = todo.slice(i, i + 60);
    const eargs = chunk.flatMap(s => ['-e', s]);
    let r = spawnSync('rg', ['-o', '-h', '--no-line-number', '-F', '-w', '--glob', '!.lc/**', '--glob', '!.lcmem/**', ...eargs, '.'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 27, windowsHide: true });
    if (r.error) r = spawnSync('git', ['grep', '-o', '-h', '-F', '-w', '--untracked', ...eargs, '--', '.', ':!.lc', ':!.lcmem'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 27, windowsHide: true });
    const ok = !r.error && (r.status === 0 || r.status === 1);
    const found = ok ? new Set(String(r.stdout || '').split(/\r?\n/)) : null;
    for (const s of chunk) { const v = found ? found.has(s) : true; cache.set(s, v); res.set(s, v); }
  }
  return res;
}
// ctx.exists(ref, kind) overrides everything (tests). -> { missing: [refs] }
export function checkRefs(root, refs, ctx = {}) {
  const missing = [];
  const syms = [];
  for (const r of refs) {
    const k = refKind(r);
    if (ctx.exists) { if (!ctx.exists(r, k)) missing.push(r); continue; }
    if (k === 'path') {
      const p = path.join(root, r.replace(/\/$/, ''));
      if (fs.existsSync(p) || fs.existsSync(p.replace(/\*.*$/, ''))) continue;
      if (!/[\\/]/.test(r)) { const b = repoBasenames(root); if (!b || b.has(r.toLowerCase())) continue; }
      missing.push(r);
    } else syms.push(r);
  }
  if (!ctx.exists && syms.length) { const m = symbolsExist(root, syms); for (const s of syms) if (!m.get(s)) missing.push(s); }
  return { missing };
}

// ---------- records and shelves ----------
export const blankEv = () => ({ shown: 0, cited: 0, pos: 0, neg: 0 });
export const usefulness = (ev, prior = LIB_DEFAULTS.prior) => (ev.pos - ev.neg) / (ev.cited + prior);
const normScope = (s, shelf) => ({ langs: arr(s?.langs).map(x => x.toLowerCase()), frameworks: arr(s?.frameworks).map(x => x.toLowerCase()), kinds: arr(s?.kinds).map(x => x.toLowerCase()), areas: shelf === 'global' ? [] : arr(s?.areas).map(normPath) });
export function newRule(f, taken) {
  const shelf = f.shelf === 'global' ? 'global' : 'repo';
  return {
    id: f.id || rid('r-', taken), shelf, status: f.status || 'active', when: String(f.when || ''), rule: String(f.rule || ''), example: f.example || undefined,
    scope: normScope(f.scope, shelf), refs: f.refs || extractRefs(f.rule + ' ' + (f.when || '')), sources: (f.sources || []).slice(0, 15), support: f.support || 1,
    ev: f.ev || blankEv(), revisions: f.revisions || 0, created: f.created || nowIso(), lastUsed: f.lastUsed || null, log: f.log || [], flags: f.flags || [],
    ...(f.legacy ? { legacy: f.legacy } : {}), ...(f.origin ? { origin: f.origin } : {}), ...(f.topic ? { topic: f.topic } : {}),
  };
}
const logRule = (r, text) => { r.log = [...(r.log || []), { t: nowIso(), text: String(text).slice(0, 300) }].slice(-20); };
export function addFlag(r, type, why) {
  r.flags = r.flags || [];
  const f = r.flags.find(x => x.type === type);
  if (f) { f.n = (f.n || 1) + 1; f.why = String(why).slice(0, 200); return false; }
  r.flags.push({ type, why: String(why).slice(0, 200), t: nowIso(), n: 1 });
  return true;
}

// A loaded library: rules from both shelves + the repo's pending list. save() writes only what changed shelves hold.
export class Lib {
  constructor(root, home) { this.root = root; this.home = home || LC_HOME; this.rules = []; this.pending = []; this.applied = {}; this.rejected = []; this.oplog = []; this.topics = { global: {}, repo: {} }; }
  load() {
    const g = readJsonl(path.join(globalDir(this.home), 'rules.jsonl')).map(r => ({ ...r, shelf: 'global' }));
    const p = readJsonl(path.join(repoDir(this.root), 'rules.jsonl')).map(r => ({ ...r, shelf: 'repo' }));
    this.rules = [...g, ...p];
    this.pending = readJsonl(path.join(repoDir(this.root), 'pending.jsonl'));
    this.applied = readJson(path.join(repoDir(this.root), 'applied.json'), {});
    this.rejected = readJsonl(path.join(repoDir(this.root), 'rejected.jsonl')).slice(-200);
    this.topics = { global: readJson(path.join(globalDir(this.home), 'topics.json'), {}), repo: readJson(path.join(repoDir(this.root), 'topics.json'), {}) };
    return this;
  }
  ids() { return new Set([...this.rules.map(r => r.id), ...this.pending.map(p => p.pid)]); }
  get(id) { return this.rules.find(r => r.id === id); }
  active() { return this.rules.filter(r => r.status === 'active'); }
  op(entry) { this.oplog.push({ t: nowIso(), ...entry }); }
  save() {
    for (const shelf of ['global', 'repo']) {
      const dir = shelfDir(shelf, this.root, this.home);
      const rows = this.rules.filter(r => r.shelf === shelf).map(r => { const { shelf: _s, ...x } = r; return x; });
      if (!rows.length && !fs.existsSync(path.join(dir, 'rules.jsonl'))) continue;
      writeJsonl(path.join(dir, 'rules.jsonl'), rows);
      if (Object.keys(this.topics?.[shelf] || {}).length) atomicWrite(path.join(dir, 'topics.json'), JSON.stringify(this.topics[shelf], null, 1));
      atomicWrite(path.join(dir, 'INDEX.md'), renderIndex(shelf, this.rules.filter(r => r.shelf === shelf)));
    }
    const rd = repoDir(this.root);
    writeJsonl(path.join(rd, 'pending.jsonl'), this.pending);
    atomicWrite(path.join(rd, 'applied.json'), JSON.stringify(this.applied));
    writeJsonl(path.join(rd, 'rejected.jsonl'), this.rejected.slice(-200));
    if (this.oplog.length) {
      for (const shelf of ['repo', 'global']) {
        const rows = this.oplog.filter(o => (o.shelf || 'repo') === shelf);
        if (rows.length) { const f = path.join(shelfDir(shelf, this.root, this.home), 'oplog.jsonl'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); }
      }
      this.oplog = [];
    }
  }
}
export function renderIndex(shelf, rules) {
  const by = s => rules.filter(r => r.status === s);
  const line = r => `- ${r.id} m=${usefulness(r.ev).toFixed(2)} (shown ${r.ev.shown}, cited ${r.ev.cited}, +${r.ev.pos}/-${r.ev.neg}, support ${r.support}, rev ${r.revisions}${r.flags?.length ? ', flags: ' + r.flags.map(f => f.type).join('/') : ''}) [${[...r.scope.kinds, ...r.scope.langs, ...r.scope.areas].join(', ') || 'general'}] ${r.when} -> ${r.rule}`;
  return [`# ${shelf} shelf index (generated; do not edit)`, '', `${by('active').length} active, ${by('retired').length} retired`, '', '## Active', ...by('active').map(line), '', '## Retired', ...by('retired').map(r => `- ${r.id} ${r.rule}`), ''].join('\n');
}
// Run fn(lib) with both shelves locked; saves afterwards. Never leaves a lock behind.
export function withLib(root, home, fn) {
  const rel1 = lockSync(globalDir(home)), rel2 = lockSync(repoDir(root));
  try { const lib = new Lib(root, home).load(); const r = fn(lib); lib.save(); return r; } finally { rel2(); rel1(); }
}
export const loadLib = (root, home) => new Lib(root, home).load();

// ---------- validation and the deterministic filter ----------
const cleanText = (t, max) => { const s = String(t || '').trim(); if (/```/.test(s)) return { err: 'code block' }; const c = s.replace(/\s+/g, ' '); if (!c) return { err: 'empty' }; if (c.length > max) return { err: `too long (${c.length} > ${max})` }; return { text: c }; };
// -> error string or null. env: { root, exists?, noWhen?, maxRule? }
export function validateRule({ rule, when, shelf, scope }, env, L = LIB_DEFAULTS) {
  const r = cleanText(rule, env.maxRule || L.maxRuleChars); if (r.err) return 'rule ' + r.err;
  if (!env.noWhen || when) { const w = cleanText(when, L.maxWhenChars); if (w.err) return 'when ' + w.err; }
  const refs = extractRefs(`${rule} ${when || ''}`);
  if (shelf === 'global') {
    if (scope?.areas?.length) return 'global rule has repo areas';
    const bad = refs.filter(isRepoPathRef);
    if (bad.length) return 'global rule names repo path ' + bad[0];
    const syms = refs.filter(x => refKind(x) === 'symbol');
    if (syms.length && env.root) { const miss = new Set(checkRefs(env.root, syms, env).missing); const present = syms.filter(s => !miss.has(s)); if (present.length) return 'global rule names repo symbol ' + present[0]; }
  } else if (env.root) {
    const { missing } = checkRefs(env.root, refs, env);
    if (missing.length) return 'ref does not exist: ' + missing[0];
  }
  return null;
}
// proposal {when, rule, shelf?, scope?, example?} -> { ok, reason?, p?, moved? }
export function filterProposal(p, env, lib, L = LIB_DEFAULTS) {
  if (!p || typeof p !== 'object') return { ok: false, reason: 'not an object' };
  let shelf = p.shelf === 'global' ? 'global' : 'repo';
  const scope = normScope(p.scope, shelf);
  const base = { rule: String(p.rule || '').trim(), when: String(p.when || '').trim() };
  const e = { ...env, noWhen: !!p.verifier };
  let err = validateRule({ ...base, shelf, scope }, e, L), moved = false;
  if (err && shelf === 'global' && /repo (path|symbol)|repo areas/.test(err)) { shelf = 'repo'; moved = true; err = validateRule({ ...base, shelf, scope: normScope(p.scope, 'repo') }, e, L); }
  if (err) return { ok: false, reason: err };
  const rule = cleanText(base.rule, L.maxRuleChars).text, when = base.when ? cleanText(base.when, L.maxWhenChars).text : '';
  const out = { rule, when, shelf, scope: normScope(p.scope, shelf), example: typeof p.example === 'string' && p.example.length <= 200 && !/```/.test(p.example) ? p.example : undefined, verifier: !!p.verifier };
  const sig = tset(`${when} ${rule}`);
  for (const r of lib.rejected) if (jaccard(sig, tset(r.sig || '')) >= 0.8) return { ok: false, reason: 'similar to a rejected proposal' };
  return { ok: true, p: out, moved };
}
const sigOf = x => `${x.when || ''} ${x.rule}`;
// Attach a filtered proposal: merge into a near-duplicate (pending first, then active) or add as pending. -> 'merged-pending'|'merged-active'|'added'
export function enqueue(lib, p, card, src, support = 1, L = LIB_DEFAULTS) {
  const sig = tset(sigOf(p));
  for (const q of lib.pending) if (jaccard(sig, tset(sigOf(q.p))) >= L.dupSim) {
    q.support += support; if (card) q.cards = [...q.cards, card].slice(-5); q.sources = [...q.sources, src].slice(-L.maxSources); q.repos = uniq([...(q.repos || []), src.repo]);
    return { how: 'merged-pending', pid: q.pid };
  }
  for (const r of lib.rules) if (r.status === 'active' && jaccard(sig, tset(sigOf(r))) >= L.dupSim) {
    r.support += support; r.sources = [...(r.sources || []), src].slice(-L.maxSources); logRule(r, `support +${support} from ${src.task || ''}`);
    return { how: 'merged-active', id: r.id };
  }
  const pid = rid('p-', lib.ids());
  lib.pending.push({ pid, p, support, cards: card ? [card] : [], sources: [src], repos: [src.repo], created: nowIso(), seen: 0 });
  return { how: 'added', pid };
}

// ---------- episode helpers ----------
export const epKey = ep => `${ep.session || ''}/${ep.wave || ''}/${ep.task || ''}/${ep.t || ''}`;
const exText = e => `${e.flagged || ''} ${e.before || ''}`;
// does text (a finding / check result) touch what the rule is about?
export function overlaps(rule, text, minWhen = 0.5) {
  const t = String(text || '');
  for (const ref of rule.refs || []) if (ref.length >= 4 && t.includes(ref)) return true;
  const paths = t.match(/[\w.@-]+(?:\/[\w.@-]+)+/g) || [];
  for (const a of rule.scope?.areas || []) { const re = globRe(a); if (paths.some(p => re.test(p)) || (!/[*]/.test(a) && t.includes(a))) return true; }
  const w = tset(rule.when);
  return w.size >= 3 && containment(w, tset(t)) >= minWhen;
}
function globRe(g) {
  g = normPath(g);
  if (g.endsWith('/')) g += '**';
  const s = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp('^' + s + '$');
}
const SEV_HIGH = /^\s*\[high\]/i;

// Update ev counters and flags from one episode (and the builder's notes). Pure on lib. -> summary
export function applyEvidence(lib, ep, notes = [], L = LIB_DEFAULTS) {
  const by = new Map(lib.rules.map(r => [r.id, r]));
  const retrieved = uniq((ep.retrieved || []).filter(id => by.has(id)));
  // violated (citer call, brief 181): shown rules the final change visibly broke; negative evidence (never for imports / no-citation episodes)
  const violated = ep.source !== 'import' && ep.citeLine !== false ? uniq((ep.violated || []).filter(id => retrieved.includes(id))) : [];
  const cited = uniq((ep.cited || []).filter(id => retrieved.includes(id) && !violated.includes(id)));
  const exchanges = Array.isArray(ep.exchanges) ? ep.exchanges : [];
  const picked = (ep.candidates || []).find(c => c.picked) || (ep.candidates || [])[0] || null;
  const pickedEx = exchanges.filter(e => !picked || e.cand === picked.n || e.cand == null);
  const noteFor = (id, type) => notes.some(n => n && n.id === id && n.type === type);
  const out = { shown: 0, cited: 0, pos: 0, neg: 0, refine: 0, rescope: 0, retire: 0 };
  ep.harm = [];
  // "shown" only counts where the writer was asked to cite (imported pre-v4 episodes never cited: counting them made every rule look useless)
  // and only when the writer actually gave a citation line (citeLine false = no RULES USED at all: the 9B writers ignore
  // the instruction, 2026-11-22; counting those made every shown rule look useless and got 3 good rules retired)
  if (ep.source !== 'import' && ep.citeLine !== false) for (const id of retrieved) { by.get(id).ev.shown++; out.shown++; }
  for (const id of violated) { const r = by.get(id); r.ev.cited++; r.ev.neg++; out.cited++; out.neg++; ep.harm.push({ rule: id, why: 'violated: the citer found the final change breaking this rule' }); }
  for (const id of cited) {
    const r = by.get(id); r.ev.cited++; r.lastUsed = nowIso(); out.cited++;
    const hit = pickedEx.find(e => (e.source === 'check' || SEV_HIGH.test(e.flagged || '')) && overlaps(r, exText(e)));
    if (hit) { r.ev.neg++; out.neg++; ep.harm.push({ rule: id, why: `${hit.source}: ${String(hit.flagged || '').slice(0, 120)}` }); } else if (ep.outcome !== 'ESCALATE' && (!picked || picked.checks !== 'fail')) { r.ev.pos++; out.pos++; }
    const flagged = exchanges.find(e => noteFor(id, 'should-have-prevented') || containment(tset(r.when), tset(e.flagged)) >= 0.5 && tset(r.when).size >= 2);
    if (flagged || noteFor(id, 'should-have-prevented')) { if (addFlag(r, 'refine', 'should-have-prevented: ' + String(flagged?.flagged || '').slice(0, 100))) out.refine++; }
  }
  for (const n of notes) { const r = n && by.get(n.id); if (!r) continue; if (n.type === 'contradicts') { if (addFlag(r, 'refine', 'contradicted: ' + String(n.why || '').slice(0, 100))) out.refine++; } else if (n.type === 'supports') logRule(r, 'supported: ' + String(n.why || '').slice(0, 100)); }
  // retrieval-miss: an exchange describes the mistake of an active rule that was not shown
  if (exchanges.length) {
    const flaggedSets = exchanges.map(e => tset(e.flagged));
    for (const r of lib.rules) {
      if (r.status !== 'active' || retrieved.includes(r.id)) continue;
      const w = tset(r.when); if (w.size < 3) continue;
      if (flaggedSets.some(f => containment(w, f) >= 0.5)) { if (addFlag(r, 'rescope', `retrieval-miss in ${ep.task || '?'}`)) out.rescope++; }
    }
  }
  for (const id of [...retrieved]) {
    const r = by.get(id), ev = r.ev;
    if (ev.shown >= L.uselessShown && ev.cited < L.uselessRatio * ev.shown) { if (addFlag(r, 'retire', `useless: cited ${ev.cited} of ${ev.shown} shown`)) out.retire++; }
    if (ev.cited >= L.badCited && usefulness(ev, L.prior) <= L.badMean) { if (addFlag(r, r.revisions >= L.maxRevisions ? 'retire' : 'refine', `bad: m=${usefulness(ev, L.prior).toFixed(2)} over ${ev.cited} cited`)) out[r.revisions >= L.maxRevisions ? 'retire' : 'refine']++; }
  }
  return out;
}

// ---------- builder (local model: proposes only) ----------
let builderRunner = null; // async (body, { root, task }) -> answer text. lc.mjs registers one that runs role `builder`.
export const setBuilderRunner = fn => { builderRunner = fn; };
let librarianRunner = null; // async (prompt, opts) -> { ok, text, ... }; default: checker through loopv3.callVerifier
export const setLibrarianRunner = fn => { librarianRunner = fn; };
export const getBuilderRunner = () => builderRunner;
export const getLibrarianRunner = () => librarianRunner;

export function builderBody(ep, nearby = []) {
  const ex = (ep.exchanges || []).slice(0, 8).map((e, i) => `### Exchange ${i + 1} (${e.source}, candidate ${e.cand ?? 1}, round ${e.round ?? 1})\nFlagged: ${String(e.flagged || '').slice(0, 600)}\nBefore: ${String(e.before || '').slice(0, 200)}\nAfter: ${String(e.after || '').slice(0, 200)}\nFix diff:\n${String(e.fixDiff || '(none)').slice(0, 1200)}`).join('\n\n');
  const near = nearby.map(r => `- ${r.id}: [${r.when}] ${r.rule}`).join('\n') || '(none)';
  const shown = (ep.retrieved || []).map(id => `${id}${(ep.cited || []).includes(id) ? ' (cited)' : ''}`).join(', ') || '(none)';
  return `# Episode: ${ep.task || '?'} (kind ${ep.kind || 'other'}, outcome ${ep.outcome || '?'})\nFiles allowed: ${(ep.allow || []).join(', ') || '(none)'}\n\n## Task brief (trimmed)\n${String(ep.brief || '').slice(0, 1500)}\n\n## What went wrong and how it was fixed (read this first)\n${ex || '(none)'}\n\n## Rules shown to the writer\n${shown}\n\n## Nearby existing rules (ids you may reference in notes)\n${near}\n`;
}
export function parseJsonObject(answer) {
  const s = String(answer || '');
  for (let a = s.indexOf('{'); a >= 0 && a < s.length; a = s.indexOf('{', a + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let k = a; k < s.length; k++) {
      const ch = s[k];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true; else if (ch === '{') depth++; else if (ch === '}' && --depth === 0) { try { return JSON.parse(s.slice(a, k + 1)); } catch { break; } }
    }
  }
  return null;
}
export function parseBuilder(answer) {
  const j = parseJsonObject(answer);
  if (!j || typeof j !== 'object') return null;
  const c = j.card && typeof j.card === 'object' ? j.card : {};
  const card = { mistake: String(c.mistake || '').slice(0, 400), cause: String(c.cause || '').slice(0, 400), fix: String(c.fix || '').slice(0, 400), proof: String(c.proof || '').slice(0, 300) };
  return { card, proposals: (Array.isArray(j.proposals) ? j.proposals : []).slice(0, 3), notes: (Array.isArray(j.notes) ? j.notes : []).filter(n => n && typeof n.id === 'string').slice(0, 10) };
}
const nearestRules = (lib, text, n = 6) => lib.active().map(r => [jaccard(tset(sigOf(r)), tset(text)), r]).filter(x => x[0] > 0.05).sort((a, b) => b[0] - a[0]).slice(0, n).map(x => x[1]);

// One finished chain -> evidence + proposals. Never throws.
export async function learnFromEpisode(root, episodePath, cfg, opts = {}) {
  try {
    const L = libCfg(cfg), home = opts.home || LC_HOME;
    const ep = JSON.parse(fs.readFileSync(episodePath, 'utf8'));
    if (!ep || ep.v !== 1) return { error: 'not an episode (v != 1)' };
    const key = epKey(ep);
    if (loadLib(root, home).applied[key]) return { skipped: 'already applied' };
    let built = null, builderNote = '';
    const hasEx = Array.isArray(ep.exchanges) && ep.exchanges.length > 0;
    const runner = opts.builderRunner || builderRunner;
    if (hasEx && L.builder !== false && runner) {
      try {
        const lib0 = loadLib(root, home);
        const near = nearestRules(lib0, (ep.exchanges || []).map(e => e.flagged).join(' ') + ' ' + (ep.brief || '').slice(0, 300));
        built = parseBuilder(await runner(builderBody(ep, near), { root, task: ep.task }));
        if (!built) builderNote = 'builder answer unparsable';
      } catch (e) { builderNote = 'builder failed: ' + e.message; }
    } else if (!hasEx) builderNote = 'no exchanges: builder skipped';
    else if (!runner) builderNote = 'no builder runner';
    const env = { root, exists: opts.exists };
    const src = { repo: root, task: ep.task || '', episode: key };
    const res = withLib(root, home, lib => {
      if (lib.applied[key]) return { skipped: 'already applied' };
      const ev = applyEvidence(lib, ep, built?.notes || [], L);
      const card = built ? { ...built.card, episode: key, task: ep.task || '', t: nowIso() } : null;
      const stat = { added: 0, mergedPending: 0, mergedActive: 0, rejected: 0, reasons: [] };
      const feed = (p, support, c) => {
        const f = filterProposal(p, env, lib, L);
        if (!f.ok) { stat.rejected++; stat.reasons.push(f.reason); return; }
        const r = enqueue(lib, f.p, c, src, support, L);
        if (r.how === 'added') stat.added++; else if (r.how === 'merged-pending') stat.mergedPending++; else stat.mergedActive++;
      };
      for (const p of built?.proposals || []) feed(p, 1, card);
      for (const vr of ep.haiku?.rules || []) {
        const o = typeof vr === 'string' ? { rule: vr.replace(/^RULE:\s*/i, '') } : vr;
        if (o && o.rule) feed({ ...o, verifier: true }, 2, { mistake: String(ep.haiku?.notes || '').slice(0, 400), cause: '', fix: '', proof: 'checker verifier', episode: key, task: ep.task || '', t: nowIso() });
      }
      lib.applied[key] = nowIso();
      lib.op({ op: 'episode', task: ep.task, ev, builder: builderNote || (built ? 'ok' : ''), stat: { ...stat, reasons: undefined } });
      return { evidence: ev, proposals: stat, builder: builderNote || (built ? 'ok' : 'none'), pending: lib.pending.length };
    });
    if (ep.harm && ep.harm.length) { try { const cur = JSON.parse(fs.readFileSync(episodePath, 'utf8')); cur.harm = ep.harm; atomicWrite(episodePath, JSON.stringify(cur, null, 1)); } catch {} }
    if (res.pending >= L.reviewAt && L.autoReview !== false && opts.autoReview !== false) {
      try { const libt = await import('./libtools.mjs'); res.review = libt.maybeAutoLibrarian(root, cfg, { home, minPending: L.reviewAt, spawn: opts.spawn }); } catch (e) { res.review = { error: e.message }; }
    }
    return res;
  } catch (e) { return { error: String(e && e.message || e) }; }
}

// ---------- librarian (checker) ----------
const readPrompt = f => { try { return fs.readFileSync(path.join(LC_HOME, 'prompts', f), 'utf8'); } catch { return ''; } };
export function librarianInput(lib, clusters, flagged) {
  const card = c => ({ mistake: c.mistake, cause: c.cause, fix: c.fix, proof: c.proof });
  return {
    clusters: clusters.map(q => ({
      pid: q.pid, shelfGuess: q.p.shelf, when: q.p.when, rule: q.p.rule, scope: q.p.scope, support: q.support, repos: (q.repos || []).length, verifier: !!q.p.verifier, cards: q.cards.slice(-2).map(card),
      near: nearestRules(lib, sigOf(q.p), 5).map(r => ({ id: r.id, shelf: r.shelf, when: r.when, rule: r.rule })),
    })),
    catalogue: libraryCatalogue(lib, clusters),
    topics: lib.topics,
    flagged: flagged.map(r => ({ id: r.id, shelf: r.shelf, when: r.when, rule: r.rule, scope: r.scope, ev: r.ev, m: +usefulness(r.ev).toFixed(2), revisions: r.revisions, support: r.support, repos: uniq((r.sources || []).map(s => s.repo)).length, flags: (r.flags || []).map(f => ({ type: f.type, why: f.why, n: f.n })) })),
  };
}
// The current library for the librarian: every active rule (id, shelf, when, short rule) while it is small; above
// catalogueMax only the rules most related to this batch (BM25 over when+rule against the clusters), so it can merge or
// refine instead of adding duplicates.
export const cleanTopic = p => { const t = String(p || '').toLowerCase().trim().replace(/^\/+|\/+$/g, '').replace(/\s+/g, '-'); return /^[a-z0-9][a-z0-9-]{0,30}(\/[a-z0-9][a-z0-9-]{0,30}){0,2}$/.test(t) ? t : ''; };
export function libraryCatalogue(lib, clusters, max = LIB_DEFAULTS.catalogueMax) {
  const act = lib.active();
  let pick = act;
  if (act.length > max) {
    const q = clusters.map(c => `${c.p.when} ${c.p.rule}`).join(" ");
    const sc = bm25(act.map(r => ({ id: r.id, f: [{ text: r.when, w: 2 }, { text: r.rule, w: 1 }] })), q);
    pick = act.map(r => [sc.get(r.id) || 0, r]).sort((a, b) => b[0] - a[0]).slice(0, max).map(x => x[1]);
  }
  return pick.map(r => ({ id: r.id, shelf: r.shelf, topic: r.topic || null, when: r.when, rule: String(r.rule).slice(0, 160), rev: r.revisions || 0 }));
}
const flaggedRules = lib => lib.rules.filter(r => r.status === 'active' && (r.flags || []).length);

// Validate and apply librarian ops against `lib` (mutates). -> { applied: [{op,id}], rejected: [{op, reason}], promoted: [{id, text}] }
export function applyOps(lib, ops, env = {}, L = LIB_DEFAULTS) {
  const applied = [], rejected = [], promoted = [];
  const rej = (op, reason) => { rejected.push({ op: op?.op || '?', reason }); lib.op({ op: 'rejected', want: op?.op, reason: String(reason).slice(0, 200), id: op?.id || op?.pid, by: 'lc' }); };
  const ok = (op, id, extra = {}) => { applied.push({ op: op.op, id }); lib.op({ op: op.op, id, by: 'librarian', ...extra, shelf: extra.shelf || 'repo' }); };
  const e = { root: lib.root, exists: env.exists };
  const text = (o, what) => { const r = cleanText(o, what === 'when' ? L.maxWhenChars : L.maxRuleChars); return r; };
  const changeText = (r, rule, when) => { r.rule = rule; if (when) r.when = when; r.refs = extractRefs(r.rule + ' ' + r.when); r.revisions = (r.revisions || 0) + 1; r.ev = blankEv(); r.flags = (r.flags || []).filter(f => f.type === 'rescope'); logRule(r, `text revised (#${r.revisions})`); };
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || typeof op !== 'object' || typeof op.op !== 'string') { rej(op, 'not an op object'); continue; }
    const kind = op.op;
    if (kind === 'accept') {
      const idx = lib.pending.findIndex(q => q.pid === op.pid);
      if (idx < 0) { rej(op, `unknown pending id ${op.pid}`); continue; }
      const q = lib.pending[idx];
      const shelf = op.shelf === 'global' ? 'global' : 'repo';
      const scope = normScope(op.scope || q.p.scope, shelf);
      const rule = op.rule ?? q.p.rule, when = op.when ?? q.p.when;
      const err = validateRule({ rule, when, shelf, scope }, e, L);
      if (err) { rej(op, err); continue; }
      const sig = tset(`${when} ${rule}`);
      const dup = lib.rules.find(r => r.status === 'active' && jaccard(sig, tset(sigOf(r))) >= L.dupAccept);
      if (dup) { rej(op, `duplicate of ${dup.id}: use merge`); continue; }
      const r = newRule({ shelf, when: cleanText(when, L.maxWhenChars).text, rule: cleanText(rule, L.maxRuleChars).text, example: typeof op.example === 'string' ? op.example.slice(0, 200) : q.p.example, scope, sources: q.sources, support: q.support, origin: 'librarian' }, lib.ids());
      logRule(r, 'accepted by librarian' + (op.why ? ': ' + op.why : ''));
      const tp = cleanTopic(op.topic);
      if (tp) { r.topic = tp; if (!lib.topics[shelf][tp]) lib.topics[shelf][tp] = cleanText(op.topicDesc || when, 160).text; }
      lib.rules.push(r); lib.pending.splice(idx, 1);
      ok(op, r.id, { shelf, pid: op.pid });
    } else if (kind === 'merge') {
      if (op.pid) {
        const idx = lib.pending.findIndex(q => q.pid === op.pid), into = lib.get(op.into);
        if (idx < 0 || !into || into.status !== 'active') { rej(op, idx < 0 ? `unknown pending id ${op.pid}` : `unknown active rule ${op.into}`); continue; }
        const q = lib.pending[idx];
        if (op.rule != null) {
          if (into.revisions >= L.maxRevisions) { rej(op, `revision cap (${L.maxRevisions}) reached for ${into.id}; retire it instead`); continue; }
          const w = op.when ?? into.when, err = validateRule({ rule: op.rule, when: w, shelf: into.shelf, scope: into.scope }, e, L);
          if (err) { rej(op, err); continue; }
          changeText(into, cleanText(op.rule, L.maxRuleChars).text, cleanText(w, L.maxWhenChars).text);
        }
        into.support += q.support; into.sources = [...(into.sources || []), ...q.sources].slice(-L.maxSources); logRule(into, `merged pending ${q.pid} (support +${q.support})`);
        lib.pending.splice(idx, 1); ok(op, into.id, { shelf: into.shelf, pid: op.pid });
      } else {
        const ids = Array.isArray(op.ids) ? op.ids : [], rs = ids.map(i => lib.get(i)).filter(r => r && r.status === 'active');
        if (rs.length < 2 || rs.length !== ids.length) { rej(op, 'merge of rules needs >= 2 existing active ids'); continue; }
        if (new Set(rs.map(r => r.shelf)).size > 1) { rej(op, 'merge across shelves: use promote'); continue; }
        const keep = rs[0];
        const rule = op.rule ?? keep.rule, when = op.when ?? keep.when;
        const err = validateRule({ rule, when, shelf: keep.shelf, scope: keep.scope }, e, L);
        if (err) { rej(op, err); continue; }
        if (rule !== keep.rule && keep.revisions >= L.maxRevisions) { rej(op, `revision cap reached for ${keep.id}`); continue; }
        if (rule !== keep.rule) changeText(keep, cleanText(rule, L.maxRuleChars).text, cleanText(when, L.maxWhenChars).text);
        for (const r of rs.slice(1)) { keep.support += r.support; keep.sources = [...keep.sources, ...r.sources].slice(-L.maxSources); keep.ev = { shown: keep.ev.shown + r.ev.shown, cited: keep.ev.cited + r.ev.cited, pos: keep.ev.pos + r.ev.pos, neg: keep.ev.neg + r.ev.neg }; r.status = 'retired'; logRule(r, `merged into ${keep.id}`); }
        logRule(keep, `merged ${ids.slice(1).join(',')}`);
        ok(op, keep.id, { shelf: keep.shelf, merged: ids });
      }
    } else if (kind === 'reject') {
      const idx = lib.pending.findIndex(q => q.pid === op.pid);
      if (idx < 0) { rej(op, `unknown pending id ${op.pid}`); continue; }
      lib.rejected.push({ sig: sigOf(lib.pending[idx].p), reason: String(op.reason || '').slice(0, 200), t: nowIso() });
      lib.pending.splice(idx, 1); ok(op, op.pid, { reason: String(op.reason || '').slice(0, 200) });
    } else if (kind === 'promote') {
      const r = lib.get(op.id);
      if (!r || r.status !== 'active' || r.shelf !== 'repo') { rej(op, 'promote needs an active repo-shelf rule'); continue; }
      const repos = uniq((r.sources || []).map(s => s.repo)).length + uniq(Object.values(r.extraRepos || {})).length;
      if (repos < 2 && !op.general) { rej(op, 'promote needs support from >= 2 repos or general:true (obviously language-general)'); continue; }
      const scope = normScope(op.scope || { ...r.scope, areas: [] }, 'global');
      const rule = op.rule ?? r.rule, when = op.when ?? r.when;
      const err = validateRule({ rule, when, shelf: 'global', scope }, e, L);
      if (err) { rej(op, err); continue; }
      const g = newRule({ shelf: 'global', when: cleanText(when, L.maxWhenChars).text, rule: cleanText(rule, L.maxRuleChars).text, scope, sources: r.sources, support: r.support, ev: { ...r.ev }, origin: 'promoted' }, lib.ids());
      logRule(g, `promoted from ${r.id}`);
      r.status = 'retired'; logRule(r, `promoted to ${g.id}`);
      lib.rules.push(g); ok(op, g.id, { shelf: 'global', from: r.id });
      promoted.push({ id: r.id, text: g.rule });
    } else if (kind === 'refine') {
      const r = lib.get(op.id);
      if (!r || r.status !== 'active') { rej(op, `unknown active rule ${op.id}`); continue; }
      if (!(r.flags || []).some(f => f.type === 'refine')) { rej(op, 'refine only for evidence-flagged rules'); continue; }
      if (r.revisions >= L.maxRevisions) { rej(op, `revision cap (${L.maxRevisions}) reached; retire instead`); continue; }
      const w = op.when ?? r.when, err = validateRule({ rule: op.rule, when: w, shelf: r.shelf, scope: r.scope }, e, L);
      if (err) { rej(op, err); continue; }
      changeText(r, cleanText(op.rule, L.maxRuleChars).text, cleanText(w, L.maxWhenChars).text);
      ok(op, r.id, { shelf: r.shelf });
    } else if (kind === 'retire') {
      const r = lib.get(op.id);
      if (!r || r.status !== 'active') { rej(op, `unknown active rule ${op.id}`); continue; }
      r.status = 'retired'; r.flags = []; logRule(r, 'retired' + (op.reason ? ': ' + op.reason : '')); ok(op, r.id, { shelf: r.shelf, reason: String(op.reason || '').slice(0, 200) });
    } else if (kind === 'rescope') {
      const r = lib.get(op.id);
      if (!r || r.status !== 'active') { rej(op, `unknown active rule ${op.id}`); continue; }
      if (!(r.flags || []).some(f => f.type === 'rescope' || f.type === 'stale')) { rej(op, 'rescope only for rules flagged retrieval-miss/stale'); continue; }
      const scope = op.scope ? normScope({ ...r.scope, ...op.scope }, r.shelf) : r.scope, when = op.when ?? r.when;
      const err = validateRule({ rule: r.rule, when, shelf: r.shelf, scope }, e, L);
      if (err) { rej(op, err); continue; }
      r.when = cleanText(when, L.maxWhenChars).text; r.scope = scope; r.flags = r.flags.filter(f => f.type !== 'rescope' && f.type !== 'stale'); logRule(r, 'rescoped'); ok(op, r.id, { shelf: r.shelf });
    } else if (kind === 'topic') {
      // define/describe topic nodes and assign rules to them (no rule text change, no revision)
      let n = 0;
      for (const shelf of ['global', 'repo']) for (const [p, d] of Object.entries(op.set?.[shelf] || {})) {
        const tp = cleanTopic(p); if (!tp) { rej({ op: 'topic' }, `bad topic path ${p}`); continue; }
        if (d === null) { delete lib.topics[shelf][tp]; n++; continue; }
        const desc = cleanText(String(d || ''), 160).text; if (!desc) continue;
        if (shelf === 'global' && extractRefs(desc).some(x => refKind(x) === 'path')) { rej({ op: 'topic' }, `global topic ${tp} names a repo path`); continue; }
        lib.topics[shelf][tp] = desc; n++;
      }
      for (const [id, p] of Object.entries(op.assign || {})) {
        const r = lib.get(id), tp = cleanTopic(p);
        if (!r || r.status !== 'active' || !tp) { rej({ op: 'topic' }, `bad assignment ${id} -> ${p}`); continue; }
        if (!lib.topics[r.shelf][tp]) { rej({ op: 'topic' }, `topic ${tp} not defined on the ${r.shelf} shelf`); continue; }
        r.topic = tp; n++;
      }
      if (n) ok(op, 'topics', {});
    } else if (kind === 'reorganize') {
      const ids = Array.isArray(op.ids) ? op.ids.slice(0, 20) : [], rs = ids.map(i => lib.get(i)).filter(Boolean);
      if (!rs.length || rs.length !== ids.length || !op.scope) { rej(op, 'reorganize needs existing ids and a scope'); continue; }
      let bad = null;
      const next = rs.map(r => { const s = normScope({ ...r.scope, ...(op.scope.areas ? { areas: op.scope.areas } : {}), ...(op.scope.kinds ? { kinds: op.scope.kinds } : {}) }, r.shelf); if (r.shelf === 'global' && op.scope.areas?.length) bad = 'global shelf rejects areas'; return s; });
      if (bad) { rej(op, bad); continue; }
      rs.forEach((r, i) => { r.scope = next[i]; logRule(r, 'reorganized'); });
      ok(op, ids.join(','), {});
    } else rej(op, `unknown op ${kind}`);
  }
  return { applied, rejected, promoted };
}

const ORGANIZE_NOTE = '\n## ORGANIZE MODE\nBesides any clusters: build or repair the topic tree. Every catalogue rule must end up in exactly one topic (topic op: set + assign). Merge duplicate catalogue rules you see (merge ids). Keep each shelf to <= ~40 topics, 1-3 levels.\n';
export async function runLibrarian(root, cfg, opts = {}) {
  const L = libCfg(cfg), home = opts.home || LC_HOME;
  const lib0 = loadLib(root, home);
  const maxBatches = opts.maxBatches ?? L.maxBatches;
  const sorted = [...lib0.pending].sort((a, b) => (a.seen || 0) - (b.seen || 0) || b.support - a.support);
  const flaggedAll = flaggedRules(lib0);
  const total = { batches: 0, applied: [], rejected: [], haiku: 0, errors: [], clusters: 0 };
  if (!sorted.length && !flaggedAll.length && !opts.organize) return { ...total, note: 'nothing to review' };
  const run = opts.runner || librarianRunner || ((p, o) => callVerifier(p, o));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-librarian-'));
  try {
    for (let b = 0; b < maxBatches; b++) {
      const lib1 = loadLib(root, home);
      const done = new Set(total.seenPids || []);
      const clusters = [...lib1.pending].sort((x, y) => (x.seen || 0) - (y.seen || 0) || y.support - x.support).filter(q => !done.has(q.pid)).slice(0, L.batch);
      const flagged = b === 0 ? flaggedRules(lib1).slice(0, 15) : [];
      if (!clusters.length && !flagged.length && !(opts.organize && b === 0)) break;
      total.seenPids = [...done, ...clusters.map(q => q.pid)];
      const prompt = `${readPrompt('librarian.md')}\n\n## Input\n\`\`\`json\n${JSON.stringify(librarianInput(lib1, clusters, flagged), null, 1)}\n\`\`\`\n`;
      total.batches++; total.clusters += clusters.length; total.haiku++;
      const r = await run(opts.organize && b === 0 ? prompt + ORGANIZE_NOTE : prompt, { model: cfg?.agents?.checker || 'checker', cwd: scratch, timeoutSec: L.librarianTimeoutSec });
      const j = r && r.ok ? parseJsonObject(r.text) : null;
      if (!j || !Array.isArray(j.ops)) { total.errors.push(r && r.error ? r.error : 'librarian answer had no ops JSON'); break; }
      const res = withLib(root, home, lib => {
        const out = applyOps(lib, j.ops, { exists: opts.exists }, L);
        const seen = new Set(clusters.map(c => c.pid));
        for (const q of lib.pending) if (seen.has(q.pid)) q.seen = (q.seen || 0) + 1;
        for (const f of flagged) { const x = lib.get(f.id); if (x && x.status === 'active') x.flags = (x.flags || []).filter(fl => fl.type === 'stale'); }
        return out;
      });
      total.applied.push(...res.applied); total.rejected.push(...res.rejected);
      if (cfg?.improve?.enabled !== false && res.promoted.length) {
        try {
          const ledgerMod = await import('./improve-ledger.mjs');
          for (const p of res.promoted) { try { ledgerMod.addSuggestion(home, { from: 'librarian', agent: 'librarian', target: 'lesson', kind: 'rule', text: String(p.text).slice(0, 200).trim(), evidence: `promoted rule ${p.id}`, repo: root }); } catch {} }
        } catch {}
      }
      if (r.usage) total.usage = r.usage;
    }
  } finally { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {} }
  delete total.seenPids;
  return total;
}

// ---------- repo profile ----------
const EXT_LANG = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', py: 'python', rs: 'rust', go: 'go', java: 'java', cs: 'csharp', cpp: 'cpp', cc: 'cpp', c: 'c', h: 'c', rb: 'ruby', php: 'php', kt: 'kotlin', swift: 'swift', ps1: 'powershell', sh: 'bash', css: 'css', html: 'html' };
const FRAMEWORKS = { react: 'react', 'react-dom': 'react', vue: 'vue', svelte: 'svelte', next: 'next', vite: 'vite', express: 'express', electron: 'electron', jest: 'jest', vitest: 'vitest', tailwindcss: 'tailwind', '@angular/core': 'angular', 'lucide-react': 'react' };
const PY_FW = { django: 'django', flask: 'flask', fastapi: 'fastapi', pytest: 'pytest', numpy: 'numpy', torch: 'torch' };
export function computeProfile(root) {
  const counts = {};
  let files = [];
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true });
  if (!r.error && r.status === 0) files = r.stdout.split('\0').filter(Boolean).slice(0, 60000);
  else { const walk = (d, depth) => { if (depth > 3 || files.length > 5000) return; let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { if (/^(\.|node_modules$)/.test(e.name)) continue; if (e.isDirectory()) walk(path.join(d, e.name), depth + 1); else files.push(e.name); } }; walk(root, 0); }
  for (const f of files) { const m = /\.([A-Za-z0-9]+)$/.exec(f); const l = m && EXT_LANG[m[1].toLowerCase()]; if (l) counts[l] = (counts[l] || 0) + 1; }
  const total = Object.values(counts).reduce((a, b) => a + b, 0) || 1;
  const langs = Object.entries(counts).filter(([, n]) => n >= 3 && n / total >= 0.02).map(([l]) => l);
  const fw = new Set();
  const pkg = readJson(path.join(root, 'package.json'), null);
  if (pkg) for (const d of Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) })) if (FRAMEWORKS[d]) fw.add(FRAMEWORKS[d]);
  for (const f of ['pyproject.toml', 'requirements.txt']) { try { const t = fs.readFileSync(path.join(root, f), 'utf8').toLowerCase(); for (const [k, v] of Object.entries(PY_FW)) if (new RegExp(`\\b${k}\\b`).test(t)) fw.add(v); } catch {} }
  if (fs.existsSync(path.join(root, 'Cargo.toml')) && !langs.includes('rust')) langs.push('rust');
  if (fs.existsSync(path.join(root, 'go.mod')) && !langs.includes('go')) langs.push('go');
  return { t: nowIso(), langs, frameworks: [...fw], files: files.length };
}
export function repoProfile(root, ttlMs = 24 * 3600 * 1000) {
  const f = path.join(repoDir(root), 'profile.json');
  const c = readJson(f, null);
  if (c && Date.now() - Date.parse(c.t) < ttlMs) return c;
  const p = computeProfile(root);
  try { atomicWrite(f, JSON.stringify(p)); } catch {}
  return p;
}

// ---------- retrieval (DESIGN-V4 4.4) ----------
const scopeOk = (rule, profile, kind) => {
  const s = rule.scope || {};
  if (s.kinds?.length && kind && !s.kinds.includes(kind)) return false;
  if (s.kinds?.length && !kind) return false;
  if (profile) {
    if (s.langs?.length && !s.langs.some(l => profile.langs.includes(l))) return false;
    if (s.frameworks?.length && !s.frameworks.some(l => profile.frameworks.includes(l))) return false;
  }
  return true;
};
// 'file' | 'area' | 'general' | null (areas that do not touch the allowed paths)
export function areaClass(rule, allowPaths) {
  const areas = rule.scope?.areas || [];
  if (!areas.length) return 'general';
  let best = null;
  for (const a of areas) {
    const hasGlob = /[*?]/.test(a), isDir = a.endsWith('/') || (!hasGlob && !/\.[A-Za-z0-9]+$/.test(a));
    for (const ap of allowPaths) {
      const folderAllow = ap.endsWith('/');
      let c = null;
      if (!hasGlob && !isDir && a === ap) c = 'file';
      else if (isDir && (ap + '/').startsWith(a.replace(/\/?$/, '/'))) c = 'area';
      else if (isDir && a.replace(/\/?$/, '/').startsWith(ap.replace(/\/?$/, '/')) && folderAllow) c = 'area';
      else if (hasGlob && globRe(a).test(ap)) c = 'area';
      else if (!hasGlob && !isDir && folderAllow && a.startsWith(ap)) c = 'file';
      if (c === 'file') return 'file';
      if (c) best = c;
    }
  }
  return best;
}
const allowToPaths = allow => uniq((allow || []).map(a => normPath(a).replace(/\*.*$/, m => '')).filter(Boolean));
let lastRetrievalStats = null;
export const lastStats = () => lastRetrievalStats;

export function retrieveForTask(root, opts = {}) {
  const t0 = Date.now();
  try {
    const L = libCfg(opts.cfg), home = opts.home || LC_HOME;
    const lib = loadLib(root, home);
    const act = lib.active();
    if (!act.length) return { text: '', ids: [], stats: { candidates: 0 } };
    const allowPaths = allowToPaths(opts.allow);
    const profile = opts.profile || (act.some(r => r.shelf === 'global') ? repoProfile(root) : null);
    const kind = opts.kind || null;
    const cands = [];
    for (const r of act) {
      if (!scopeOk(r, profile, kind)) continue;
      if (r.shelf === 'global') cands.push({ r, cls: 'global', f: 1 });
      else { const c = areaClass(r, allowPaths); if (c) cands.push({ r, cls: c === 'file' ? 'repoFile' : c === 'area' ? 'repoArea' : 'repoGeneral', f: L.factors[c] }); }
    }
    // staleness (repo rules only; refs checked once per wave/30 min)
    const stat = { candidates: cands.length, stale: 0 };
    const rcands = cands.filter(c => c.r.shelf === 'repo' && c.r.refs?.length);
    if (rcands.length) {
      const key = String(opts.wave || '') + '|' + Math.floor(Date.now() / (30 * 60000));
      const cf = path.join(repoDir(root), 'stale-cache.json');
      let cache = readJson(cf, null); if (!cache || cache.key !== key) cache = { key, syms: {} };
      const need = uniq(rcands.flatMap(c => c.r.refs.filter(x => refKind(x) === 'symbol' && !(x in cache.syms))));
      if (need.length) {
        if (opts.exists) for (const s of need) cache.syms[s] = !!opts.exists(s, 'symbol'); else { const m = symbolsExist(root, need); for (const s of need) cache.syms[s] = !!m.get(s); }
        try { atomicWrite(cf, JSON.stringify(cache)); } catch {}
      }
      const stale = new Set();
      for (const c of rcands) for (const x of c.r.refs) { const k = refKind(x); const ex = k === 'path' ? (opts.exists ? !!opts.exists(x, 'path') : fs.existsSync(path.join(root, x.replace(/\/$/, '')))) : cache.syms[x] !== false; if (!ex) { stale.add(c.r.id); break; } }
      if (stale.size) {
        stat.stale = stale.size;
        for (let i = cands.length - 1; i >= 0; i--) if (stale.has(cands[i].r.id)) cands.splice(i, 1);
        try { withLib(root, home, l => { for (const id of stale) { const r = l.get(id); if (r) addFlag(r, 'stale', 'refs no longer exist'); } }); } catch {}
      }
    }
    const query = `${opts.brief || ''} ${(opts.allow || []).map(a => normPath(a).replace(/[/._-]+/g, ' ')).join(' ')}`;
    const docs = cands.map(c => ({ id: c.r.id, f: [{ text: c.r.when, w: 2 }, { text: c.r.rule, w: 1 }] }));
    const bm = bm25(docs, query);
    // topic tree: rank topic nodes (path words + description) against the task; rules in the best topics are boosted
    // and become eligible even without shared words (a general rule rarely repeats a concrete brief's vocabulary)
    const topTopics = new Map();
    for (const shelf of ['global', 'repo']) {
      const tps = Object.entries(lib.topics?.[shelf] || {});
      if (!tps.length) continue;
      const ts = bm25(tps.map(([p, d]) => ({ id: p, f: [{ text: p.replace(/[/-]+/g, ' '), w: 2 }, { text: d, w: 1 }] })), query);
      const best = tps.map(([p]) => [p, ts.get(p) || 0]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, L.topicTop);
      const max = best[0]?.[1] || 1;
      // a matching node also lifts its ancestors (x topicAncestorDecay per level), so general rules filed higher up the
      // tree are found for any matching descendant topic
      for (const [p, v] of best) {
        const parts = p.split('/');
        for (let d = parts.length; d >= 1; d--) {
          const key = shelf + ':' + parts.slice(0, d).join('/'), val = (v / max) * L.topicAncestorDecay ** (parts.length - d);
          if (val > (topTopics.get(key) || 0)) topTopics.set(key, val);
        }
      }
    }
    for (const c of cands) {
      c.bm = bm.get(c.r.id) || 0;
      const tv = c.r.topic ? (topTopics.get(c.r.shelf + ':' + c.r.topic) || 0) : 0;
      c.topic = tv;
      c.score = c.bm * c.f + L.topicWeight * tv + L.mWeight * usefulness(c.r.ev, L.prior);
    }
    // file-class rules are relevant by area alone; the rest need a text match or a matching topic
    const elig = cands.filter(c => c.cls === 'repoFile' || c.bm > 0 || c.topic > 0);
    const byCls = cls => elig.filter(c => c.cls === cls).sort((a, b) => b.score - a.score);
    const picked = [];
    const fill = {};
    for (const [cls, q] of [['repoFile', L.quotas.repoFile], ['repoArea', L.quotas.repoArea], ['repoGeneral', L.quotas.repoGeneral], ['global', L.quotas.global]]) { const take = byCls(cls).slice(0, q); fill[cls] = `${take.length}/${q}`; picked.push(...take); }
    const explore = elig.filter(c => !picked.includes(c) && c.r.ev.shown < 3).sort((a, b) => b.score - a.score)[0];
    if (explore && L.quotas.explore > 0) { explore.explore = true; picked.push(explore); fill.explore = '1/1'; } else fill.explore = '0/1';
    // character budget: drop the lowest-ranked that do not fit
    const line = c => c.r.rule + (c.r.example ? ` (e.g. ${c.r.example})` : '');
    const keep = new Set(); let used = 0;
    for (const c of [...picked].sort((a, b) => b.score - a.score)) { const n = line(c).length + 6; if (used + n > L.maxPromptChars) continue; used += n; keep.add(c); }
    const order = { repoFile: 0, repoArea: 1, repoGeneral: 2, global: 3 };
    const final = picked.filter(c => keep.has(c)).sort((a, b) => order[a.cls] - order[b.cls] || b.score - a.score);
    const text = final.map((c, i) => `${i + 1}. ${line(c)}`).join('\n');
    const out = { text: opts.cite ? text : text, ids: final.map(c => c.r.id), stats: { ...stat, eligible: elig.length, fill, chars: text.length, ms: Date.now() - t0 } };
    lastRetrievalStats = out.stats;
    return out;
  } catch (e) { return { text: '', ids: [], error: String(e && e.message || e) }; }
}
// "RULES USED: 1, 3" or ids -> library ids (invalid ignored)
export function parseCitations(answer, ids) {
  const m = /RULES USED\s*:\s*([^\n]*)/i.exec(String(answer || ''));
  if (!m) return [];
  const out = [];
  for (const t of m[1].split(/[\s,;]+/)) { const n = /^\d+$/.test(t) ? ids[+t - 1] : ids.find(i => i === t.replace(/[^\w-]/g, '')); if (n && !out.includes(n)) out.push(n); }
  return out;
}
export const libraryHeader = (cite = false) => '## Rules from earlier work (numbered; follow them unless the task says otherwise)' + (cite ? '\nEnd your answer with a line `RULES USED: <numbers>` listing the rules you followed.' : '');
