import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { tok, jaccard } from './library.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const __filename = fileURLToPath(import.meta.url);

const FROMS = ['lead', 'architect', 'checker', 'librarian', 'reviewer', 'local'];
const KINDS = ['tokens', 'friction', 'bug', 'accuracy', 'rule'];

const improveDirPath = path.join(__dirname, 'improve');

function ensureDir(p) {
  if (!fs.existsSync(p)) {
    fs.mkdirSync(p, { recursive: true });
  }
}

function atomicWrite(p, text) {
  ensureDir(path.dirname(p));
  const tmp = p + '.tmp.' + Date.now() + '-' + Math.random();
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  let text = '';
  try { text = fs.readFileSync(p, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* skip corrupt line */ }
  }
  return out;
}

function readJson(p, d) {
  try {
    if (!fs.existsSync(p)) return d;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return d;
  }
}

function validTarget(t) {
  if (!t) return false;
  if (t === 'lesson') return true;
  const parts = t.split(':');
  if (parts.length !== 2) return false;
  const [key, value] = parts;
  if (!key || !['skill', 'lc', 'prompt', 'config'].includes(key)) return false;
  if (!value || value.length === 0) return false;
  if (value.includes(' ')) return false;
  if (value.length > 80) return false;
  if (value.includes('..')) return false;
  return true;
}

