// sumladder.mjs — deterministic T1/T2 ladder: file classes, sections, skeletons, anchors and per-section decisions.
// Pure functions, no I/O at import. Imports indexes from ./summaries.mjs and symbolsOf from ./explore2.mjs.
// Convention: every {start,end} line range is 1-based and INCLUSIVE (same as symbolsOf, regions, mdSections).
import crypto from 'node:crypto';
import path from 'node:path';
import { indexOf, regions, mdSections, exportsOf, blobSha, est } from './summaries.mjs';
import { symbolsOf } from './explore2.mjs';

export const LADDER = { t2MinLines:300, t2MinBytes:12288, docMinLines:200, secMin:150, secMax:400, gistWords:40, noteWords:120, fileCapTok:1500, noneMinLines:60, noneMinBytes:2048 };

const norm = s => String(s).replace(/\r\n/g, '\n');
const rel2 = p => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
const extOf = rel => { const m = /\.([A-Za-z0-9]+)$/.exec(String(rel)); return m ? m[1].toLowerCase() : ''; };
const baseOf = rel => path.posix.basename(rel2(rel));
const lineCount = t => norm(t).split('\n').length;
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const JSX_RE = /<[A-Za-z][\w.$-]*(?::[\w.$-]+)?(?:\s|\/|>|$)/;
const hasJsx = t => {
  const s = String(t);
  return JSX_RE.test(s) && /<[A-Z][\w.$-]*\s*(?:\/|>|$)/.test(s) || /<[A-Za-z][\w.$-]*\s*>[^<]*<[A-Za-z]/.test(s);
};

