// Central archive of local-model task chats (2026-11-09, owner request).
// Layout: <dir>/<repo>-<hash6>/<agent>/<session>/<wave...>/<task>.json.gz  holding { brief, result, conv }.
// <dir> defaults to <local-coder>/chats. Size cap (default 50 GB): when exceeded, whole repo folders are deleted,
// least recently updated first, until the archive is under 90% of the cap. Archiving never breaks a task: all errors are swallowed.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const GB = 1024 ** 3;
export const archiveDir = (home, cfg = {}) => path.resolve(cfg.chatArchive?.dir || path.join(home, 'chats'));
const capBytes = (cfg = {}) => (cfg.chatArchive?.capGB ?? 50) * GB;
export const repoKey = root => `${path.basename(path.resolve(root)).replace(/[^\w.-]+/g, '_')}-${crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 6)}`;

// Where a task's archive file goes. resultPath = <root>/.lc/<session>/<wave...>/<task>.result.json
export function archivePath(dir, root, agent, resultPath) {
  const rel = path.relative(path.join(root, '.lc'), resultPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  const task = parts.pop().replace(/\.result\.json$/, '');
  const safe = s => String(s).replace(/[^\w.@-]+/g, '_');
  return path.join(dir, repoKey(root), safe(agent || 'main'), ...parts.map(safe), safe(task) + '.json.gz');
}

export function archiveTask(home, cfg, resultPath, result) {
  try {
    if (cfg.chatArchive?.enabled === false || !result?.root) return null;
    const dir = archiveDir(home, cfg);
    const dest = archivePath(dir, result.root, result.agent, resultPath);
    if (!dest) return null;
    const base = resultPath.replace(/\.result\.json$/, '');
    const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
    const conv = read(base + '.conv.json');
    const rec = { archivedAt: new Date().toISOString(), repo: result.root, task: base + '.md', brief: read(base + '.md'), result, conv: conv ? JSON.parse(conv) : null };
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(rec), { level: 6 }));
    fs.renameSync(tmp, dest);
    maybeEnforceCap(dir, cfg);
    return dest;
  } catch { return null; }
}

function walkSize(d) {
  let bytes = 0, newest = 0;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) { const s = walkSize(f); bytes += s.bytes; newest = Math.max(newest, s.newest); }
    else { const st = fs.statSync(f); bytes += st.size; newest = Math.max(newest, st.mtimeMs); }
  }
  return { bytes, newest };
}

export function repoStats(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())
    .map(e => ({ repo: e.name, ...walkSize(path.join(dir, e.name)) }));
}

// Full size scan at most every 10 minutes (stamp file), or always when force.
export function maybeEnforceCap(dir, cfg = {}, force = false) {
  const stamp = path.join(dir, '.capcheck');
  try { if (!force && Date.now() - fs.statSync(stamp).mtimeMs < 10 * 60 * 1000) return []; } catch {}
  try { fs.writeFileSync(stamp, ''); } catch {}
  const cap = capBytes(cfg), repos = repoStats(dir);
  let total = repos.reduce((a, r) => a + r.bytes, 0);
  const deleted = [];
  if (total <= cap) return deleted;
  for (const r of repos.sort((a, b) => a.newest - b.newest)) {
    if (total <= cap * 0.9) break;
    fs.rmSync(path.join(dir, r.repo), { recursive: true, force: true });
    total -= r.bytes; deleted.push(r.repo);
  }
  return deleted;
}

// Backfill: archive every finished task of one repo's .lc folder.
export function importRepo(home, cfg, root) {
  let n = 0;
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (!['locks', 'changes', 'browser'].includes(e.name)) walk(f); }
      else if (e.name.endsWith('.result.json')) {
        try { const r = JSON.parse(fs.readFileSync(f, 'utf8')); if (archiveTask(home, cfg, f, { root, ...r, root })) n++; } catch {}
      }
    }
  };
  const lc = path.join(root, '.lc');
  if (fs.existsSync(lc)) walk(lc);
  return n;
}

export function readArchive(file) { return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')); }

// Compact text view of one archived chat.
export function renderChat(rec, full = false) {
  const cut = (s, n) => { s = typeof s === 'string' ? s : JSON.stringify(s); return full || s.length <= n ? s : s.slice(0, n) + ` …[+${s.length - n}]`; };
  const r = rec.result || {};
  const out = [`task ${rec.task}`, `status ${r.status || '?'} | agent ${r.agent || '?'} | role ${r.role || 'coder'} | tokens ${r.tokens ?? '?'} | ${r.seconds ? Math.round(r.seconds) + ' s' : ''} | applied ${!!r.applied}`];
  for (const m of rec.conv || []) {
    const calls = (m.tool_calls || []).map(c => `${c.function?.name}(${cut(c.function?.arguments || '', 120)})`).join(', ');
    out.push(`--- ${m.role}${calls ? ' -> ' + calls : ''}`);
    if (m.content) out.push(cut(m.content, m.role === 'tool' ? 300 : 1200));
  }
  return out.join('\n');
}
