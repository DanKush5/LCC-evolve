// Repo memory for the local workers (ACE-style: evidence -> reflected lessons -> curated delta operations).
// Lives in <repo>/.lcmem/ (git-excluded). The model never writes files: it proposes JSON operations and this
// module validates and applies them. Only .md files under playbook/, files/, recipes/ (one level), with caps.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MEM_DIR = '.lcmem';
export const MEM_DEFAULTS = { enabled: true, autoLearn: true, maxPromptChars: 4000, maxEntriesPerFile: 40, maxFiles: 60, maxEntryChars: 400 };
const PATH_RE = /^(playbook|files|recipes)\/[a-z0-9][a-z0-9._-]{0,100}\.md$/;
const LINE_RE = /^- \[(m-[0-9a-f]{6})\] (.*?)\s*<!-- h:(\d+) x:(\d+) u:(\d+)(?: src:([^ ]*))? -->\s*$/;

export const memRoot = root => path.join(root, MEM_DIR);
export const flattenPath = p => String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/[^\w.\/-]/g, '').replace(/\//g, '__').toLowerCase();
export const newId = () => 'm-' + crypto.randomBytes(3).toString('hex');
export const validPath = f => PATH_RE.test(String(f || '').toLowerCase()) && !String(f).includes('..');

export function parseFile(text) {
  const entries = [];
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = LINE_RE.exec(l);
    if (m) entries.push({ id: m[1], text: m[2], h: +m[3], x: +m[4], u: +m[5], src: m[6] || '' });
  }
  return entries;
}
export function renderFile(rel, entries) {
  const title = rel.replace(/^(playbook|files|recipes)\//, '').replace(/\.md$/, '').replace(/__/g, '/');
  const kind = rel.split('/')[0];
  const head = kind === 'files' ? `# Notes: ${title}` : kind === 'recipes' ? `# Recipe: ${title}` : `# Playbook: ${title}`;
  return [head, '', ...entries.map(e => `- [${e.id}] ${e.text} <!-- h:${e.h} x:${e.x} u:${e.u}${e.src ? ' src:' + e.src : ''} -->`), ''].join('\n');
}

export function loadAll(root) {
  const base = memRoot(root), out = new Map();
  for (const kind of ['playbook', 'files', 'recipes']) {
    const d = path.join(base, kind);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) if (f.endsWith('.md')) out.set(`${kind}/${f}`, parseFile(fs.readFileSync(path.join(d, f), 'utf8')));
  }
  return out;
}
function saveAll(root, all) {
  const base = memRoot(root);
  for (const [rel, entries] of all) {
    const f = path.join(base, rel);
    if (!entries.length) { fs.rmSync(f, { force: true }); continue; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, renderFile(rel, entries));
  }
  const lines = ['# Memory index (generated; do not edit)', '', ...[...all].filter(([, e]) => e.length).sort().map(([rel, e]) => `- ${rel}: ${e.length} entr${e.length === 1 ? 'y' : 'ies'}`), ''];
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'INDEX.md'), lines.join('\n'));
}
function logLine(root, text) {
  fs.mkdirSync(memRoot(root), { recursive: true });
  fs.appendFileSync(path.join(memRoot(root), '_log.md'), `- ${new Date().toISOString().slice(0, 16)} ${text}\n`);
}

const words = t => new Set(String(t).toLowerCase().match(/[a-z_][a-z0-9_]{3,}/g) || []);
const jaccard = (a, b) => { const A = words(a), B = words(b); let i = 0; for (const w of A) if (B.has(w)) i++; return A.size + B.size ? i / (A.size + B.size - i) : 0; };
function clean(text, max) {
  const t = String(text || '').replace(/```[\s\S]*?```/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? null : t;
}
function findId(all, id) { for (const [rel, e] of all) { const i = e.findIndex(x => x.id === id); if (i >= 0) return { rel, i }; } return null; }

// Apply curator operations. Returns { applied: [...], rejected: [{op, reason}] }. Never throws on bad input.
export function applyOps(root, ops, src, limits = {}) {
  const L = { ...MEM_DEFAULTS, ...limits };
  const all = loadAll(root);
  const applied = [], rejected = [];
  const rej = (op, reason) => rejected.push({ op: op?.op || '?', reason });
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || typeof op !== 'object') { rej(op, 'not an object'); continue; }
    if (op.op === 'add' || op.op === 'merge') {
      const rel = String(op.file || '').toLowerCase();
      if (!validPath(rel)) { rej(op, `bad file path ${op.file}`); continue; }
      const text = clean(op.text, L.maxEntryChars);
      if (!text) { rej(op, 'empty or too long text'); continue; }
      let carried = { h: 0, x: 0, u: 0 };
      if (op.op === 'merge') {
        const ids = Array.isArray(op.ids) ? op.ids : [];
        const found = ids.map(id => findId(all, id)).filter(Boolean);
        if (found.length < 2) { rej(op, 'merge needs at least two existing ids'); continue; }
        for (const id of ids) { const f = findId(all, id); if (!f) continue; const e = all.get(f.rel)[f.i]; carried = { h: carried.h + e.h, x: carried.x + e.x, u: carried.u + e.u }; all.get(f.rel).splice(f.i, 1); }
      }
      if (!all.has(rel) && [...all.values()].filter(e => e.length).length >= L.maxFiles) { rej(op, 'memory file limit reached'); continue; }
      const list = all.get(rel) || [];
      const dup = op.op === 'add' && list.find(e => jaccard(e.text, text) >= 0.8);
      if (dup) { dup.h += 1; applied.push({ op: 'vote', id: dup.id, note: 'duplicate add counted as helpful' }); all.set(rel, list); continue; }
      if (list.length >= L.maxEntriesPerFile) { rej(op, `${rel} is full (${L.maxEntriesPerFile})`); continue; }
      const e = { id: newId(), text, ...carried, src };
      list.push(e); all.set(rel, list);
      applied.push({ op: op.op, id: e.id, file: rel });
      logLine(root, `${op.op} ${e.id} ${rel}: ${text}${op.why ? ' (why: ' + clean(op.why, 300) + ')' : ''}`);
    } else if (op.op === 'update') {
      const f = findId(all, op.id);
      const text = clean(op.text, L.maxEntryChars);
      if (!f || !text) { rej(op, !f ? `unknown id ${op.id}` : 'empty or too long text'); continue; }
      all.get(f.rel)[f.i].text = text; all.get(f.rel)[f.i].src = src;
      applied.push({ op: 'update', id: op.id, file: f.rel });
      logLine(root, `update ${op.id}: ${text}`);
    } else if (op.op === 'deprecate') {
      const f = findId(all, op.id);
      if (!f) { rej(op, `unknown id ${op.id}`); continue; }
      const [e] = all.get(f.rel).splice(f.i, 1);
      applied.push({ op: 'deprecate', id: op.id, file: f.rel });
      logLine(root, `deprecate ${op.id} (${e.text})${op.why ? ' why: ' + clean(op.why, 300) : ''}`);
    } else if (op.op === 'vote') {
      const f = findId(all, op.id);
      if (!f) { rej(op, `unknown id ${op.id}`); continue; }
      const e = all.get(f.rel)[f.i];
      e.h += Math.max(0, Math.min(3, +op.helpful || 0)); e.x += Math.max(0, Math.min(3, +op.harmful || 0));
      applied.push({ op: 'vote', id: op.id });
    } else rej(op, `unknown op ${op.op}`);
  }
  prune(all, root);
  saveAll(root, all);
  return { applied, rejected };
}