export function fileType(rel, text = '') {
  const r = rel2(rel);
  const t = norm(text);
  const base = baseOf(r);
  const ext = extOf(base);
  if (/^app\.tsx$/i.test(base) || /#region\b/.test(t)) return 'app-region';
  if ((ext === 'tsx' || ext === 'jsx') && hasJsx(t)) return 'react-component';
  if (/^tools\/sims\//.test(r)) return 'sim-test';
  if (['ts', 'js', 'mjs', 'cjs', 'tsx'].includes(ext)) return 'ts-module';
  if (ext === 'md') return 'markdown';
  if (['json', 'yaml', 'yml', 'csv', 'toml'].includes(ext)) return 'data';
  return 'other';
}

export function ladderClass(rel, text, bytes) {
  const r = rel2(rel);
  const t = norm(text);
  const base = baseOf(r);
  const ftype = fileType(rel, t);
  const isNone = /\.(lock|map|min\.[a-z0-9]+|generated\.)/i.test(base) || /^package-lock\.json$/i.test(base) || /\.(png|jpe?g|gif|webp|ico|bmp|mp3|ogg|wav|flac|mp4|webm|wasm|dll|dylib|so|exe|node|tgz|gz|zip|7z|pyc|ttf|otf|woff2?|gguf|pdf|bin)$/i.test(r);
  if (isNone) return { tier: 'none', reason: 'ignored', ftype };
  const nlines = lineCount(t);
  if (nlines < LADDER.noneMinLines || (bytes != null && bytes < LADDER.noneMinBytes)) return { tier: 'tiny', reason: 'tiny', ftype };
  if (/^architect/i.test(base) || /^manager[-_ ]?state/i.test(base) || /^resume/i.test(base) || /^steering/i.test(base) || /^waves/i.test(base) || /^batch/i.test(base)) return { tier: 'state-file', reason: 'state-file', ftype };
  if (/^decisions/i.test(base) || /^agents\.md$/i.test(base) || /^handoff/i.test(base) || /(^|_)registry(\.|$)/i.test(base) || /(^|_)log(\.|$)/i.test(base)) return { tier: 'index-only', reason: 'index-only', ftype };
  if (ftype === 'data') return { tier: 'keys-only', reason: 'keys-only', ftype };
  if (/\.(test\.|_test\.|spec\.)|(^|\/)(test|tests)(\/|$)/i.test(r)) return { tier: 'tests', reason: 'tests', ftype };
  const big = ftype === 'markdown' ? nlines >= LADDER.docMinLines : (nlines >= LADDER.t2MinLines || (bytes != null && bytes >= LADDER.t2MinBytes));
  if (big) return { tier: 't2', reason: 't2', ftype };
  return { tier: 't1', reason: 't1', ftype };
}

export function sectionSha(text) {
  return crypto.createHash('sha1').update(norm(text).replace(/\s+/g, ' ').trim()).digest('hex');
}

function uniqNames(names) {
  const seen = new Set(), out = [];
  for (const b of names) { let u = b, n = 2; while (seen.has(u)) u = `${b}~${n++}`; seen.add(u); out.push(u); }
  return out;
}

function symbolParams(sig) {
  if (!sig) return null;
  const m = /\(([^)]*)\)/.exec(sig); // signature may start with export/function/const, so take the first parens
  if (!m) return null;
  return m[1].trim() ? m[1].split(',').map(s => s.trim()).filter(Boolean).length : 0;
}

// Import statements with a relative specifier: [{spec, names}], merged per specifier.
function importsOf(text) {
  const by = new Map();
  for (const m of norm(text).matchAll(/^\s*import\s+(?:([^'"]*?)\s*from\s*)?['"]([^'"]+)['"]/gm)) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    if (!by.has(spec)) by.set(spec, new Set());
    const names = m[1] ? m[1].replace(/[{}]/g, ' ').split(',').map(s => s.trim().replace(/^\*\s*as\s+/, '').split(/\s+as\s+/).pop().trim()).filter(Boolean) : [];
    for (const n of names) by.get(spec).add(n);
  }
  return [...by].map(([spec, set]) => ({ spec, names: [...set] }));
}

// Splits [a,b] (inclusive) into n = ceil(len/secMax) near-equal chunks, so each is <= secMax and,
// for ranges longer than secMax, >= secMin. Ranges shorter than secMax stay one chunk. Contiguous, no overlap.
function pushChunks(raw, name, kind, a, b) {
  const len = b - a + 1;
  const n = Math.max(1, Math.ceil(len / LADDER.secMax));
  for (let i = 0; i < n; i++) {
    const start = a + Math.round((len * i) / n);
    const end = i === n - 1 ? b : a + Math.round((len * (i + 1)) / n) - 1;
    raw.push({ name, kind, start, end });
  }
}

export function sectionsOf(text, rel) {
  const r = rel2(rel);
  const t = norm(text);
  const L = t.split('\n');
  const N = L.length;
  const topSyms = symbolsOf(t, r).filter(s => s.depth === 0 && s.kind !== 'section');

  let raw = [];
  if (/#region\b/.test(t)) {
    // each region runs to the line before the next region (first from line 1, last to EOF): no gaps, no overlap.
    const regs = regions(t).filter(x => x.depth === 0);
    regs.forEach((x, i) => {
      const a = i === 0 ? 1 : x.start;
      const b = i + 1 < regs.length ? regs[i + 1].start - 1 : N;
      pushChunks(raw, x.name, 'region', a, b);
    });
  }
  if (!raw.length && extOf(r) === 'md') {
    // h1/h2 headings always; h3 only when its parent h2 is longer than secMax. Non-overlapping, each runs to the next kept heading.
    const kept = [];
    let h2 = null;
    for (const h of mdSections(t)) {
      if (h.depth === 1) h2 = h;
      const longParent = h.depth === 2 && h2 && h2.end - h2.start + 1 > LADDER.secMax;
      if (h.depth <= 1 || longParent) kept.push(h);
    }
    kept.forEach((h, i) => raw.push({ name: h.name, kind: 'heading', start: h.start, end: i + 1 < kept.length ? kept[i + 1].start - 1 : N }));
  }
  if (!raw.length && topSyms.length) {
    // greedy line chunks; each is named after the first top-level symbol that starts inside it
    pushChunks(raw, baseOf(r), 'symbols', 1, N);
    for (const c of raw) {
      const first = topSyms.find(s => s.line >= c.start && s.line <= c.end);
      if (first) c.name = first.name;
    }
  }
  if (!raw.length) pushChunks(raw, baseOf(r), 'file', 1, N);

  const names = uniqNames(raw.map(x => x.name));
  const fileImports = importsOf(t);
  return raw.map((x, i) => {
    const body = L.slice(x.start - 1, x.end).join('\n');
    const symbols = topSyms.filter(s => s.line >= x.start && s.line <= x.end).map(s => ({
      name: s.name, kind: s.kind, line: s.line, exported: /^\s*export\b/.test(L[s.line - 1] || ''), params: symbolParams(s.sig)
    }));
    const imports = fileImports.filter(f => f.names.some(n => new RegExp('\\b' + escRe(n) + '\\b').test(body))).map(f => f.spec).slice(0, 8);
    return { name: names[i], kind: x.kind, start: x.start, end: x.end, sha: sectionSha(body), symbols, imports };
  });
}

export function skeleton(text, rel, bytes) {
  const r = rel2(rel);
  const t = norm(text);
  return {
    path: r,
    ftype: fileType(r, t),
    lines: lineCount(t),
    bytes: bytes != null ? bytes : Buffer.byteLength(t, 'utf8'),
    exports: exportsOf(t, r).slice(0, 12),
    imports: importsOf(t).slice(0, 8),
    sections: sectionsOf(t, r)
  };
}

export function renderHeader(sk, { sections = false } = {}) {
  const out = [`${sk.path} (${sk.ftype}, ${sk.lines} lines, ${sk.bytes} bytes)`];
  if (sk.exports.length) out.push(`exports: ${sk.exports.join(', ')}`);
  if (sk.imports.length) out.push(`imports: ${sk.imports.map(i => `${i.spec} (${i.names.join(', ')})`).join('; ')}`);
  if (sections) for (const s of sk.sections) out.push(`  ${s.name}  ${sk.path}:${s.start}-${s.end}`);
  return out;
}

// {fn:x} / {sym:x} resolve to a top-level symbol, {sec:x} to a section name. Unknown tokens are removed and reported in `bad`.
export function expandAnchors(prose, sk) {
  const bad = [];
  const text = String(prose).replace(/\{(fn|sym|sec):([^}]+)\}/g, (m, kind, name) => {
    const n = name.trim();
    if (kind === 'sec') {
      const s = sk.sections.find(x => x.name === n);
      if (s) return `${n} (${sk.path}:${s.start})`;
    } else {
      for (const s of sk.sections) {
        const sym = s.symbols.find(x => x.name === n);
        if (sym) return `${n} (${sk.path}:${sym.line})`;
      }
    }
    bad.push(m);
    return '';
  });
  return { text, bad };
}

export function gistDecision({ fileLines, changedLines, exportsChanged }) {
  return changedLines >= 0.15 * fileLines || changedLines >= 40 || exportsChanged ? 'regen' : 'keep';
}

export function sectionDecision({ secLines, changedLines, refines, shaSame }) {
  if (shaSame) return 'reuse';
  if (changedLines < 0.2 * secLines && changedLines < 30 && refines < 3) return 'refine';
  return 'regen';
}

// Takes the count of commits touching the file in the last 10 (or the list of them).
export function churnHeld(commitsTouchingOfLast10) {
  const n = Array.isArray(commitsTouchingOfLast10) ? commitsTouchingOfLast10.length : Number(commitsTouchingOfLast10);
  return n >= 3;
}

export function staleLabel({ kind, sha7, lines, anchor, agent }) {
  if (kind === 'gist') return `gist from ${sha7}, ${lines} lines changed`;
  if (kind === 'sec') return `stale: section changed, read ${anchor}`;
  if (kind === 'claim') return `pointer: claimed by ${agent}`;
  return 'fresh';
}
