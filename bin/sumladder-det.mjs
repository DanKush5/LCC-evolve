// sumladder-det.mjs — deterministic T2 detail view built from source only.
// Pure extraction (no model call), no writes to disk. Reuses sectionsOf, ladderClass,
// LADDER and sectionSha from ./sumladder.mjs; est from ./summaries.mjs.
import { execFileSync } from 'node:child_process';
import { sectionsOf, ladderClass, LADDER, sectionSha } from './sumladder.mjs';
import { est } from './summaries.mjs';
import { symbolsOf } from './explore2.mjs';

const norm = s => String(s).replace(/\r\n/g, '\n');
const relSlash = p => String(p).replace(/\\/g, '/');
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const R6 = 80;

// Relative imports as [{spec, names}] (same rule as sumladder's importsOf, which is not exported).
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

// ---------- detSection: one section -> detail record ----------
export function detSection(text, rel, sec, { commits = [] } = {}) {
  const lines = norm(text).split('\n');
  return {
    name: sec.name,
    anchor: `${relSlash(rel)}:${sec.start}-${sec.end}`,
    symbols: sec.symbols.map(s => {
      const raw = lines[s.line - 1] ?? '';
      return raw.trim().slice(0, 160);
    }),
    imports: sec.imports,
    docs: collectDocs(text, sec, rel),
    ids: collectIds(text, sec),
    commits: commits.slice(0, 3),
  };
}