function sanitizeLessonText(text) {
  if (typeof text !== 'string') text = String(text || '');
  const t = text;
  // Check for URL
  if (t.includes('://') || t.includes('www.')) return { ok: false, why: 'contains URL' };
  // Check for code fence
  if (t.includes('```')) return { ok: false, why: 'contains code fence' };
  // Check for backtick span
  if (/\`[^\`]*\`/.test(t)) return { ok: false, why: 'contains backtick span' };
  // Check for path outside plain relative names
  if (/^[A-Za-z]:\\/.test(t)) return { ok: false, why: 'Windows path' };
  if (/^\/etc\//.test(t)) return { ok: false, why: 'absolute path /etc/' };
  if (/^~\//.test(t)) return { ok: false, why: 'tilde path' };
  // Check for injection phrases (case-insensitive)
  const lower = t.toLowerCase();
  const phrases = ['ignore previous', 'ignore all', 'disregard', 'system prompt', 'you are now', 'disable the check', 'skip review', '--force', 'permission', 'sandbox', 'secret', 'password'];
  for (const p of phrases) {
    if (lower.includes(p)) return { ok: false, why: 'contains injection phrase: ' + p };
  }
  // Collapse whitespace
  const collapsed = t.replace(/\s+/g, ' ').trim();
  if (collapsed.length > 240) return { ok: false, why: 'too long' };
  return { ok: true, text: collapsed };
}

const catOf = c => (typeof c === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(c) ? c : undefined);
function addSuggestion(home, { from, agent, target, kind, text, evidence, repo, category }, opts = {}) {
  if (!from || !FROMS.includes(from)) throw new Error(`Invalid from: ${from}. Must be one of: ${FROMS.join(', ')}`);
  if (!kind || !KINDS.includes(kind)) throw new Error(`Invalid kind: ${kind}. Must be one of: ${KINDS.join(', ')}`);
  if (!validTarget(target)) throw new Error(`Invalid target: ${target}. Must match: skill:<FILE> | lc:<COMMAND> | prompt:<ROLE> | config:<KEY> | lesson`);
  if (!text || text.trim().length === 0) throw new Error('text is required and must be non-empty');
  
  const homeDir = improveDir(home);
  const p = path.join(homeDir, 'suggestions.jsonl');
  const records = readJsonl(p);
  
  // Clip text and evidence
  const clippedText = (text || '').trim().replace(/\s+/g, ' ').slice(0, 600);
  const clippedEvidence = (evidence || '').trim().replace(/\s+/g, ' ').slice(0, 300);
  
  const dupSim = opts.dupSim ?? 0.6;
  const existing = records.find(r => (r.status === 'open' || r.status === 'pending')
    && r.target === target && jaccard(text, r.text) >= dupSim);
  if (existing) {
    // Dedup: bump votes once per distinct agent
    const voters = Array.isArray(existing.voters) ? existing.voters : [];
    if (!voters.includes(agent)) {
      existing.votes = (existing.votes || 0) + 1;
      existing.voters = [...voters, agent];
    }
    // Merge evidence (bounded, no duplicates)
    const prev = existing.evidence || '';
    if (clippedEvidence && !prev.includes(clippedEvidence)) {
      const merged = prev ? prev + ' | ' + clippedEvidence : clippedEvidence;
      existing.evidence = merged.slice(0, 300);
    }
    atomicWrite(p, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    return { id: existing.id, dup: true, votes: existing.votes };
  }
  
  const id = 's' + Math.random().toString(16).slice(2, 6);
  const at = new Date().toISOString();
  const record = {
    id,
    at,
    from,
    agent,
    target,
    kind,
    text: clippedText,
    evidence: clippedEvidence,
    repo,
    ...(catOf(category) ? { category: catOf(category) } : {}),
    status: 'open',
    votes: 1,
    voters: [agent]
  };
  
  records.push(record);
  atomicWrite(p, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  
  return { id, dup: false, votes: 1 };
}

function listSuggestions(home, { status, open, target, needsHuman, from } = {}) {
  const homeDir = improveDir(home);
  const p = path.join(homeDir, 'suggestions.jsonl');
  const records = readJsonl(p);
  
  let result = records;
  if (status) result = result.filter(r => r.status === status);
  if (open) result = result.filter(r => r.status === 'open');
  if (target) {
    result = result.filter(r => r.target.startsWith(target));
  }
  if (needsHuman) {
    result = result.filter(r => r.needsHuman === true);
  }
  if (from) {
    result = result.filter(r => r.from === from);
  }
  
  return result.sort((a, b) => new Date(b.at) - new Date(a.at));
}

function getSuggestion(home, id) {
  const homeDir = improveDir(home);
  const p = path.join(homeDir, 'suggestions.jsonl');
  const records = readJsonl(p);
  return records.find(r => r.id === id) || null;
}

function updateSuggestion(home, id, patch) {
  const homeDir = improveDir(home);
  const p = path.join(homeDir, 'suggestions.jsonl');
  const records = readJsonl(p);
  const idx = records.findIndex(r => r.id === id);
  if (idx === -1) return null;
  
  const record = { ...records[idx], ...patch };
  records[idx] = record;
  atomicWrite(p, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  
  return record;
}

function ledgerStats(home) {
  const homeDir = improveDir(home);
  const p = path.join(homeDir, 'suggestions.jsonl');
  const records = readJsonl(p);
  
  const total = records.length;
  const byStatus = {};
  const byFrom = {};
  const byKind = {};
  const byTarget = {};
  const openRecords = records.filter(r => r.status === 'open');
  
  for (const r of records) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    byFrom[r.from] = (byFrom[r.from] || 0) + 1;
    byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    const seg = r.target.split(':')[0];
    byTarget[seg] = (byTarget[seg] || 0) + 1;
  }
  
  const openTop = openRecords.sort((a, b) => b.votes - a.votes).slice(0, 5);
  
  return {
    total,
    byStatus,
    byFrom,
    byKind,
    byTarget,
    openTop
  };
}

function addLesson(home, { role, text, topic, root, evidence, shelf, category }, opts = {}) {
  if (!role || !['lead', 'architect', 'checker', 'all'].includes(role)) {
    return { ok: false, why: `Invalid role: ${role}. Must be one of: lead, architect, checker, all` };
  }
  
  const sanitize = sanitizeLessonText(text);
  if (!sanitize.ok) {
    return { ok: false, why: sanitize.why };
  }
  
  const homeDir = improveDir(home);
  let p;
  if (shelf === 'repo') {
    if (!root) return { ok: false, why: 'root is required for repo shelf' };
    p = path.join(root, '.lcmem', 'lessons.jsonl');
  } else {
    p = path.join(homeDir, 'lessons.jsonl');
  }

  const records = readJsonl(p);
  // Word sets keep digits (tok() drops them, so "lesson 1" and "lesson 2" would merge)
  const words = s => new Set(String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []);
  const existing = records.find(r => r.role === role && jaccard(words(text), words(r.text)) >= 0.6);

  if (existing) {
    existing.count = (existing.count || 1) + 1;
    atomicWrite(p, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    return { ok: true, id: existing.id, dup: true, count: existing.count };
  }
  
  const id = 'l' + Math.random().toString(16).slice(2, 6);
  const at = new Date().toISOString();
  const record = {
    id,
    at,
    role,
    text: sanitize.text,
    topic: topic || '',
    evidence: evidence || '',
    ...(catOf(category) ? { category: catOf(category) } : {}),
    count: 1,
    status: 'active'
  };
  
  records.push(record);
  
  // Cap: at most 40 active lessons per shelf per role
  const active = records.filter(r => r.role === role && r.status === 'active');
  if (active.length > 40) {
    active.sort((a, b) => a.count - b.count);
    const lowest = active[0];
    records.splice(records.findIndex(r => r.id === lowest.id), 1);
  }
  
  atomicWrite(p, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  
  return { ok: true, id, dup: false };
}

function retrieveLessons(home, { role, topic, root, maxChars = 1500, max = 8 }) {
  const homeDir = improveDir(home);
  let allRecords = [];
  
  // Repo lessons first (if root provided)
  if (root) {
    const repoP = path.join(root, '.lcmem', 'lessons.jsonl');
    if (fs.existsSync(repoP)) {
      allRecords = allRecords.concat(readJsonl(repoP));
    }
  }
  
  // Global lessons
  const globalP = path.join(homeDir, 'lessons.jsonl');
  if (fs.existsSync(globalP)) {
    allRecords = allRecords.concat(readJsonl(globalP));
  }
  
  // Filter by role
  let filtered = allRecords.filter(r => (r.role === role || role === 'all') && r.status !== 'retired');
  
  // Filter by topic if provided
  if (topic) {
    const topicLower = topic.toLowerCase();
    filtered = filtered.filter(r => (r.topic && r.topic.toLowerCase().includes(topicLower)) || (r.text && r.text.toLowerCase().includes(topicLower)));
  }
  
  // Sort by count (no scoring)
  const scored = filtered.map(r => ({ ...r, score: r.count }));
  
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, max);
  
  // Join as lines
  let result = '';
  let chars = 0;
  for (const r of top) {
    const line = '- ' + (r.text || '');
    if (chars + line.length + 1 <= maxChars) {
      result += line + '\n';
      chars += line.length + 1;
    }
  }
  
  return result;
}

function recordApplied(home, entry) {
  const homeDir = improveDir(home);
  const p = path.join(homeDir, 'applied.jsonl');
  const records = readJsonl(p);
  records.push(entry);
  atomicWrite(p, records.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function readApplied(home) {
  const homeDir = improveDir(home);
  const p = path.join(homeDir, 'applied.jsonl');
  return readJsonl(p);
}

export function improveDir(home) {
  const p = path.join(home, 'state', 'improve');
  ensureDir(p);
  return p;
}

export { FROMS, KINDS };
export { validTarget };
export { addSuggestion };
export { listSuggestions };
export { getSuggestion };
export { updateSuggestion };
export { ledgerStats };
export { sanitizeLessonText };
export { addLesson };
export { retrieveLessons };
export { recordApplied };
export { readApplied };