// Entries that misled workers more often than they helped are removed.
function prune(all, root) {
  for (const [rel, list] of all) for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e.x >= 2 && e.x > e.h) { list.splice(i, 1); logLine(root, `pruned ${e.id} (h:${e.h} x:${e.x}) ${e.text}`); }
  }
}

// Pick the few entries relevant to one task: notes for the files it may edit, then playbook/recipe entries that
// share words with the brief (weighted by their track record), then the best general rules. Capped in size.
export function retrieve(root, { allow = [], text = '' }, maxChars = MEM_DEFAULTS.maxPromptChars) {
  const all = loadAll(root);
  if (!all.size) return { text: '', ids: [] };
  const q = words(text);
  const score = e => { let s = 0; for (const w of words(e.text)) if (q.has(w)) s++; return s ? s + Math.log1p(e.h) - e.x : 0; };
  const picked = new Map();
  const add = (rel, e, pri) => { if (!picked.has(e.id)) picked.set(e.id, { rel, e, pri }); };
  for (const a of allow) {
    const base = flattenPath(String(a).split('#')[0].replace(/\*.*$/, ''));
    for (const [rel, list] of all) if (rel.startsWith('files/') && base && rel.slice(6).startsWith(base)) for (const e of list) add(rel, e, 100 + e.h - e.x);
  }
  for (const [rel, list] of all) if (!rel.startsWith('files/')) for (const e of list) { const s = score(e); if (s > 0) add(rel, e, 10 * s); }
  for (const e of all.get('playbook/general.md') || []) add('playbook/general.md', e, 1 + e.h - e.x);
  const ranked = [...picked.values()].sort((a, b) => b.pri - a.pri);
  const groups = new Map(); let used = 0; const ids = [];
  for (const { rel, e } of ranked) {
    const line = `- ${e.text} [${e.id}]`;
    if (used + line.length + rel.length + 8 > maxChars) continue;
    if (!groups.has(rel)) { groups.set(rel, []); used += rel.length + 8; }
    groups.get(rel).push(line); used += line.length + 1; ids.push(e.id);
  }
  const out = [...groups].map(([rel, lines]) => `### ${rel.replace(/\.md$/, '')}\n${lines.join('\n')}`).join('\n');
  return { text: out, ids };
}

// Usage feedback: every task that saw an entry counts a use; a task that passed both reviews counts helpful.
export function credit(root, ids, { helpful = 0 } = {}) {
  if (!ids?.length) return;
  const all = loadAll(root);
  for (const id of ids) { const f = findId(all, id); if (f) { const e = all.get(f.rel)[f.i]; e.u += 1; e.h += helpful; } }
  saveAll(root, all);
}

export function stats(root) {
  const all = loadAll(root);
  let n = 0, h = 0, x = 0, u = 0;
  for (const list of all.values()) for (const e of list) { n++; h += e.h; x += e.x; u += e.u; }
  return { files: [...all.values()].filter(l => l.length).length, entries: n, helpful: h, harmful: x, uses: u };
}

// Pull the JSON object out of a model answer (tolerates fences or stray text around it).
export function extractOps(answer) {
  const s = String(answer || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { const j = JSON.parse(s.slice(a, b + 1)); return Array.isArray(j.ops) ? j.ops : null; } catch { return null; }
}
