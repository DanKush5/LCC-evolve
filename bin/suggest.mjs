// "Did you mean" helpers for error messages. Read-only lookups: nothing here executes or writes anything.
import path from 'node:path';

export function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// Candidates ranked by: substring match, same basename (paths), then edit distance. Returns up to `max` strings.
export function didYouMean(input, candidates, { max = 3, paths = false } = {}) {
  const n = String(input || '').toLowerCase().split('\\').join('/');
  if (!n) return [];
  const base = s => s.split('/').pop();
  const scored = [];
  for (const c of candidates || []) {
    const x = String(c).toLowerCase().split('\\').join('/');
    let s;
    if (x === n) s = 0;
    else if (paths && base(x) === base(n)) s = 1;
    else if (x.includes(n) || n.includes(x)) s = 2;
    else {
      const d = paths ? Math.min(lev(base(n), base(x)), lev(n, x)) : lev(n, x);
      const lim = Math.max(2, Math.ceil((paths ? base(n) : n).length * 0.45));
      if (d > lim) continue;
      s = 3 + d;
    }
    scored.push([c, s]);
  }
  return scored.sort((a, b) => a[1] - b[1]).slice(0, max).map(x => x[0]);
}

// Nearest repo files to relPath, using a file index (array/Set of repo-relative paths, see lc's buildFileIndex).
export function pathSuggest(fileIndex, relPath, max = 3) {
  return didYouMean(String(relPath).split('\\').join('/'), [...(fileIndex || [])], { max, paths: true });
}

// " (did you mean `a`, `b`?)" or '' when nothing is close.
export const hint = (input, candidates, opts) => { const r = didYouMean(input, candidates, opts); return r.length ? ` (did you mean ${r.map(x => '`' + x + '`').join(', ')}?)` : ''; };

// Best fuzzy line of `text` for `needle` (token overlap, then edit distance on a prefix). '' when text empty.
export function closestLine(text, needle, width = 120) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const toks = s => new Set(String(s).toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2));
  const nt = toks(needle);
  let best = lines[0], bs = -1;
  for (const l of lines) {
    const lt = toks(l); let hit = 0; for (const t of nt) if (lt.has(t)) hit++;
    const score = nt.size ? hit / nt.size : 0;
    const s = score - Math.min(l.length, 400) / 100000;
    if (s > bs) { bs = s; best = l; }
  }
  return best.length > width ? best.slice(0, width - 3) + '...' : best;
}
