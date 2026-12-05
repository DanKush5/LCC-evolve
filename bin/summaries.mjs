// Background summaries, phase 1 (brief 303, DRAFT-AND-COMPACTION.md section 1): an ORIENTATION layer, never a fact source.
//   lc sum <path>            L0 one-liner + deterministic section index of one file (dir -> map)
//   lc sum --map <dir>       one line per eligible file under a dir (L0, else deterministic L0)
//   lc sum --pack <brief.md> start-up pack: pointers + L0 + section index of the files a brief names, plus importers; <= 2,000 tok
// Everything behind summaries.enabled=false: when off, no model call, no enqueue, no cache read; deterministic indexes only.
// Store: <repo>/.lc/brief-cache/sum/ (rec/<git blob sha>.json, index.json, queue.json, stats.json). Anchors (names), never line numbers, in stored text.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { REGION_RE, ENDREGION_RE, symbolsOf, langOf } from './explore2.mjs';

export const PROMPT_VERSION = 'l0-v1';
export const DEFAULTS = {
  enabled: false,
  ignore: ['App.before-fire.tsx', 'tools/llm-qa/runtime/**'],
  maxFill: 4, kvHeadroomPct: 30, callTimeoutS: 90, ctxTokens: 8000, dailySlotHours: 2, debounceMin: 10, packBudget: 2000, claimTtlMin: 120,
};
export const sumOpts = cfg => ({ ...DEFAULTS, ...((cfg && cfg.summaries) || {}) });
export const est = s => Math.ceil(String(s).length / 4);
const norm = s => String(s).replace(/\r\n/g, '\n');
const rel2 = p => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

// ---------- store ----------
export const sumDir = root => path.join(root, '.lc', 'brief-cache', 'sum');
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
export function writeJ(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = f + '.' + process.pid + '.tmp'; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); }
export const blobSha = buf => { const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)); return crypto.createHash('sha1').update('blob ' + b.length + '\0').update(b).digest('hex'); }; // = git hash-object of the working-tree bytes
export const readIndex = root => readJ(path.join(sumDir(root), 'index.json'), {});
export const readRec = (root, blob) => readJ(path.join(sumDir(root), 'rec', blob + '.json'), null);
export function putRec(root, rel, rec) {
  writeJ(path.join(sumDir(root), 'rec', rec.blobSha + '.json'), rec);
  const ix = readIndex(root); ix[rel] = { blobSha: rec.blobSha, at: rec.createdAt, src: rec.src }; writeJ(path.join(sumDir(root), 'index.json'), ix);
}
export function sizeBytes(root) { let n = 0; const walk = d => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else n += fs.statSync(p).size; } } catch {} }; walk(sumDir(root)); return n; }

