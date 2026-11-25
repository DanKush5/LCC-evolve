// Explore v2 helpers (repo-agnostic, pure): language-aware symbol parsing (TS/JS, Python, Go, Rust, Java/C#, C/C++), find_symbol /
// read_symbol, section search (BM25 over label + description + identifiers), comment-style aware #region markers, and the stable
// prompt-part order. No imports from lc.mjs (lc.mjs imports this).
import fs from 'node:fs';

// ---------- languages and comment styles ----------
const EXT = {
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js', vue: 'js', svelte: 'js',
  py: 'py', pyw: 'py',
  go: 'go', rs: 'rs',
  java: 'java', cs: 'java', kt: 'java', scala: 'java', swift: 'java', php: 'java', dart: 'java',
  c: 'c', h: 'c', cc: 'c', cpp: 'c', cxx: 'c', hpp: 'c', hh: 'c', hxx: 'c', ino: 'c', m: 'c', mm: 'c',
};
export const langOf = rel => EXT[(/\.([A-Za-z0-9]+)$/.exec(String(rel)) || [])[1]?.toLowerCase()] || '';
const STYLE_EXT = {
  '#': 'py pyw rb sh bash zsh yml yaml toml r pl pm ps1 psm1 cfg ini conf mk cmake tcl nim ex exs',
  '--': 'sql lua hs elm adb ads vhd',
  html: 'html htm xml md markdown svg xhtml vue svelte xaml',
  css: 'css scss less',
};
const STYLE_OF = {};
for (const [st, exts] of Object.entries(STYLE_EXT)) for (const e of exts.split(' ')) STYLE_OF[e] = st;
// Comment style of a file's language. Default `//`.
export function commentStyle(rel) {
  const e = (/\.([A-Za-z0-9]+)$/.exec(String(rel)) || [])[1]?.toLowerCase() || '';
  const s = STYLE_OF[e] || '//';
  return s === '#' ? { open: '#', close: '' } : s === '--' ? { open: '--', close: '' } : s === 'html' ? { open: '<!--', close: '-->' } : s === 'css' ? { open: '/*', close: '*/' } : { open: '//', close: '' };
}
export const regionMarker = (rel, label, desc, indent = '') => { const c = commentStyle(rel); return `${indent}${c.open} #region ${label}${desc ? ': ' + desc : ''}${c.close ? ' ' + c.close : ''}`; };
export const endRegionMarker = (rel, indent = '') => { const c = commentStyle(rel); return `${indent}${c.open} #endregion${c.close ? ' ' + c.close : ''}`; };
// Region marker lines in any supported comment style: // /* {/* # -- <!--
export const REGION_RE = /^\s*(?:\/\/|\{?\/\*|#|--|<!--)\s*#region\b\s*(.*?)\s*(?:\*\/\}?|-->)?\s*$/;
export const ENDREGION_RE = /^\s*(?:\/\/|\{?\/\*|#|--|<!--)\s*#endregion\b/;
export const MARKER_LINE_RE = /^\s*(?:\/\/|\{?\/\*|#|--|<!--)\s*#(?:end)?region\b.*$/;

// ---------- symbols ----------
const KW = /^(if|for|while|switch|catch|return|else|new|do|try|throw|case|await|yield|delete|typeof|sizeof|using|lock|foreach|elif|except|with|assert|print|until|unless|goto|break|continue)$/;
const MODS = '(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|synchronized|sealed|partial|readonly|extern|unsafe|new|default|native|open|data|inline|suspend|fun|func|export|declare|const|constexpr|extern|virtual|friend|explicit|operator)\\s+)*';
const RULES = {
  js: [
    ['function', /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/],
    ['class', /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([\w$]+)/],
    ['type', /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type|enum|namespace)\s+([\w$]+)/],
    ['const', /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::\s*[^=]+)?=>/],
    ['const', /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/],
    ['const', /^export\s+(?:const|let|var)\s+([\w$]+)/],
    ['method', /^\s{2,8}(?:(?:public|private|protected|static|async|get|set|readonly|override)\s+)*(?:\*\s*)?(?!if\b|for\b|while\b|switch\b|catch\b|return\b|function\b|else\b|await\b|new\b)([\w$]+)\s*(?:<[^>]*>)?\s*\([^)]*\)?\s*(?::\s*[^{=]+)?\{\s*$/],
  ],
  py: [
    ['function', /^\s*(?:async\s+)?def\s+(\w+)/],
    ['class', /^\s*class\s+(\w+)/],
  ],
  go: [
    ['function', /^func\s+(?:\([^)]*\)\s*)?(\w+)/],
    ['type', /^\s*type\s+(\w+)/],
    ['const', /^(?:const|var)\s+(\w+)\s/],
  ],
  rs: [
    ['function', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/],
    ['type', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union|type|mod)\s+(\w+)/],
    ['impl', /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[\w:<>,\s&']+\s+for\s+)?([\w:]+)/],
    ['const', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?(\w+)\s*:/],
  ],
  java: [
    ['class', new RegExp(`^\\s*${MODS}(?:class|interface|enum|record|struct|trait|object)\\s+(\\w+)`)],
    ['function', /^\s*(?:(?:public|private|protected|internal|static|final|abstract|override|open|suspend)\s+)*(?:fun|func|function)\s+(?:<[^>]*>\s*)?(?:[\w.<>?]+\.)?(\w+)\s*\(/],
    ['method', new RegExp(`^\\s{0,8}${MODS}(?:<[^>]*>\\s*)?[\\w][\\w<>\\[\\],.?]*(?:\\s*\\?)?\\s+(\\w+)\\s*(?:<[^>]*>)?\\s*\\([^;]*$`)],
  ],
  c: [
    ['type', /^\s*(?:typedef\s+)?(?:struct|class|enum|union|namespace)\s+(\w+)/],
    ['macro', /^\s*#\s*define\s+(\w+)/],
    ['function', /^(?!\s*(?:return|else|if|for|while|switch|typedef|using|template\s*$))[A-Za-z_][\w\s*&:<>,~]*?[\s*&:](~?\w+)\s*\([^;]*$/],
  ],
};
const SECTION_COMMENT = /^\s*(?:\/\/|#)\s*(?:={3,}|-{3,}|[A-Z][A-Z0-9 &/-]{6,}$)/;

function bodyEnd(lines, i, lang) {
  const n = lines.length;
  if (lang === 'py') {
    const ind = /^\s*/.exec(lines[i])[0].length;
    let paren = 0, last = i;
    for (let k = i; k < n; k++) {
      const l = lines[k];
      if (k > i && l.trim() && paren <= 0 && /^\s*/.exec(l)[0].length <= ind && !/^\s*[)\]}]/.test(l)) break;
      if (l.trim()) last = k;
      for (const ch of l.replace(/#.*$/, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')) { if ('([{'.includes(ch)) paren++; else if (')]}'.includes(ch)) paren--; }
      if (k - i > 3000) break;
    }
    return last;
  }
  let depthP = 0, depthB = 0, seenBody = false, mode = '';
  const lim = Math.min(n, i + 3000);
  for (let k = i; k < lim; k++) {
    const l = lines[k];
    for (let x = 0; x < l.length; x++) {
      const c = l[x], d = l[x + 1];
      if (mode === 'block') { if (c === '*' && d === '/') { mode = ''; x++; } continue; }
      if (mode === 'tpl') { if (c === '\\') { x++; continue; } if (c === '`') mode = ''; continue; }
      if (c === '/' && d === '/') break;
      if (c === '#' && (lang === 'c' ? false : false)) break;
      if (c === '/' && d === '*') { mode = 'block'; x++; continue; }
      if (c === '"' || c === "'") {
        if (c === "'" && (lang === 'rs' || lang === 'go') && !(l[x + 2] === "'" || (l[x + 1] === '\\' && l[x + 3] === "'"))) continue; // rust lifetime
        let y = x + 1; while (y < l.length && l[y] !== c) { if (l[y] === '\\') y++; y++; } x = y; continue;
      }
      if (c === '`') { mode = 'tpl'; continue; }
      if (c === '(' || c === '[') depthP++;
      else if (c === ')' || c === ']') depthP = Math.max(0, depthP - 1);
      else if (c === '{') { if (depthP === 0 || seenBody) { seenBody = true; depthB++; } else depthB++; }
      else if (c === '}') { depthB--; if (seenBody && depthB <= 0) return k; }
      else if (c === ';' && depthP === 0 && depthB === 0 && !seenBody) return k;
    }
    if (!seenBody && k - i > 40) return i; // no body or terminator nearby (statement without semicolon)
  }
  return seenBody ? lim - 1 : i;
}
// One-line signature: the declaration up to its body, whitespace collapsed, truncated.
function signature(lines, i, end, max = 150) {
  let s = '';
  for (let k = i; k <= Math.min(end, i + 4); k++) {
    s += (s ? ' ' : '') + lines[k].trim();
    if (/[{;]\s*$/.test(lines[k]) || /:\s*$/.test(lines[k]) && langGuessPy(lines[i])) break;
    if (/\)\s*(:\s*[^({]+)?\s*(=>|\{)/.test(s)) break;
  }
  s = s.replace(/\s+/g, ' ').replace(/\s*\{\s*$/, '').replace(/\s*\{\s*(?:[^}]*)\}?\s*$/, m => m.length > 40 ? '' : m);
  return s.length > max ? s.slice(0, max - 3) + '...' : s;
}
const langGuessPy = l => /^\s*(?:async\s+)?(?:def|class)\s/.test(l);

const symCache = new Map(); // key -> { sig: mtime+size, syms }
// Symbols of a text: [{ name, kind, line, end, sig, depth }] (1-based lines), sorted by line.
export function symbolsOf(text, rel) {
  const lang = langOf(rel);
  if (!lang) return [];
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const rules = RULES[lang], out = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (lang !== 'py') { // skip lines inside /* */ comments
      if (inBlock) { if (l.includes('*/')) inBlock = false; continue; }
      const t = l.trim();
      if (t.startsWith('/*') && !t.includes('*/')) { inBlock = true; continue; }
      if (t.startsWith('//') || t.startsWith('*')) { if (lang !== 'js' || !SECTION_COMMENT.test(l)) continue; }
    } else if (/^\s*#/.test(l) && !SECTION_COMMENT.test(l)) continue;
    if (!l.trim()) continue;
    let hit = null;
    for (const [kind, re] of rules) {
      const m = re.exec(l);
      if (m && m[1] && (!KW.test(m[1]) || !(kind === 'method' || (kind === 'function' && lang === 'c')))) { hit = { kind, name: m[1] }; break; }
    }
    if (!hit) {
      if (SECTION_COMMENT.test(l) && (lang === 'js' || lang === 'py')) out.push({ name: l.replace(/^\s*(?:\/\/|#)\s*[=-]*\s*/, '').replace(/[=-]+\s*$/, '').trim() || 'section', kind: 'section', line: i + 1, end: i + 1, sig: l.trim().slice(0, 100), depth: 0 });
      continue;
    }
    if (hit.kind === 'method' && lang === 'java' && /=|\breturn\b|->/.test(l.split('(')[0])) continue;
    const indent = /^\s*/.exec(l)[0].length;
    const end = hit.kind === 'macro' ? i : bodyEnd(lines, i, lang);
    out.push({ name: hit.name, kind: hit.kind, line: i + 1, end: end + 1, sig: signature(lines, i, end), depth: 0, indent });
  }
  // depth: nesting by containment (a method inside a class)
  const stack = [];
  for (const s of out) {
    while (stack.length && stack[stack.length - 1].end < s.line) stack.pop();
    s.depth = s.kind === 'section' ? 0 : stack.length;
    s.parent = stack.length ? stack[stack.length - 1].name : '';
    if (s.kind !== 'section' && s.end > s.line) stack.push(s);
  }
  return out;
}
export function symbolsCached(abs, rel, text) {
  let st; try { st = fs.statSync(abs); } catch { return symbolsOf(text, rel); }
  const k = abs, sig = st.mtimeMs + ':' + st.size;
  const c = symCache.get(k);
  if (c && c.sig === sig) return c.syms;
  const syms = symbolsOf(text, rel);
  if (symCache.size > 4000) symCache.clear();
  symCache.set(k, { sig, syms });
  return syms;
}
// Outline lines with signatures: `  LINE-END: signature` (methods indented under their class). null when the language is unknown / nothing found.
export function outlineSigs(text, rel, max = 500) {
  const syms = symbolsOf(text, rel);
  if (!syms.length) return null;
  const out = [];
  for (const s of syms) {
    if (out.length >= max) { out.push(`... (outline capped at ${max} entries)`); break; }
    const range = s.end > s.line ? `${s.line}-${s.end}` : `${s.line}`;
    out.push(`${range.padStart(11)}: ${'  '.repeat(Math.min(s.depth, 3))}${s.sig}`);
  }
  return out;
}
const lc = s => String(s).toLowerCase();
// Match symbols by name: exact, then case-insensitive, then prefix, then substring. `Class.method` limits to that parent.
export function matchSymbols(syms, name) {
  let n = String(name || '').trim(), parent = '';
  const dot = /^(.+?)(?:\.|::|#)([\w$~]+)$/.exec(n);
  if (dot) { parent = dot[1]; n = dot[2]; }
  const pool = syms.filter(s => s.kind !== 'section' && (!parent || lc(s.parent) === lc(parent)));
  for (const f of [s => s.name === n, s => lc(s.name) === lc(n), s => lc(s.name).startsWith(lc(n)), s => lc(s.name).includes(lc(n))]) {
    const m = pool.filter(f);
    if (m.length) return m;
  }
  return [];
}
// find_symbol: definitions of `name` in all indexed source files. files: [{ rel, abs, text() }] provided lazily.
export function findSymbol(files, name, o = {}) {
  const max = o.max || 30, needle = lc(String(name).split(/\.|::|#/).pop());
  const hits = [];
  for (const f of files) {
    if (!langOf(f.rel)) continue;
    let text;
    try { text = f.text(); } catch { continue; }
    if (text === null || !lc(text).includes(needle)) continue;
    const syms = symbolsCached(f.abs, f.rel, text);
    for (const s of matchSymbols(syms, name)) hits.push({ rel: f.rel, ...s, exact: s.name === needle || lc(s.name) === needle });
  }
  hits.sort((a, b) => (b.exact - a.exact) || a.rel.localeCompare(b.rel) || a.line - b.line);
  return { hits: hits.slice(0, max), total: hits.length };
}
export const formatSymbolHit = h => `${h.rel}:${h.line}${h.end > h.line ? '-' + h.end : ''}  ${h.kind}  ${h.sig}`;

// ---------- sections as search (BM25) ----------
const STOP = new Set('the a an of to in and or for is are be with this that it as by on at from if then else new return const let var function class import export default true false null undefined void string number boolean any'.split(' '));
export function tokenize(s) {
  const out = [];
  for (const w of String(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 2 && !STOP.has(w)) out.push(w);
  return out;
}
export function topIdentifiers(text, k = 12) {
  const f = new Map();
  for (const m of String(text).matchAll(/[A-Za-z_$][\w$]{3,}/g)) {
    for (const t of tokenize(m[0])) f.set(t, (f.get(t) || 0) + 1);
  }
  return [...f].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, k).map(x => x[0]);
}
// sections: [{ rel, name, desc, start, end, ids: string[] }] -> ranked by BM25 (label x3, description x2, identifiers x1)
export function rankSections(sections, query, { top = 8 } = {}) {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !sections.length) return [];
  const docs = sections.map(s => {
    const tf = new Map(); let len = 0;
    const add = (txt, w) => { for (const t of tokenize(txt)) { tf.set(t, (tf.get(t) || 0) + w); len += w; } };
    add(s.name, 3); add(s.desc || '', 2); add((s.ids || []).join(' '), 1); add(s.rel, 1);
    return { s, tf, len };
  });
  const N = docs.length, avg = docs.reduce((a, d) => a + d.len, 0) / N || 1;
  const df = new Map();
  for (const t of q) df.set(t, docs.filter(d => d.tf.has(t)).length);
  const k1 = 1.2, b = 0.75;
  const scored = docs.map(d => {
    let sc = 0;
    for (const t of q) {
      const f = d.tf.get(t) || 0; if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      sc += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / avg));
    }
    return { ...d.s, score: sc };
  }).filter(x => x.score > 0);
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel) || a.start - b.start);
  return scored.slice(0, top);
}
export const formatSectionHit = h => `${h.rel}#${h.name}  lines ${h.start}-${h.end}${h.desc ? '  ' + h.desc : ''}`;

// ---------- python-style insertion points for the sectioner (JS/C-like files use lc's brace scanner) ----------
export function insertionPointsIndent(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n'), n = lines.length;
  const pts = new Array(n + 2);
  let triple = '', paren = 0;
  pts[1] = { ok: true, brace: 0 };
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    // state at the START of line i+2 (i.e. before the next line) is computed from this line's content
    let s = l;
    if (triple) { const k = s.indexOf(triple); if (k < 0) { pts[i + 2] = { ok: false, brace: 0 }; continue; } s = s.slice(k + 3); triple = ''; }
    s = s.replace(/(""".*?"""|'''.*?''')/g, '');
    const t = /("""|''')/.exec(s); if (t) { triple = t[1]; s = s.slice(0, t.index); }
    s = s.replace(/#.*$/, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '');
    for (const ch of s) { if ('([{'.includes(ch)) paren++; else if (')]}'.includes(ch)) paren = Math.max(0, paren - 1); }
    const next = lines[i + 1];
    // a boundary is OK before a top-level (indent 0) non-blank, non-continuation line, outside strings and brackets
    pts[i + 2] = { ok: !triple && paren === 0 && (next === undefined || (next.trim() !== '' && !/^\s/.test(next) && !/^\s*[)\]}]|^(else|elif|except|finally)\b/.test(next))), brace: 0 };
  }
  return pts;
}

// ---------- stable prompt order ----------
// system prompt -> repo knowledge -> library/memory rules -> brief (+ task-specific context). Pure helper used by runTaskInner.
export function orderUserParts({ knowledge = '', rules = '', body = '' }) { return (knowledge || '') + (rules || '') + body; }