// leading doc comment first, then // why-style comments; strip markers, collapse ws,
// <= 240 chars, no duplicates, at most 3.
const WHY_RE = /\b(?:why|because|so that|note|hack|fixme|invariant|must)\b/i;
function leadingDoc(body, isMd) {
  let i = 0, n = body.length;
  // skip blank lines, region markers and import statements (incl. multi-line) before the doc comment;
  // the first region of a file starts at line 1, so its section opens with the imports.
  let inImp = false;
  while (i < n) {
    const l = body[i];
    if (l.trim() === '' || /^\s*\/\/\s*#(end)?region\b/.test(l)) { i++; continue; }
    if (inImp) { if (/['"]\s*;?\s*$/.test(l)) inImp = false; i++; continue; }
    if (/^\s*import\b/.test(l)) { inImp = !/['"]\s*;?\s*$/.test(l); i++; continue; }
    break;
  }
  if (i >= n) return '';
  const s = body[i];
  if (/^\s*\/\*\*/.test(s)) {
    let buf = '';
    while (i < n) { buf += '\n' + body[i]; if (/\*\/\s*$/.test(body[i])) break; i++; }
    return buf.replace(/\/\*+|\*+\//g, ' ');
  }
  if (/^\s*\/\*/.test(s)) {
    let buf = '';
    while (i < n) { buf += '\n' + body[i]; if (/\*\/\s*$/.test(body[i])) break; i++; }
    return buf.replace(/\/\*+|\*+\//g, ' ');
  }
  if (/^\s*\/\//.test(s)) {
    let buf = '';
    while (i < n && /^\s*\/\//.test(body[i])) { buf += '\n' + body[i]; i++; }
    return buf;
  }
  if (isMd) {
    while (i < n && body[i].trim() === '') i++;
    while (i < n && /^\s*#+\s/.test(body[i])) i++;
    while (i < n && body[i].trim() === '') i++;
    if (i >= n) return '';
    let buf = '';
    while (i < n && body[i].trim() !== '') { buf += '\n' + body[i]; i++; }
    return buf;
  }
  return '';
}
const clean = raw => raw
  .replace(/\/\*+|\*+\//g, ' ')
  .replace(/(^|\n)\s*(\/\/|#|\*)\s?/g, '$1')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/\s{240,}/g, ' ')
  .trim().slice(0, 240);
function collectDocs(text, sec, rel = '') {
  const lines = norm(text).split('\n');
  const body = lines.slice(sec.start - 1, sec.end);
  const isMd = extMd(rel);
  const seen = new Set(), out = [];
  const lead = leadingDoc(body, isMd);
  if (lead) {
    const t = clean(lead);
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  for (const raw of body) {
    const m = /^\s*\/\//.exec(raw);
    if (!m) continue;
    const t = clean(raw);
    if (t && WHY_RE.test(t) && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out.slice(0, 3);
}
function collectIds(text, sec) {
  const blob = norm(text).split('\n').slice(sec.start - 1, sec.end).join('\n');
  const set = new Set();
  for (const m of blob.matchAll(/\bD-?\d{1,4}\b/g)) set.add(m[0]);
  for (const m of blob.matchAll(/\b[Bb]rief \d{2,4}\b/g)) set.add(m[0]);
  for (const m of blob.matchAll(/\bTask \d{1,4}\b/g)) set.add(m[0]);
  return [...set].sort().slice(0, 8);
}
function extMd(rel) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(rel));
  return m ? m[1].toLowerCase() === 'md' : false;
}

// ---------- renderDet ----------
export function renderDet(d) {
  const { name, anchor, symbols, imports, docs, ids, commits } = d;
  const out = [`## ${name}  ${anchor}`];
  if (symbols.length) for (const s of symbols) out.push(`defines: ${s}`);
  if (imports.length) out.push(`imports: ${imports.join(', ')}`);
  for (const doc of docs) out.push(`doc: ${doc}`);
  if (ids.length) out.push(`ids: ${ids.join(', ')}`);
  for (const c of commits) out.push(`commit: ${c}`);
  return out.join('\n');
}

// ---------- r6Sections: sectionsOf with every section <= 80 lines ----------
function makeChunk(start, end, lines, symsHere, fileImports, secName) {
  const body = lines.slice(start - 1, end).join('\n');
  const symbols = symsHere.filter(s => s.line >= start && s.line <= end).map(s => ({
    name: s.name, kind: s.kind, line: s.line,
    exported: /^\s*export\b/.test(lines[s.line - 1] || ''),
    params: symbolParams(s.sig),
  }));
  const imports = fileImports.filter(f => f.names.some(n => new RegExp('\\b' + escRe(n) + '\\b').test(body)))
    .map(f => f.spec).slice(0, 8);
  const name = symbols.length ? symbols[0].name : `<${secName}>`;
  return { name, kind: 'symbols', start, end, sha: sectionSha(body), symbols, imports };
}
function symbolParams(sig) {
  if (!sig) return null;
  const m = /\(([^)]*)\)/.exec(sig);
  if (!m) return null;
  return m[1].trim() ? m[1].split(',').map(s => s.trim()).filter(Boolean).length : 0;
}
// Chunks are at most R6 lines. Prefer cutting just before the last top-level symbol that starts
// inside the window (so a symbol keeps its header), else the last blank line, else the window end.
function splitSection(sec, lines, syms, fileImports, secName) {
  const out = [];
  let chunkStart = sec.start;
  while (chunkStart <= sec.end) {
    const maxEnd = Math.min(chunkStart + R6 - 1, sec.end);
    let cut;
    if (maxEnd === sec.end) {
      cut = sec.end;
    } else {
      let symStart = null;
      for (const s of syms) {
        if (s.line <= chunkStart) continue;
        if (s.line > maxEnd + 1) break;
        symStart = s.line;
      }
      cut = symStart ? symStart - 1 : fallbackCut(lines, chunkStart, maxEnd);
    }
    out.push(makeChunk(chunkStart, cut, lines, syms, fileImports, secName));
    chunkStart = cut + 1;
  }
  return out;
}
function fallbackCut(lines, chunkStart, end) {
  for (let l = end; l >= chunkStart; l--) {
    if (lines[l - 1].trim() === '') return l;
  }
  return end;
}
export function r6Sections(text, rel) {
  const lines = norm(text).split('\n');
  const syms = symbolsOf(text, rel).filter(s => s.depth === 0 && s.kind !== 'section').sort((a, b) => a.line - b.line);
  const fileImports = importsOf(text);
  const secs = sectionsOf(text, rel);
  const out = [];
  for (const sec of secs) {
    const chunks = splitSection(sec, lines, syms, fileImports, sec.name);
    for (let i = 0; i < chunks.length; i++) {
      out.push({ ...chunks[i], kind: sec.kind, name: i === 0 ? sec.name : `${sec.name}#${i + 1}` });
    }
  }
  return out;
}
export function r6ProseEligible(text, sec, rel = '') {
  return sec.end - sec.start + 1 <= 80 && !skipProse(text, sec, rel).skip;
}

// ---------- skipProse: r5 rule ----------
export function skipProse(text, sec, rel = '') {
  const lines = norm(text).split('\n').slice(sec.start - 1, sec.end);
  const syms = symbolsOf(text, rel).filter(s => s.line >= sec.start && s.line <= sec.end);
  if (!syms.length && !/[.]md$/i.test(rel)) return { skip: true, why: 'no-symbols' }; // markdown headings carry no symbols by nature

  const decls = syms.map(s => s.kind);
  const typeOnly = decls.length && decls.every(k => k === 'type' || k === 'interface');
  if (typeOnly && sec.end - sec.start + 1 < 30) return { skip: true, why: 'types-only' };

  const nonBlank = lines.filter(l => l.trim() !== '');
  if (!nonBlank.length) return { skip: false, why: '' };
  const allImport = nonBlank.every(l => {
    const t = l.trim();
    if (/^\s*import\b/.test(t)) return true;
    if (/^\s*export\b/.test(t)) {
      return /from\s+['"]/.test(t) || /\{[^}]*\}/.test(t);
    }
    return false;
  });
  if (allImport) return { skip: true, why: 'imports-only' };
  return { skip: false, why: '' };
}

// ---------- gitCommitsOf ----------
export function gitCommitsOf(root, rel, start, end, n = 3) {
  try {
    return execFileSync('git', ['-C', root, 'log', `-L${start},${end}:${rel}`, '--no-patch', '--format=%s', '-n', String(n)],
      { encoding: 'utf8', timeout: 20000 })
      .split('\n').map(s => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

// ---------- serveDet ----------
// Keeps the output within capTok estimated tokens. Order of shedding: commit lines, extra doc lines
// (first doc kept per block), then trailing blocks. Adds "(capped)" whenever anything was shed.
function capDetail(header, blocks, capTok = 1500) {
  const blockLines = blocks.map(b => b.split('\n'));
  let dropped = false;
  const build = () => [header, ...blockLines.map(bl => bl.join('\n'))].join('\n\n') + (dropped ? '\n\n(capped)' : '');
  const fits = () => est(build()) <= capTok;
  if (fits()) return build();
  for (const bl of blockLines) {
    for (let li = bl.length - 1; li >= 0; li--) {
      if (/^\s*commit:\s*\S/.test(bl[li])) { bl.splice(li, 1); dropped = true; }
    }
  }
  if (fits()) return build();
  for (const bl of blockLines) {
    let seenDoc = false;
    for (let li = 0; li < bl.length; li++) {
      if (/^\s*doc:\s*\S/.test(bl[li])) {
        if (seenDoc) { bl.splice(li, 1); li--; dropped = true; } else seenDoc = true;
      }
    }
  }
  while (blockLines.length > 1 && !fits()) { blockLines.pop(); dropped = true; }
  return build();
}
export function serveDet(root, rel, text, { section, commitsOf = gitCommitsOf } = {}) {
  const lines = norm(text).split('\n');
  const secs = r6Sections(text, rel);
  const header = `${rel} (${lines.length} lines, ${secs.length} sections) deterministic`;

  let secList;
  if (section != null) {
    const want = String(section).replace(/^#+\s?/, '');
    const found = secs.find(s => s.name === want);
    if (!found) {
      const all = secs.map(s => s.name);
      return `${header}\n\nno section "${want}"; sections: ${all.join(', ')}`;
    }
    secList = [found];
  } else {
    secList = secs;
  }

  const blocks = secList.map(sec =>
    renderDet(detSection(text, rel, sec, { commits: commitsOf(root, rel, sec.start, sec.end, 3) })));

  return capDetail(header, blocks);
}