// ---------- eligibility (BACKGROUND-SUMMARIES section 1, first match wins) ----------
const BIN_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|mp3|ogg|wav|flac|mp4|webm|wasm|dll|dylib|so|exe|node|tgz|gz|zip|7z|pyc|ttf|otf|woff2?|gguf|pdf|bin)$/i;
const GEN_PATH = /(^|\/)(node_modules|dist|build|\.git|\.lc|\.lcmem|state)\//;
const GEN_FILE = /(\.map$|\.min\.[a-z]+$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|\.generated\.)/i;
const SECRET_PATH = /(^|\/)(\.release-secrets[^/]*|\.env[^/]*|[^/]*\.(pem|key|pfx|p12|jks|keystore|asc)|id_(rsa|ed25519)[^/]*|credentials[^/]*\.json|secrets?\/|[^/]*signing[^/]*\.(json|txt))$/i;
export const SECRET_CONTENT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}|\bsk-[A-Za-z0-9]{24,}|(?:api[_-]?key|secret|password|token)["']?\s*[:=]\s*["'][A-Za-z0-9+/_\-]{20,}["']/i;
const globRe = g => new RegExp('^' + String(g).split('**').map(p => p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*') + '$');
const OWN_DIRS = /^(systems|ui|render|tools|bin|test|dev-notes)\//;
// Path-only part (cheap, no read): { ok, cls, reason }.
export function eligiblePath(rel, o = DEFAULTS) {
  rel = rel2(rel);
  if (BIN_EXT.test(rel)) return { ok: false, reason: 'binary extension' };
  if (GEN_PATH.test(rel) || GEN_FILE.test(rel) || (/\.d\.ts$/.test(rel) && !OWN_DIRS.test(rel))) return { ok: false, reason: 'generated/vendored' };
  for (const g of o.ignore || []) if (globRe(g.replace(/^\.\//, '')).test(rel) || (!g.includes('/') && path.posix.basename(rel) === g)) return { ok: false, reason: 'summaries.ignore' };
  if (SECRET_PATH.test(rel)) return { ok: false, reason: 'secret path' };
  return { ok: true };
}
const DATA_LINE = /^\s*[\[\]{}(),;]*\s*(?:["'\w$.-]+\s*:\s*)?(?:-?[\d.]+|"[^"]*"|'[^']*'|true|false|null|\[.*\]|\{.*\})?\s*[,;]?\s*$/;
const CODE_KW = /\b(function|return|import|export|class|if|for|while|=>|const|let|var|async|await|interface|type)\b/;
export function dataShare(text) {
  const L = norm(text).split('\n').filter(l => l.trim()); if (!L.length) return 0;
  let d = 0; for (const l of L) if (!CODE_KW.test(l) && (DATA_LINE.test(l) || /^\s*\[?\s*(?:["'][^"']*["']|-?[\d.]+)\s*(?:,\s*(?:["'][^"']*["']|-?[\d.]+|\w+))+/.test(l))) d++;
  return d / L.length;
}
// Content part: cls = 'code' | 'doc' | 'config' (json/yaml) | 'tiny' | 'data'. ok:false when nothing may be summarised at all.
export function eligible(rel, buf, o = DEFAULTS) {
  const p = eligiblePath(rel, o); if (!p.ok) return p;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  if (b.subarray(0, 8192).includes(0)) return { ok: false, reason: 'binary (NUL)' };
  const text = norm(b.toString('utf8'));
  if (SECRET_CONTENT.test(text)) return { ok: false, reason: 'secret pattern in content' };
  const lines = text.replace(/\n$/, '').split('\n').length, mean = text.length / Math.max(1, lines);
  if (mean > 300) return { ok: false, reason: 'minified/long lines' };
  if (b.length > 2048 && zlib.gzipSync(b).length / b.length > 0.8) return { ok: false, reason: 'high-entropy (gzip ratio > 0.8)' };
  const ext = (/\.([A-Za-z0-9]+)$/.exec(rel) || [])[1]?.toLowerCase() || '';
  const isDoc = /^(md|txt|rst)$/.test(ext);
  if (b.length < 2048 || lines < 60) return { ok: true, cls: 'tiny', det: true, reason: 'tiny: deterministic L0 only', lines, text };
  if (/^(json|csv|tsv|ya?ml)$/.test(ext) || (!isDoc && dataShare(text) > 0.7)) return { ok: true, cls: 'data', det: true, reason: 'data table: deterministic schema L0', lines, text };
  return { ok: true, cls: isDoc ? 'doc' : 'code', det: false, lines, text };
}

// ---------- deterministic indexes ----------
// Entries: { name, kind, start, end, depth, desc }. Names are the anchors; line numbers are resolved from the current file at serve time.
export function mdSections(text) {
  const L = norm(text).replace(/\n$/, '').split('\n'), hs = []; let fence = false;
  L.forEach((l, i) => { if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return; } if (fence) return; const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(l); if (m) hs.push({ lvl: m[1].length, name: m[2].replace(/[`*]/g, '').trim(), start: i + 1 }); });
  return hs.map((h, k) => { let end = L.length; for (let j = k + 1; j < hs.length; j++) if (hs[j].lvl <= h.lvl) { end = hs[j].start - 1; break; } return { name: h.name, kind: 'heading', start: h.start, end, depth: h.lvl - 1, desc: '' }; });
}
// Same rule as lc.mjs regionsOf (the `lc sections` data): `// #region label: description` ... `// #endregion`, nestable.
export function regions(text) {
  const L = norm(text).replace(/\n$/, '').split('\n'), out = [], st = [];
  L.forEach((l, i) => {
    const m = REGION_RE.exec(l);
    if (m) { const full = m[1].trim(), k = full.indexOf(':'); st.push({ name: (k > 0 ? full.slice(0, k) : full).trim() || `region@${i + 1}`, desc: k > 0 ? full.slice(k + 1).trim() : '', start: i + 1, depth: st.length }); return; }
    if (ENDREGION_RE.test(l) && st.length) { const r = st.pop(); out.push({ name: r.name, kind: 'region', start: r.start, end: i + 1, depth: r.depth, desc: r.desc }); }
  });
  for (const r of st) out.push({ name: r.name, kind: 'region', start: r.start, end: L.length, depth: r.depth, desc: r.desc });
  return out.sort((a, b) => a.start - b.start);
}
export function jsonKeys(text) {
  let o; try { o = JSON.parse(text); } catch { return []; }
  if (!o || typeof o !== 'object') return [];
  const L = norm(text).split('\n');
  return Object.keys(o).slice(0, 60).map(k => { const i = L.findIndex(l => l.includes(JSON.stringify(k) + ':')); const v = o[k]; return { name: k, kind: Array.isArray(v) ? `array[${v.length}]` : typeof v === 'object' && v ? `object{${Object.keys(v).length}}` : typeof v, start: i + 1 || 1, end: i + 1 || 1, depth: 0, desc: '' }; });
}
export function indexOf(text, rel) {
  if (/\.md$/i.test(rel)) return mdSections(text);
  if (/\.json$/i.test(rel)) return jsonKeys(text);
  const rg = regions(text);
  if (rg.length) return rg;
  return symbolsOf(text, rel).filter(s => s.kind !== 'section' && s.depth === 0).map(s => ({ name: s.name, kind: s.kind, start: s.line, end: s.end, depth: 0, desc: '' }));
}
export function renderIndex(entries, max = 40) {
  const rows = entries.slice(0, max).map(e => `${'  '.repeat(Math.min(e.depth, 2))}${e.name}${e.kind && !/^(heading|region)$/.test(e.kind) ? ' (' + e.kind + ')' : ''}  L${e.start}${e.end > e.start ? '-' + e.end : ''}${e.desc ? '  ' + e.desc.slice(0, 80) : ''}`);
  if (entries.length > max) rows.push(`... ${entries.length - max} more (lc sum <path> --all)`);
  return rows;
}
export function exportsOf(text, rel) {
  const names = new Set();
  for (const m of norm(text).matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of norm(text).matchAll(/^\s*export\s*\{([^}]*)\}/gm)) for (const n of m[1].split(',')) { const x = n.trim().split(/\s+as\s+/).pop(); if (x) names.add(x); }
  for (const m of norm(text).matchAll(/^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gm)) names.add(m[1]);
  if (!names.size && /\.(py|rb|go|rs|java|c|cpp|cs)$/i.test(rel)) for (const s of symbolsOf(text, rel).filter(s => s.kind !== 'section' && s.depth === 0).slice(0, 12)) names.add(s.name);
  return [...names];
}
// First doc comment / heading / lead sentence, cleaned.
function leadLine(text, rel) {
  const L = norm(text).split('\n');
  if (/\.md$/i.test(rel)) {
    const h = L.find(l => /^#\s+/.test(l)); const t = h ? h.replace(/^#\s+/, '').trim() : '';
    const p = L.find((l, i) => l.trim() && !/^[#>|\-*`]/.test(l.trim()) && (!h || i > L.indexOf(h)));
    return [t, p ? p.trim().replace(/[*`_]/g, '').split(/(?<=[.!?])\s/)[0] : ''].filter(Boolean).join(': ');
  }
  let i = 0; while (i < L.length && (/^#!/.test(L[i]) || /^\s*['"]use strict['"];?\s*$/.test(L[i]) || !L[i].trim())) i++;
  const c = []; for (; i < L.length; i++) { const m = /^\s*(?:\/\/+|\/\*+|\*+\/?|#+|--)\s?(.*?)\s*(?:\*\/)?$/.exec(L[i]); if (!m || /#region|lint|@ts-|prettier|istanbul|copyright|license|^\s*$/i.test(m[1])) { if (c.length) break; if (m) continue; break; } c.push(m[1]); if (c.join(' ').length > 160) break; }
  return c.join(' ').replace(/\s+/g, ' ').trim();
}
export function detL0(text, rel, max = 140) {
  const ex = exportsOf(text, rel), lead = leadLine(text, rel);
  let s = lead;
  if (/\.json$/i.test(rel)) { const k = jsonKeys(text); s = `JSON, keys: ${k.slice(0, 8).map(x => x.name).join(', ')}${k.length > 8 ? ', +' + (k.length - 8) : ''}`; }
  else if (ex.length) s = (s ? (s.length > 90 ? s.slice(0, 90).replace(/\s+\S*$/, '') + '…' : s) : '') + (s ? ' | ' : '') + 'exports ' + ex.slice(0, 6).join(', ') + (ex.length > 6 ? ' +' + (ex.length - 6) : '');
  if (!s) s = indexOf(text, rel).slice(0, 5).map(e => e.name).join(', ') || path.posix.basename(rel);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// ---------- model L0 with a deterministic verifier ----------
const IDENT = /`([^`]+)`|\b([A-Za-z_$][\w$]*(?:[a-z][A-Z]|_)[\w$]*)\b|((?:[\w.-]+\/)+[\w.-]+|[\w-]+\.[a-z]{2,4})\b|\b(\d[\d.,]*)\b/g;
// Every identifier/path/number-like token the one-liner uses must appear in the file text or its path.
export function verifyL0(line, text, rel) {
  const bad = []; let claims = 0;
  const hay = text + '\n' + rel;
  for (const m of line.matchAll(IDENT)) { const tok = (m[1] || m[2] || m[3] || m[4] || '').trim().replace(/[.,]$/, ''); if (!tok) continue; claims++; if (!hay.includes(tok)) bad.push(tok); }
  const words = line.trim().split(/\s+/).length;
  const shape = !line.trim() ? 'empty' : /\n/.test(line.trim()) ? 'more than one line' : line.length > 160 || words > 30 ? 'too long (max 20 words)' : /^(sure|here|i |as an ai|sorry)/i.test(line.trim()) ? 'not a plain description' : '';
  return { ok: !bad.length && !shape, bad, shape, claims };
}
export async function localChat(cfg, messages, { timeoutMs, maxTokens = 80, signal } = {}) {
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), timeoutMs), onAbort = () => ac.abort(); signal?.addEventListener('abort', onAbort);
  const t0 = Date.now();
  try {
    const r = await fetch(cfg.baseUrl + '/v1/chat/completions', { method: 'POST', signal: ac.signal,
      headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: 'Bearer ' + (cfg.apiKey.token ?? cfg.apiKey) } : {}) },
      body: JSON.stringify({ model: 'local', messages, temperature: 0.2, top_p: 0.9, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false } }) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return { text: String(j.choices?.[0]?.message?.content || ''), tokens: j.usage?.total_tokens || 0, promptTokens: j.usage?.prompt_tokens || 0, ms: Date.now() - t0 };
  } finally { clearTimeout(tm); signal?.removeEventListener('abort', onAbort); }
}
function l0Input(text, rel, maxChars = 12000) {
  const L = norm(text).split('\n');
  const head = L.slice(0, 50).map(l => l.slice(0, 160)).join('\n');
  const idx = renderIndex(indexOf(text, rel), 40).join('\n'), ex = exportsOf(text, rel).slice(0, 40).join(', ');
  return `File: ${rel} (${L.length} lines)\n--- first lines ---\n${head}\n--- ${/\.md$/i.test(rel) ? 'headings' : 'sections/top-level names'} ---\n${idx}${ex ? '\n--- exports ---\n' + ex : ''}`.slice(0, maxChars);
}
const clean1 = t => String(t).split('\n').map(s => s.trim()).find(Boolean)?.replace(/^[-*>\d.\s"']+|["']$/g, '').trim() || '';
// Returns a record (never throws on model trouble: falls back to the deterministic L0). `call` is injectable for tests.
export async function genL0(cfg, root, rel, text, { call = localChat, timeoutS = 90, signal } = {}) {
  const blob = blobSha(text), base = { path: rel, blobSha: blob, level: 0, promptVersion: PROMPT_VERSION, createdAt: new Date().toISOString() };
  const sys = 'You label source files for a coding agent. Reply with ONE plain line, at most 20 words, saying what the file is for. Use only names that appear in the material. No line numbers, no quotes, no preamble.';
  const input = l0Input(text, rel);
  const msgs = [{ role: 'system', content: sys }, { role: 'user', content: input }];
  let tokens = 0, ms = 0, calls = 0, repaired = false, last = null, claims = 0, dropped = 0;
  try {
    let r = await call(cfg, msgs, { timeoutMs: timeoutS * 1000, maxTokens: 70, signal }); calls++; tokens += r.tokens || 0; ms += r.ms || 0;
    let line = clean1(r.text), v = verifyL0(line, text, rel); claims = v.claims; dropped = v.bad.length;
    if (!v.ok) {
      repaired = true;
      const why = v.bad.length ? `These names do not occur in the file: ${v.bad.join(', ')}. Remove them.` : `Problem: ${v.shape}.`;
      r = await call(cfg, [...msgs, { role: 'assistant', content: line || '(empty)' }, { role: 'user', content: `${why} Reply again with ONE line of at most 20 words.` }], { timeoutMs: timeoutS * 1000, maxTokens: 70, signal }); calls++; tokens += r.tokens || 0; ms += r.ms || 0;
      line = clean1(r.text); v = verifyL0(line, text, rel); claims += v.claims; dropped += v.bad.length;
    }
    last = v.ok ? line : null;
    return { ...base, l0: last || detL0(text, rel), src: last ? 'model' : 'det', model: cfg.model || 'local', verify: { claims, dropped, repaired, fellBack: !last }, calls, tokens, ms };
  } catch (e) { const err = new Error('model call failed: ' + (e.message || e)); err.partial = { calls, tokens, ms }; throw err; }
}

// ---------- board claims ----------
export function claimsOf(root, ttlMin = DEFAULTS.claimTtlMin, now = Date.now()) {
  const b = readJ(path.join(root, '.lc', 'workboard.json'), { claims: [] });
  return (b.claims || []).filter(c => !c.lastSeen || now - Date.parse(c.lastSeen) < ttlMin * 60000);
}
export function claimFor(claims, rel) {
  rel = rel2(rel);
  return claims.find(c => { const f = rel2(c.file || ''); return f === rel || (f.endsWith('/') && rel.startsWith(f)); }) || null;
}
const claimNote = c => `CLAIMED by ${c.agent} since ${String(c.since || '').slice(11, 16) || '?'}: summary withheld; read ${c.file}${c.region ? '#' + c.region : ''}`;

// ---------- lookup / view ----------
export function lookup(root, rel, o, text) {
  const blob = blobSha(text), cur = readRec(root, blob);
  if (cur) return { state: 'fresh', rec: cur };
  const ix = readIndex(root)[rel]; const old = ix && readRec(root, ix.blobSha);
  return old ? { state: 'stale', rec: old } : { state: 'none' };
}
export function readFileInfo(root, rel, o) {
  let buf; try { buf = fs.readFileSync(path.join(root, rel)); } catch { return { ok: false, reason: 'missing' }; }
  return { ...eligible(rel, buf, o), buf, size: buf.length };
}
// One file: { head, l0, index[] , state, claimed }. `useCache` false = deterministic only (summaries off).
export function view(root, rel, o, { useCache = true, claims = [], text: given, info } = {}) {
  rel = rel2(rel);
  const fi = info || readFileInfo(root, rel, o);
  if (!fi.ok) return { rel, skipped: fi.reason };
  const text = given ?? fi.text ?? norm(fi.buf.toString('utf8'));
  const cl = claimFor(claims, rel);
  const entries = indexOf(text, rel), det = detL0(text, rel);
  let l0 = det, state = 'det';
  if (useCache && !fi.det) { const lk = lookup(root, rel, o, text); if (lk.state !== 'none') { l0 = lk.rec.l0; state = lk.state; if (lk.state === 'stale') l0 += ` (stale: from ${lk.rec.blobSha.slice(0, 7)})`; } else state = 'none'; }
  return { rel, lines: fi.lines ?? text.replace(/\n$/, '').split('\n').length, cls: fi.cls, l0, state, claim: cl, claimText: cl ? claimNote(cl) : '', entries };
}
export function viewText(v, { all = false } = {}) {
  if (v.skipped) return `${v.rel}: no summary (${v.skipped})`;
  const out = [`${v.rel} (${v.lines} lines, ${v.cls})`];
  if (v.claim) { out.push(v.claimText); } else out.push(`L0: ${v.state === 'none' ? 'NO SUMMARY (queued P1); deterministic: ' + v.l0 : v.l0}${v.state === 'det' ? ' [deterministic]' : ''}`);
  out.push(...renderIndex(v.entries, all ? 5000 : 40).map(l => '  ' + l));
  return out.join('\n');
}

// ---------- repo files / import graph ----------
const git = (root, args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 27 }).stdout || '';
const WALK_SKIP = /^(node_modules|\.git|\.lc|\.lcmem|state|logs|models|archive|chats|runtime|secrets|library|vm|dist|build)$/;
export function trackedFiles(root) {
  const g = git(root, ['ls-files']).split('\n').filter(Boolean);
  if (g.length) return g;
  const out = []; // not a git repo: bounded walk of source-like files
  const walk = (d, rel) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { if (WALK_SKIP.test(e.name) || /^(backup|bench)/.test(e.name)) continue; if (e.isDirectory()) walk(path.join(d, e.name), rel + e.name + '/'); else out.push(rel + e.name); } };
  walk(root, ''); return out;
}
const CODE_EXT = /\.(tsx?|jsx?|mjs|cjs)$/i;
export function importGraph(root, files) {
  const set = new Set(files), importers = new Map();
  const tryRes = (from, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    for (const c of [base, ...['.ts', '.tsx', '.js', '.jsx', '.mjs'].map(e => base + e), ...['.ts', '.tsx', '.js', '.mjs'].map(e => base + '/index' + e), base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx')]) if (set.has(c)) return c;
    return null;
  };
  for (const f of files) {
    if (!CODE_EXT.test(f) || !eligiblePath(f).ok) continue;
    let t; try { const st = fs.statSync(path.join(root, f)); if (st.size > 2e6) continue; t = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    for (const m of t.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) { const r = tryRes(f, m[1]); if (r && r !== f) { if (!importers.has(r)) importers.set(r, new Set()); importers.get(r).add(f); } }
  }
  return importers;
}

// ---------- map ----------
export function mapDir(root, dir, o, { depth = 99, useCache = true, claims = [] } = {}) {
  const d = rel2(dir).replace(/\/+$/, ''), pre = d && d !== '.' ? d + '/' : '';
  const files = trackedFiles(root).filter(f => f.startsWith(pre) && f.slice(pre.length).split('/').length <= depth);
  const lines = []; let skipped = 0;
  for (const f of files) {
    if (!eligiblePath(f, o).ok) { skipped++; continue; }
    const v = view(root, f, o, { useCache, claims });
    if (v.skipped) { skipped++; continue; }
    lines.push(v.claim ? `${f}  (${v.lines} l)  ${v.claimText}` : `${f}  (${v.lines} l)  ${v.state === 'none' ? v.l0 + ' [no L0 yet]' : v.l0}`);
  }
  return { text: `${pre || './'}: ${lines.length} files${skipped ? `, ${skipped} not summarisable` : ''}\n` + lines.join('\n'), files: lines.length };
}

// ---------- pack ----------
const PATH_TOK = /(?<![\w./-])((?:[\w.@-]+\/)*[\w.@-]+\.(?:tsx?|jsx?|mjs|cjs|md|json|css|ps1|py))(?![\w])/g;
export function namedPaths(root, text, tracked) {
  const set = new Set(tracked), byBase = new Map();
  for (const f of tracked) { const b = path.posix.basename(f); if (!byBase.has(b)) byBase.set(b, []); byBase.get(b).push(f); }
  const out = [];
  for (const m of String(text).matchAll(PATH_TOK)) {
    let p = rel2(m[1]).replace(new RegExp('^.*' + path.basename(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/'), '');
    if (set.has(p)) out.push(p);
    else if (!p.includes('/') && byBase.get(p)?.length === 1) out.push(byBase.get(p)[0]);
  }
  const dirs = [...String(text).matchAll(/(?<![\w./-])((?:[\w.@-]+\/)+)(?![\w.])/g)].map(m => rel2(m[1])).filter(d => tracked.some(f => f.startsWith(d)));
  return { files: [...new Set(out)], dirs: [...new Set(dirs)] };
}
// Pack: pointers + L0 + section index, no prose content. opts: { budget, useCache, extra: [files by identifier match], maxImporters }.
// L0 search (arm B of the T4' bench): files whose model one-liner or name shares rare words with the request. Locator only.
const words = s => [...new Set(String(s).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !/^(this|that|with|from|file|files|code|into|uses|used|need|will|have|what|when|where|which|them|then|also|only|your|make|check|read|look|first)$/.test(w)))];
export function l0Search(root, request, { max = 3, exclude = [] } = {}) {
  const ix = readIndex(root), docs = [];
  for (const [p, e] of Object.entries(ix)) { const r = e.src === 'model' && readRec(root, e.blobSha); if (r) docs.push({ p, w: new Set(words(r.l0 + ' ' + p.replace(/[/.]/g, ' '))) }); }
  if (!docs.length) return [];
  const df = new Map(); for (const d of docs) for (const w of d.w) df.set(w, (df.get(w) || 0) + 1);
  const q = words(request).filter(w => df.has(w)); if (!q.length) return [];
  const sc = docs.filter(d => !exclude.includes(d.p)).map(d => { const hit = q.filter(w => d.w.has(w)); return { p: d.p, hit: hit.length, s: hit.reduce((a, w) => a + Math.log(1 + docs.length / df.get(w)), 0) }; }).filter(x => x.hit >= 2);
  return sc.sort((a, b) => b.s - a.s || a.p.localeCompare(b.p)).slice(0, max).map(x => x.p);
}
export function buildPack(root, text, o, { budget = o.packBudget, useCache = true, extra = [], l0search = false, maxImporters = 10, claims = claimsOf(root, o.claimTtlMin) } = {}) {
  const tracked = trackedFiles(root), named = namedPaths(root, text, tracked);
  const base = [...named.files, ...extra.filter(f => !named.files.includes(f))];
  const viaL0 = l0search && useCache ? l0Search(root, text.slice(0, 800), { exclude: base }) : [];
  const targets = [...base, ...viaL0].filter(f => eligiblePath(f, o).ok);
  const parts = []; const emit = (title, rows) => parts.push({ title, rows });
  const heads = [];
  for (const f of targets) {
    const v = view(root, f, o, { useCache, claims });
    heads.push({ f, v, ident: !named.files.includes(f), l0m: viaL0.includes(f) });
  }
  const g = importGraph(root, tracked);
  const imp = [];
  for (const f of targets) for (const i of [...(g.get(f) || [])].sort()) if (!targets.includes(i) && !imp.some(x => x.f === i)) imp.push({ f: i, of: f });
  const cap = (maxIdx) => {
    const lines = ['PACK (orientation only: pointers + one-liners; Read the named range before relying on anything)'];
    for (const h of heads) {
      const v = h.v;
      if (v.skipped) { lines.push(`${h.f}: no summary (${v.skipped})`); continue; }
      if (v.claim) { lines.push(`${h.f}  POINTER ${v.claimText}`); continue; }
      lines.push(`${h.f} (${v.lines} l)${h.l0m ? ' [by L0 match]' : h.ident ? ' [by identifier match]' : ''}  ${v.l0}${v.state === 'none' ? ' [no L0 yet]' : ''}`);
      if (maxIdx > 0) lines.push(...renderIndex(v.entries, maxIdx).map(l => '    ' + l));
    }
    if (named.dirs.length) lines.push('dirs named: ' + named.dirs.join(', ') + '  (lc sum --map <dir>)');
    const shown = imp.slice(0, maxImporters);
    if (shown.length) {
      lines.push('importers of the files above:');
      for (const i of shown) { const v = view(root, i.f, o, { useCache, claims }); lines.push(`  ${i.f} (imports ${i.of})  ${v.skipped ? '' : v.claim ? v.claimText : v.l0}`); }
      if (imp.length > shown.length) lines.push(`  ... ${imp.length - shown.length} more importers`);
    }
    return lines.join('\n');
  };
  let txt = '', note = '';
  for (const [mi, mx] of [[12, 10], [8, 10], [5, 6], [3, 4], [0, 3], [0, 0]]) { txt = cap(mi); if (est(txt) <= budget) { break; } }
  while (est(txt) > budget && heads.length > 1) { heads.pop(); txt = cap(0); note = `\n(pack truncated to fit ${budget} tok)`; }
  txt += note;
  return { text: txt, tokens: est(txt), files: targets, importers: imp.map(i => i.f), named };
}

// ---------- CLI ----------
export async function main(ctx) {
  const { cfg, root, flag, args } = ctx, o = sumOpts(cfg), on = !!o.enabled;
  const claims = claimsOf(root, o.claimTtlMin);
  if (flag('map')) { const r = mapDir(root, String(flag('map') === true ? (args[0] || '.') : flag('map')), o, { depth: +flag('depth') || 99, useCache: on, claims }); console.log(r.text); if (!on) console.log('(summaries.enabled=false: deterministic one-liners only)'); return 0; }
  if (flag('pack')) {
    const f = String(flag('pack')); let text = '';
    try { text = fs.readFileSync(path.resolve(f), 'utf8'); } catch { text = f === 'true' ? args.join(' ') : f; }
    let extra = [];
    const tr = trackedFiles(root);
    if (flag('ident') !== 'off' && namedPaths(root, text, tr).files.length < 3) { try { const b = await import('./broker.mjs'); extra = b.candidates(root, text.slice(0, 600), { docs: false, maxFiles: 5 }).files?.map(c => c.file || c).slice(0, 5) || []; } catch {} }
    const r = buildPack(root, text, o, { budget: +flag('budget') || o.packBudget, useCache: on && flag('l0') !== 'det', extra, l0search: on && flag('l0') !== 'det' });
    console.log(r.text); return 0;
  }
  const p = args[0];
  if (!p) { console.log('usage: lc sum <path> [--all] | lc sum --map <dir> [--depth N] | lc sum --pack <brief.md> [--budget N] [--l0 det] | lc sum status | lc sum fill [--once]\nsummaries.enabled=' + on + (on ? '' : ' (deterministic index only; the owner turns model L0 on with: lc config set summaries.enabled true)')); return 2; }
  if (p === 'status' || p === 'fill' || p === 'enqueue' || p === 'poll') { const q = await import('./sumqueue.mjs'); return q.cli(ctx, p); }
  const abs = path.resolve(p), rel = rel2(path.relative(root, abs));
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) { console.log(mapDir(root, rel, o, { useCache: on, claims }).text); return 0; }
  if (flag('detail') || flag('t1')) {
    const fi = readFileInfo(root, rel, o); if (!fi.ok) { console.log(`${rel}: no summary (${fi.reason})`); return 0; }
    const SV = await import('./sumladder-serve.mjs'), text = fi.text ?? norm(fi.buf.toString('utf8'));
    if (flag('detail')) {
      const sec = flag('detail') === true ? undefined : String(flag('detail')).replace(/^#/, '');
      const prose = flag('det') ? '' : SV.serveDetail(root, rel, text, o, { section: sec, claims });
      if (prose.includes('[fresh]')) console.log(prose); else console.log((await import('./sumladder-det.mjs')).serveDet(root, rel, text, { section: sec }));
    }
    else console.log(SV.serveT1(root, rel, text, o, { claims }).join('\n'));
    return 0;
  }
  const v = view(root, rel, o, { useCache: on, claims });
  console.log(viewText(v, { all: !!flag('all') }));
  if (on && v.state === 'none') { try { const q = await import('./sumqueue.mjs'); q.enqueue(root, rel, 1); } catch {} }
  return 0;
}
