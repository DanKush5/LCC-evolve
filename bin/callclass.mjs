// Shared tool-call classifier for `lc chatlog` and tools/review-metrics.mjs. Works on structured calls
// ({name, input, result, ts, tsEnd}), not on the first word of a command. Two stages:
//   classifyCall(call, ctx)  stateless class (read-project-source, read-tool-source, edit-via-shell, lc-run, ...)
//   classifyCalls(calls, ctx) in order; turns a repeated status call whose RESULT is unchanged into 'poll'.
// ctx: { cwd } = session working directory (project repo); relative paths resolve against it or the last `cd`.
import path from 'node:path';

export const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|css|scss|html|ps1|cs|rs|go|java|c|cpp|h)$/i;
const SRC_DIR = /^(\.\/)?(bin|src|lib|ui|systems|tools|test|tests|render|utils|runtime|vm)(\/|$)/;
const NOT_SOURCE = /(^|[\\/])(dev-notes|\.lc|briefs|docs|logs?|node_modules|dist[\w-]*|test-results|qa-checks|archive)([\\/]|$)|\.config\.[a-z]+$|\.(json|md|txt|log|csv|yml|yaml|toml)$/i;
const TOOL_PATH = /local-coder|LCC-evolve|lc-kit|[\\/]\.claude[\\/]skills/i;
const norm = p => String(p || '').replace(/\\/g, '/').replace(/^\/([a-z])\//i, '$1:/');
const isTool = p => TOOL_PATH.test(p);
const isSource = p => !NOT_SOURCE.test(p) && (CODE_EXT.test(p) || SRC_DIR.test(p));

// ---- shell helpers ----
function stripHeredocs(cmd) {
  let out = '', rest = cmd, had = false, bodies = '';
  for (;;) {
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w]*)\1/.exec(rest);
    if (!m) return { text: out + rest, had, bodies };
    had = true;
    const head = rest.slice(0, m.index + m[0].length), after = rest.slice(m.index + m[0].length);
    const nl = after.indexOf('\n');
    if (nl < 0) return { text: out + head, had, bodies };
    const lineRest = after.slice(0, nl), body = after.slice(nl + 1);
    const end = new RegExp('^\s*' + m[2] + '\s*$', 'm').exec(body);
    out += head + lineRest + '\n';
    bodies += '\n' + (end ? body.slice(0, end.index) : body);
    rest = end ? body.slice(end.index + end[0].length) : '';
  }
}
function dequote(s) { return s.replace(/'[^']*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""'); }
function tokens(seg) {
  const out = []; const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g; let m;
  while ((m = re.exec(seg))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}
// Split into simple segments on unquoted ; && || | and newlines.
function segments(text) {
  const segs = []; let cur = '', q = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { cur += c; if (c === q && text[i - 1] !== '\\') q = ''; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (c === '&' && (text[i + 1] === '>' || text[i - 1] === '>' || text[i + 1] === '<')) { cur += c; continue; }
      if ((c === '|' || c === '&') && text[i + 1] === c) i++;
      if (cur.trim()) segs.push(cur.trim()); cur = ''; continue;
    }
    cur += c;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}
function verbOf(toks) {
  let i = 0;
  while (i < toks.length && (/^[A-Za-z_]\w*=/.test(toks[i]) || toks[i] === 'export' || toks[i] === '(' || toks[i] === 'time')) {
    if (toks[i] === 'export') { i += 2; continue; }
    i++;
  }
  return { verb: (toks[i] || '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, ''), args: toks.slice(i + 1), at: i };
}
const WRITE_CODE = /writeFileSync|writeFile\(|appendFile|renameSync|\.write\(|open\([^)]*['"][wa]['"]/;
const CAPTURE_TARGET = /\.(log|txt|out|err|tmp|pid)["']?$|^["']?\/tmp\//;
function writesFiles(text, segs, bodies) {
  const d = dequote(text);
  if (/\bsed\b[^|;&]*\s-[a-zA-Z]*i\b|\bperl\b[^|;&]*\s-[a-zA-Z]*i\b|\btee\b|\bset-content\b|\bout-file\b/i.test(d)) return true;
  // redirects: keep a quoted target that directly follows '>', blank other quoted strings; output capture is not an edit
  const keep = text.replace(/(>>?\s*)?("(?:\\.|[^"\\])*"|'[^']*')/g, (m, g) => g ? m : '""')
    .replace(/\d?>&\d|&>\s*\/dev\/null|\d?>\s*\/dev\/null|\d>\s*&?\d/g, ' ');
  const re = /(?:^|[^-=<>|&])>>?\s*("[^"]*"|'[^']*'|[^\s&|;)]+)/g; let m;
  while ((m = re.exec(keep))) if (!CAPTURE_TARGET.test(m[1])) return true;
  // node/python code that writes files: inline (-e/-c) or fed on stdin; scripts written in the same command are caught above
  for (const toks of segs) {
    const v = verbOf(toks);
    if (!/^(node|python3?|py)$/.test(v.verb)) continue;
    const inline = v.args.some(a => /^-[ec]$|^-p$/.test(a)) ? v.args.join(' ') : '';
    const stdin = v.args.includes('-') || /<</.test(toks.join(' ')) ? bodies : '';
    if (WRITE_CODE.test(inline + stdin)) return true;
  }
  return false;
}
const STATUS_LC = /^(board|load|status|stats|wait|health)$/;
function lcSub(toks) { const { verb, args } = verbOf(toks); if (verb === 'lc' || /^lc(\.mjs)?$/.test(verb)) return { sub: args.find(a => !a.startsWith('-')) || '', args }; if (/lc\.mjs$/.test(toks.find(t => /lc\.mjs$/.test(t)) || '') && verb === 'node') { const k = toks.findIndex(t => /lc\.mjs$/.test(t)); return { sub: toks.slice(k + 1).find(a => !a.startsWith('-')) || '', args: toks.slice(k + 1) }; } return null; }

// Read targets in one segment: [{file, cwdRel}] or []
function readTargets(toks) {
  const { verb, args } = verbOf(toks);
  const flagless = args.filter(a => !(a.startsWith('-') && a.length > 1));
  if (verb === 'sed' && !args.some(a => /^-[a-zA-Z]*n/.test(a))) return [];
  if (['cat', 'head', 'tail', 'sed', 'awk', 'nl', 'less', 'more', 'bat', 'type'].includes(verb)) return flagless.filter(a => CODE_EXT.test(a) || SRC_DIR.test(a));
  if (verb === 'rg' || verb === 'grep') {
    const out = []; let patSkipped = args.some(a => a === '-e' || a === '-g' && false);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^--include=/.test(a)) { const g = a.split('=')[1]; if (CODE_EXT.test(g.replace(/\*/g, 'x'))) out.push('.'); continue; }
      if (a === '-e' || a === '-g' || a === '-A' || a === '-B' || a === '-C' || a === '-m' || a === '-t' || a === '--type') { i++; continue; }
      if (a.startsWith('-')) continue;
      if (!patSkipped) { patSkipped = true; continue; }
      if (CODE_EXT.test(a) || SRC_DIR.test(a)) out.push(a);
    }
    return out;
  }
  return [];
}

export function classifyCall(call, ctx = {}) {
  const name = call.name, input = call.input || {};
  const cwd0 = norm(ctx.cwd || '');
  if (name === 'Read') { const f = norm(input.file_path); return !isSource(f) ? 'read-doc' : isTool(f) ? 'read-tool-source' : 'read-project-source'; }
  if (name === 'Grep') {
    const p = norm(input.path || cwd0 || ''); const g = String(input.glob || input.type || '');
    const code = CODE_EXT.test(p) || /\.(ts|tsx|js|mjs|py|css)|^(ts|js|py|css)$/i.test(g) || (!CODE_EXT.test(p) && !g && !NOT_SOURCE.test(p));
    if (NOT_SOURCE.test(p) || !code) return 'search';
    return isTool(p) ? 'read-tool-source' : 'read-project-source';
  }
  if (name === 'Glob') return 'search';
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') return CODE_EXT.test(input.file_path || '') ? 'hand-edit-source' : 'hand-edit-doc';
  if (name === 'Monitor' || name === 'ScheduleWakeup') return 'wait-native';
  if (name !== 'Bash' && name !== 'PowerShell') return 'other:' + name;

  const raw = String(input.command || '');
  const { text, had, bodies } = stripHeredocs(raw);
  const segs = segments(text).map(tokens);
  const subs = segs.map(lcSub).filter(Boolean).map(x => x.sub);
  const has = (...s) => subs.some(x => s.includes(x));
  if (has('run', 'reply', 'fix')) return 'lc-run';
  if (writesFiles(text, segs, bodies) || (had && !has('ask'))) return 'edit-via-shell';
  // read of source files (cwd tracking over `cd X`)
  let cwd = cwd0, project = false, tool = false;
  const vars = {};
  const expand = t => t.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, n) => vars[n] ?? m);
  for (const rawToks of segs) {
    for (const t of rawToks) { const am = /^([A-Za-z_]\w*)=(.*)$/.exec(t); if (!am) break; vars[am[1]] = expand(am[2]); }
    const toks = rawToks.map(expand);
    const v = verbOf(toks);
    if (v.verb === 'cd' && v.args[0]) { const t = norm(v.args[0]); cwd = /^([a-z]:)?\//i.test(t) ? t : (cwd ? path.posix.normalize(cwd + '/' + t) : t); continue; }
    for (const f of readTargets(toks)) {
      const nf = norm(f); const full = /^[a-z]:\/|^\//i.test(nf) ? nf : (cwd ? cwd + '/' + nf : nf);
      if (NOT_SOURCE.test(full)) continue;
      if (/\.config\.[a-z]+$/i.test(full)) continue;
      if (isTool(full)) tool = true; else project = true;
    }
  }
  if (project) return 'read-project-source';
  if (tool) return 'read-tool-source';
  if (has('ask', 'outline', 'plan', 'where') || has('sections')) return 'lc-ask';
  if (has('digest', 'show', 'changes')) return 'lc-review';
  if (has('apply')) return 'lc-apply';
  if (has('claim', 'release', 'audit')) return 'lc-coord';
  if (segs.some(t => { const v = verbOf(t); return v.verb === 'lc' && v.args[0] === 'sh'; })) return 'lc-sh';
  if (segs.length && segs.every(t => /^(sleep|Start-Sleep)$/i.test(verbOf(t).verb) || ['echo', 'cd'].includes(verbOf(t).verb)) && segs.some(t => /^(sleep|Start-Sleep)$/i.test(verbOf(t).verb))) return 'wait-native';
  if (has(...'board load status stats wait health'.split(' ')) || segs.some(t => { const v = verbOf(t); return v.verb === 'git' && v.args[0] === 'status'; })) return 'lc-status';
  if (/npm (run|test)|node tools|tsc|node --test|node test\//.test(raw)) return 'direct-test';
  return 'shell';
}

// ---- poll detection ----
const volatile = s => String(s ?? '')
  .replace(/Output is being written to:\s*\S+/g, 'Output is being written to: F').replace(/\|?\s*KV est[\s\S]*$/m, '')
  .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d)?(\.\d+)?Z?/g, 'T').replace(/\b\d\d:\d\d(:\d\d)?\b/g, 'T')
  .replace(/after \d+s/g, 'after Ns').replace(/\(ID: \w+\)/g, '(ID)').replace(/pid \d+/gi, 'pid')
  .replace(/Updated:[^|]*/g, '').replace(/\b\d+(\.\d+)?\s?(ms|s|min)\b/g, 'N').replace(/\s+/g, ' ').trim();
export function normalizeResult(s) { return volatile(s); }
const sameResult = (a, b) => { const x = volatile(a), y = volatile(b); return x === y || (Math.min(x.length, y.length) >= 20 && Math.min(x.length, y.length) / Math.max(x.length, y.length) >= 0.8 && (x.includes(y) || y.includes(x))); };

/// A status call is "pure" when every other segment is a cd/export or a pipe filter without a file operand.
const FILTERS = new Set(['head', 'tail', 'cut', 'grep', 'sed', 'awk', 'sort', 'uniq', 'wc', 'tr']);
function pureExtra(toks) {
  const v = verbOf(toks);
  if (['cd', 'export', 'echo', 'date', 'true', ''].includes(v.verb) || /^[A-Za-z_]\w*=/.test(toks[0] || '')) return true;
  if (!FILTERS.has(v.verb)) return false;
  const operands = v.args.filter(a => !a.startsWith('-'));
  if (v.verb === 'head' || v.verb === 'tail') return operands.every(a => /^\+?\d+$/.test(a));
  if (['grep', 'sed', 'awk', 'cut', 'tr'].includes(v.verb)) return operands.length <= (v.verb === 'tr' ? 2 : 1);
  return operands.length === 0;
}

// Key of a status call: waves by target, others by canonical status segments. '' = not a pure status call.
export function statusKey(call) {
  const raw = String(call.input?.command || '');
  const segs = segments(stripHeredocs(raw).text).map(tokens);
  const parts = [];
  for (const toks of segs) {
    const l = lcSub(toks);
    if (l && STATUS_LC.test(l.sub) || l && l.sub === 'digest') {
      if (['wait', 'status', 'digest'].includes(l.sub)) { parts.push('wave:' + l.args.filter(a => !a.startsWith('-') && a !== l.sub && !/^\d?>/.test(a)).sort().join(',')); }
      else parts.push(l.sub + ':' + l.args.filter(a => a.startsWith('--agent') || a === '--agent').join(','));
    } else { const v = verbOf(toks); if (v.verb === 'git' && v.args[0] === 'status') parts.push('git-status'); else if (!pureExtra(toks)) return ''; }
  }
  return parts.length ? parts.join('+') : '';
}

const POLL_WINDOW_MS = 10 * 60 * 1000;
export function classifyCalls(calls, ctx = {}) {
  const last = new Map(); const out = [];
  for (const c of calls) {
    let cls = classifyCall(c, ctx);
    if (cls === 'lc-status' || cls === 'lc-review' || cls === 'shell') {
      const key = c.name === 'Bash' || c.name === 'PowerShell' ? statusKey(c) : '';
      if (key) {
        const prev = last.get(key);
        const start = Date.parse(c.ts || '') || 0;
        if (prev && (!start || !prev.end || start - prev.end <= POLL_WINDOW_MS) && sameResult(prev.result, c.result)) cls = 'poll';
        last.set(key, { result: c.result, end: Date.parse(c.tsEnd || c.ts || '') || start });
      }
    }
    out.push(cls);
  }
  return out;
}

// Extract ordered structured calls from parsed transcript rows.
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p.text ?? (typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? textOf(p.content) : '')).join(' ') : '';
export function callsFromRows(rows) {
  const results = new Map();
  for (const r of rows) if (r.type === 'user' && Array.isArray(r.message?.content))
    for (const p of r.message.content) if (p.type === 'tool_result') results.set(p.tool_use_id, { text: textOf(p.content), err: !!p.is_error, ts: r.timestamp });
  const calls = [];
  for (const r of rows) {
    if (r.type !== 'assistant') continue;
    for (const p of r.message?.content || []) if (p.type === 'tool_use') {
      const res = results.get(p.id) || { text: '', err: false };
      calls.push({ id: p.id, name: p.name, input: p.input || {}, result: res.text, err: res.err, ts: r.timestamp, tsEnd: res.ts, cwd: r.cwd });
    }
  }
  return calls;
}
export const sessionCwd = rows => rows.find(r => r.cwd)?.cwd || '';
export { path as _path };
