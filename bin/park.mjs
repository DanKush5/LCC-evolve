// Park mode (low-usage bulk queue, review later): `lc run <wave> --park` marks the wave folder parked. A parked wave
// is never applied by settle (`lc run --settle`, `lc wait --settle`, `lc settle`), its Claude checker (Haiku group) pass
// is skipped, and the parking agent's claims never expire, so no other agent edits those files before the review.
// Review later at normal usage: `lc show <task>` / `lc apply <task>` one by one (apply re-plans against the current
// files and reports CONFLICT on drift), then `lc unpark <wave>`. Registry: <repo>/.lc/parked.json. Pure helpers only.
import fs from 'node:fs';
import path from 'node:path';

export const PARK_FILE = '.lc-park.json';
const regPath = root => path.join(root, '.lc', 'parked.json');
const rel = (root, dir) => path.relative(root, dir).split(path.sep).join('/') || '.';

export function isParked(dir) { return fs.existsSync(path.join(dir, PARK_FILE)); }
export function readParked(root) { try { const a = JSON.parse(fs.readFileSync(regPath(root), 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; } }
function writeParked(root, list) { fs.mkdirSync(path.dirname(regPath(root)), { recursive: true }); fs.writeFileSync(regPath(root), JSON.stringify(list, null, 2)); }

// Refuse (LLM-friendly) when the repo already holds maxWaves parked waves other than this one.
export function parkRefusal(root, dirs, maxWaves) {
  const list = readParked(root), mine = new Set(dirs.map(d => rel(root, d)));
  const others = list.filter(p => !mine.has(p.wave));
  if (others.length + mine.size <= maxWaves) return '';
  return `PARK REFUSED: ${others.length} parked wave(s) already wait for review (cap park.maxWaves ${maxWaves}): ${others.map(p => p.wave).join(', ')}.\n` +
    `  -> review the backlog first at normal usage (lc park list; lc show/apply each task; lc unpark <wave>), or run this wave without --park.`;
}

export function parkWaves(root, dirs, { agent, base, tasks = {} } = {}) {
  const list = readParked(root);
  for (const d of dirs) {
    const w = rel(root, d);
    const entry = { wave: w, agent: agent || 'main', base: base || '', at: new Date().toISOString(), tasks: tasks[d] || [] };
    if (!isParked(d)) fs.writeFileSync(path.join(d, PARK_FILE), JSON.stringify(entry, null, 2));
    if (!list.some(p => p.wave === w)) list.push(entry);
  }
  writeParked(root, list);
  return list;
}

export function unparkWave(root, dir) {
  const w = rel(root, dir);
  const list = readParked(root), hit = list.find(p => p.wave === w);
  try { fs.unlinkSync(path.join(dir, PARK_FILE)); } catch {}
  writeParked(root, list.filter(p => p.wave !== w));
  return hit || null;
}

// Board helpers (called inside coord.updateBoard): parked claims never expire.
export function pinClaims(board, agent, wave) { let n = 0; for (const c of board.claims || []) if (c.agent === agent) { c.parked = [...new Set([...(c.parked || []), wave])]; n++; } return n; }
export function unpinClaims(board, wave) { for (const c of board.claims || []) if (c.parked) { c.parked = c.parked.filter(w => w !== wave); if (!c.parked.length) delete c.parked; } }
export function claimPinned(c) { return Array.isArray(c?.parked) && c.parked.length > 0; }

export function parkListText(root) {
  const list = readParked(root);
  if (!list.length) return 'no parked waves';
  return [`${list.length} parked wave(s) wait for review (unapplied; claims pinned):`,
    ...list.map(p => `  ${p.wave}  agent ${p.agent}  base ${String(p.base).slice(0, 10) || '?'}  parked ${p.at.slice(0, 16)}  ${p.tasks.length} task(s)`),
    'review: lc digest <wave>; per task lc show <task> then lc apply <task> --agent <a> (or reject); then lc unpark <wave> --agent <a>'].join('\n');
}

// Routing warning (brief 263 #4): tests/sims usually go to the Claude checker; warn, never block.
export function routingWarning(metas, testPaths = []) {
  const hit = metas.filter(m => m.role === 'tester' || (m.allow || []).some(a => testPaths.some(p => String(a).replace(/\\/g, '/').startsWith(p))));
  if (!hit.length) return '';
  return `ROUTING: ${hit.length} task(s) write tests/sims (${hit.slice(0, 3).map(m => m.name || m.role).join(', ')}); tests/sims usually go to Claude Haiku (LEAD.md ROUTING); local tester pass rate is low`;
}
