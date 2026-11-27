// Read existing records only. Queue observations identify wave directories without
// walking project trees or opening archived conversations.
import fs from 'node:fs/promises';
import path from 'node:path';
import { globalDir, repoDir } from './library.mjs';
import { effStatus } from './waitstate.mjs';
import { openAlerts } from './monitor.mjs';

const MAX_WAVES = 12;
const MAX_RESULTS = 100;
const MAX_FILE = 8 * 1024 * 1024;

async function readSmall(file, limit = MAX_FILE) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('record exceeds display limit');
  return fs.readFile(file, 'utf8');
}

async function rows(file) {
  try {
    return (await readSmall(file)).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  } catch (err) {
    return err.code === 'ENOENT' ? [] : null;
  }
}

async function rules(dir) {
  const all = await rows(path.join(dir, 'rules.jsonl'));
  if (!all) return null;
  const records = all.filter(r => r?.id);
  return {
    count: records.length,
    active: records.filter(r => r.status === 'active').length,
    refined: records.filter(r => r.revisions > 0).length,
    revisions: records.reduce((n, r) => n + (Number.isInteger(r.revisions) ? r.revisions : 0), 0),
  };
}

async function reviewNotes(home) {
  const records = await rows(path.join(home, 'state', 'improve', 'suggestions.jsonl'));
  if (!records) return null;
  return records.filter(r => r?.from === 'checker' && r.agent?.startsWith('improve-analyst-') && typeof r.text === 'string')
    .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 3)
    .map(r => ({ at: r.at, kind: r.kind, text: r.text.slice(0, 320) }));
}

export function rememberWaves(waves, entries, root) {
  const scratch = path.join(root, '.lc');
  for (const e of entries) {
    if (!e.dir || !path.isAbsolute(e.dir)) continue;
    const dir = /^\.v[345]$/.test(path.basename(e.dir)) ? path.dirname(e.dir) : e.dir;
    const rel = path.relative(scratch, dir);
    if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) continue;
    waves.delete(dir);
    waves.add(dir);
  }
  while (waves.size > MAX_WAVES) waves.delete(waves.values().next().value);
}

async function resultFiles(dir) {
  try {
    const files = await fs.readdir(dir, { withFileTypes: true });
    const out = [];
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.result.json')) continue;
      const file = path.join(dir, f.name);
      try {
        const stat = await fs.stat(file);
        out.push({ file, time: stat.mtimeMs, size: stat.size });
      } catch { /* A lead may clean up as we read. */ }
    }
    return out;
  } catch { return []; }
}

export async function qualitySnapshot(waves, cache) {
  const all = (await Promise.all([...waves].map(resultFiles))).flat();
  const recent = all.sort((a, b) => b.time - a.time).slice(0, MAX_RESULTS);
  const keep = new Set(recent.map(r => r.file));
  for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key);
  const counts = { observed: 0, applied: 0, escalated: 0, noOp: 0, checkerFixed: 0, reviewed: 0, acceptedUnchanged: 0, unreadable: 0 };
  for (const { file, time, size } of recent) {
    let record = cache.get(file);
    if (!record || time !== record.time || size !== record.size) {
      try {
        if (size > MAX_FILE) throw new Error('too large');
        const r = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!r?.status) throw new Error('incomplete');
        const h = r.v5?.haiku;
        record = { time, size, reviewed: !!h?.group && ['PASS', 'FIXED', 'ESCALATE'].includes(h.verdict),
          acceptedUnchanged: h?.verdict === 'PASS' && h.edited === false && r.status === 'OK', status: effStatus(r), applied: r.applied === true, fixed: r.v5?.haiku?.verdict === 'FIXED' };
        cache.set(file, record);
      } catch { counts.unreadable++; continue; }
    }
    counts.observed++;
    if (record.applied) counts.applied++;
    if (record.status === 'ESCALATE') counts.escalated++;
    if (record.status === 'NOOP') counts.noOp++;
    if (record.fixed) counts.checkerFixed++;
    if (record.reviewed) {
      counts.reviewed++;
      if (record.acceptedUnchanged) counts.acceptedUnchanged++;
    }
  }
  return counts;
}

// Cache only the small displayed summaries. A quiet shelf or review log can stay
// unchanged for hours while the dashboard remains visible.
export function createRecordReader() {
  const saved = new Map();
  async function changed(file, summarize) {
    let stamp;
    try {
      const stat = await fs.stat(file);
      stamp = stat.size + ':' + stat.mtimeMs;
    } catch { stamp = 'missing'; }
    const previous = saved.get(file);
    if (previous?.stamp === stamp) return previous.value;
    const value = await summarize();
    saved.set(file, { stamp, value });
    return value;
  }
  return async (home, root, waves, resultCache) => {
    const shelf = dir => changed(path.join(dir, 'rules.jsonl'), () => rules(dir));
    const [quality, globalRules, projectRules, reviews, alerts] = await Promise.all([
      qualitySnapshot(waves, resultCache), shelf(globalDir(home)), shelf(repoDir(root)),
      changed(path.join(home, 'state', 'improve', 'suggestions.jsonl'), () => reviewNotes(home)),
      changed(path.join(home, 'state', 'monitor', 'alerts.jsonl'), () => openAlerts(home).slice(-5).reverse()
        .map(a => ({ severity: a.sev, title: String(a.title || '').slice(0, 200), at: a.ts }))),
    ]);
    return { quality, globalRules, projectRules, reviews, alerts };
  };
}
