// lc loop v3: pure helpers (no lc.mjs import). Qwen writes loosely, a checker verifier checks and fixes in a scratch copy.
// Orchestration is in chainv3.mjs; lc.mjs wires it into `lc run` (default loop since 2026-11-11, `--loop v2` = old loop).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';

export const V3_DEFAULTS = {
  model: 'haiku', maxQwenRounds: 2, patchMaxLines: 30, timeoutSec: 600, maxWriters: 4, maxVerifiers: 4, writerExploreCalls: 8,
  maxDiffChars: 40000, checkTimeoutSec: 300, keepScratch: false,
  link: ['node_modules', 'assets'],
  exclude: ['^(\\.git|\\.lc|\\.lcmem|\\.claude|node_modules|dist|dev-notes)/', '^(CLAUDE|AGENTS)\\.md$', '\\.tsbuildinfo', '^tsconfig\\.typecheck\\.tmp\\.json$'],
};
export const v3Opts = cfg => ({ ...V3_DEFAULTS, ...((cfg && cfg.loopV3) || {}) });
export const sha1 = b => crypto.createHash('sha1').update(b).digest('hex');
const nl = s => String(s).replace(/\r\n/g, '\n');

// ---------- lenient edit extraction ----------
const PATHISH = /(?:^|[\s`*"'(\[])((?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]{1,8})(?=$|[\s`*"')\]:,])/;
const pathFrom = s => { const m = PATHISH.exec(String(s || '')); return m ? m[1] : ''; };

// Any reasonable edit form -> { blocks: [{file, search, replace}], whole: [{file, content}], notes }.
// strict = lc's SEARCH/REPLACE parser (injected: parseEdits). Whole-file blocks are fenced code headed by a path.
export function extractEdits(text, strict) {
  const t = String(text || '');
  const out = { blocks: [], whole: [], notes: '', form: 'none' };
  const s = strict ? strict(t) : { blocks: [], notes: '', errors: [] };
  out.notes = s.notes || '';
  if (s.blocks.length) { out.blocks = s.blocks; out.form = 'search-replace'; return out; }
  // JSON: {"edits":[{file|path, search|old, replace|new|content}]} or an array of such objects
  const j = firstJson(t);
  if (j) {
    const arr = Array.isArray(j) ? j : Array.isArray(j.edits) ? j.edits : Array.isArray(j.files) ? j.files : (j.file || j.path) ? [j] : [];
    for (const e of arr) {
      const file = String(e.file || e.path || '').trim();
      if (!file) continue;
      const search = e.search ?? e.old ?? e.find, replace = e.replace ?? e.new ?? e.replacement;
      if (typeof search === 'string' && typeof replace === 'string') out.blocks.push({ file, search: nl(search), replace: nl(replace) });
      else if (typeof (e.content ?? e.text ?? e.code) === 'string') out.whole.push({ file, content: nl(e.content ?? e.text ?? e.code) });
    }
    if (out.blocks.length || out.whole.length) { out.form = 'json'; if (typeof j.notes === 'string') out.notes = j.notes.slice(0, 1500); return out; }
  }
  // fenced code with a file path (in the fence info string or the nearest preceding non-blank line)
  const lines = t.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(`{3,}|~{3,})\s*([^\n]*)$/.exec(lines[i]);
    if (!m) continue;
    let end = -1;
    for (let k = i + 1; k < lines.length; k++) if (new RegExp('^\\s*' + m[1][0] + '{' + m[1].length + ',}\\s*$').test(lines[k])) { end = k; break; }
    if (end < 0) end = lines.length;
    let file = pathFrom(m[2].replace(/^[A-Za-z]+\s+/, '')) || (/^[\w.@/-]+\.[A-Za-z0-9]{1,8}$/.test(m[2].trim()) ? m[2].trim() : '');
    if (!file) for (let k = i - 1; k >= 0 && k >= i - 3; k--) { if (!lines[k].trim()) continue; const f = pathFrom(lines[k]); if (f && /^\s*(#{1,6}\s*|\*\*|`|FILE:|File:|\/\/|\w+:)?/.test(lines[k])) file = f; break; }
    const body = lines.slice(i + 1, end).join('\n');
    if (file && body.trim() && !/^```?diff$/i.test(m[2].trim())) {
      // a fenced SEARCH/REPLACE without the FILE: line
      const sr = /<{5,9}\s*SEARCH\n([\s\S]*?)\n={5,9}\n([\s\S]*?)\n?>{5,9}\s*REPLACE/.exec(body);
      if (sr) out.blocks.push({ file, search: sr[1], replace: sr[2] });
      else out.whole.push({ file, content: body });
    }
    i = end;
  }
  if (out.blocks.length || out.whole.length) out.form = out.blocks.length ? 'fenced-search-replace' : 'fenced-file';
  // unified diff
  if (!out.blocks.length && !out.whole.length) {
    const d = blocksFromUnifiedDiff(t);
    if (d.length) { out.blocks = d; out.form = 'unified-diff'; }
  }
  return out;
}

function firstJson(t) {
  const m = /```(?:json)?\s*\n([\s\S]*?)\n```/i.exec(t);
  const cands = m ? [m[1]] : [];
  const i = t.search(/[[{]/);
  if (i >= 0) cands.push(t.slice(i));
  for (const c of cands) {
    const s = c.trim();
    if (!/^[[{]/.test(s)) continue;
    try { return JSON.parse(s); } catch {}
    // trailing prose after the JSON value
    const open = s[0], close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true; else if (ch === open) depth++; else if (ch === close && --depth === 0) { try { return JSON.parse(s.slice(0, k + 1)); } catch { break; } }
    }
  }
  return null;
}

// "diff --git"/"--- a/x +++ b/x" hunks -> search/replace blocks (context + removed lines -> context + added lines)
export function blocksFromUnifiedDiff(text) {
  const out = [];
  let file = '', cur = null;
  const flush = () => { if (cur && file && (cur.s.length || cur.r.length)) out.push({ file, search: cur.s.join('\n'), replace: cur.r.join('\n') }); cur = null; };
  for (const l of nl(text).split('\n')) {
    let m;
    if ((m = /^\+\+\+ (?:b\/)?(\S+)/.exec(l))) { flush(); file = m[1] === '/dev/null' ? '' : m[1]; continue; }
    if (/^--- /.test(l) || /^diff --git/.test(l)) { flush(); continue; }
    if (/^@@ /.test(l)) { flush(); cur = { s: [], r: [] }; continue; }
    if (!cur) continue;
    if (l.startsWith('+')) cur.r.push(l.slice(1));
    else if (l.startsWith('-')) cur.s.push(l.slice(1));
    else if (l.startsWith(' ')) { cur.s.push(l.slice(1)); cur.r.push(l.slice(1)); }
    else if (l.startsWith('\\')) continue;
    else flush();
  }
  flush();
  return out;
}

// ---------- tolerant apply (a block that does not apply is reported, the rest still lands) ----------
// deps: { planEdits, normEol }. Writes into `root` (the scratch tree). -> { applied: [rel], failed: [{file, error, block}] }
export function tolerantApply(root, blocks, whole, allow, deps) {
  const applied = new Set(), failed = [];
  blocks.forEach((b, n) => {
    const plan = deps.planEdits(root, [b], allow);
    if (plan.errors.length) { failed.push({ n: n + 1, file: b.file, error: plan.errors.map(e => e.error).join('; ').split('\n')[0].slice(0, 300), block: b }); return; }
    for (const f of plan.files) {
      const crlf = /\r\n/.test(f.origRaw);
      fs.mkdirSync(path.dirname(f.abs), { recursive: true });
      fs.writeFileSync(f.abs, crlf ? f.cur.replace(/\n/g, '\r\n') : f.cur);
      applied.add(f.rel);
    }
  });
  for (const w of whole || []) {
    const p = deps.planEdits(root, [{ file: w.file, search: '', replace: '' }], allow); // path + allow check only
    const bad = p.errors.find(e => /not in allow|escapes|protected|absolute/.test(e.error));
    if (bad) { failed.push({ file: w.file, error: bad.error.slice(0, 200), whole: true }); continue; }
    const abs = path.resolve(root, w.file);
    if (!abs.startsWith(root + path.sep)) { failed.push({ file: w.file, error: 'path escapes the project', whole: true }); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, w.content.endsWith('\n') ? w.content : w.content + '\n');
    applied.add(path.relative(root, abs).replace(/\\/g, '/'));
  }
  return { applied: [...applied], failed };
}

// ---------- scratch copy of the working tree ----------
// Tracked + untracked-not-ignored files are copied (about 5 MB for a game repo); `link` folders are junctions to the original
// (read-only use: node_modules, assets). The original content of every copied file is kept in memory to diff against later.
// Wave task folders (any run, anywhere in the repo, even outside .lc/) are never copied into a scratch tree: a `*.work` directory, or a directory that
// holds `*.result.json` / INTENT.md / STEERING.md. Their staged copies would otherwise be picked up by the project typecheck (false ESCALATEs).
export function taskFolders(rels) {
  const dirs = new Set();
  for (const r0 of rels) {
    const rel = r0.split('\\').join('/'), parts = rel.split('/');
    for (let i = 0; i < parts.length - 1; i++) if (/\.work$/.test(parts[i])) dirs.add(parts.slice(0, i + 1).join('/'));
    if (/(^|\/)(INTENT\.md|STEERING\.md)$/.test(rel) || /\.result\.json$/.test(rel)) { if (parts.length > 1) dirs.add(parts.slice(0, -1).join('/')); }
  }
  return dirs;
}
export const inTaskFolder = (rel, dirs) => { for (const d of dirs) if (rel === d || rel.startsWith(d + '/')) return true; return false; };
export function makeScratch(root, dest, o = {}) {
  const opts = { ...V3_DEFAULTS, ...o };
  const exRe = opts.exclude.map(s => new RegExp(s));
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  const rels = r.status === 0 ? r.stdout.split('\0').filter(Boolean) : walkFiles(root, '', exRe);
  const skipDirs = taskFolders(rels);
  const orig = new Map();
  const links = (opts.link || []).filter(l => fs.existsSync(path.join(root, l)));
  for (const rel0 of rels) {
    const rel = rel0.replace(/\\/g, '/');
    if (inTaskFolder(rel, skipDirs)) continue;
    if (exRe.some(re => re.test(rel)) || links.some(l => rel === l || rel.startsWith(l + '/'))) continue;
    const src = path.join(root, rel);
    let buf; try { const st = fs.lstatSync(src); if (!st.isFile()) continue; buf = fs.readFileSync(src); } catch { continue; }
    const dst = path.join(dest, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
    orig.set(rel, buf);
  }
  for (const l of links) { try { fs.symlinkSync(path.join(root, l), path.join(dest, l), 'junction'); } catch {} }
  fs.mkdirSync(path.join(dest, '.lcv'), { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: dest });
  fs.writeFileSync(path.join(dest, '.git', 'info', 'exclude'), '.lcv/\nnode_modules\nassets\n.tsbuildinfo*\ntsconfig.typecheck.tmp.json\n');
  return { dir: dest, orig, links, exRe };
}
function walkFiles(root, rel, exRe, out = []) {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (exRe.some(re => re.test(p + (e.isDirectory() ? '/' : '')))) continue;
    if (e.isDirectory()) walkFiles(root, p, exRe, out); else if (e.isFile()) out.push(p);
  }
  return out;
}
export function removeScratch(sc) {
  if (!sc || !sc.dir) return;
  for (const l of sc.links || []) { const p = path.join(sc.dir, l); try { fs.unlinkSync(p); } catch { try { fs.rmdirSync(p); } catch {} } } // never recurse into a junction
  try { fs.rmSync(sc.dir, { recursive: true, force: true }); } catch {}
}
// files whose content differs from the copy (or are new): [{rel, exists, orig: Buffer|null, cur: Buffer}]
export function changedFiles(sc) {
  const out = [], seen = new Set();
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(sc.dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (p === '.git' || p === '.lcv' || sc.links.includes(p)) continue;
      if (e.isDirectory()) { if (!sc.exRe.some(re => re.test(p + '/'))) walk(p); continue; }
      if (!e.isFile() || sc.exRe.some(re => re.test(p))) continue;
      seen.add(p);
      const cur = fs.readFileSync(path.join(sc.dir, p));
      const o = sc.orig.get(p);
      if (!o) out.push({ rel: p, exists: false, orig: null, cur });
      else if (!o.equals(cur)) out.push({ rel: p, exists: true, orig: o, cur });
    }
  };
  walk('');
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

// ---------- changed files -> SEARCH/REPLACE blocks (so `lc apply` keeps its claims, region scopes and re-planning) ----------
// deps: { applyBlock, normEol }
export function diffToBlocks(rel, origText, curText, deps) {
  const a = nl(origText).replace(/^﻿/, ''), b = nl(curText).replace(/^﻿/, '');
  if (a === b) return [];
  if (!a.trim()) return [{ file: rel, search: '', replace: b.replace(/\n$/, '') }];
  for (const ctxN of [3, 6, 12, 30, 80]) {
    const blocks = hunkBlocks(rel, a, b, ctxN);
    if (blocks && replays(blocks, a, b, deps)) return blocks;
  }
  return null;
}
function hunkBlocks(rel, a, b, ctxN) {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'lcv3d-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a'), a); fs.writeFileSync(path.join(tmp, 'b'), b);
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-prefix', `-U${ctxN}`, 'a', 'b'], { cwd: tmp, encoding: 'utf8', maxBuffer: 1 << 28 });
    const hs = blocksFromUnifiedDiff('+++ b/' + rel + '\n' + (r.stdout || '').split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ |new file|deleted file)/.test(l)).join('\n'));
    return hs.length ? hs : null;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
function replays(blocks, a, b, deps) {
  let cur = a;
  for (const k of blocks) { const r = deps.applyBlock(cur, k.search, k.replace); if (!r.ok) return false; cur = r.content; }
  return cur.replace(/\n+$/, '') === b.replace(/\n+$/, '');
}
export const blockLines = (blocks, lineDelta) => (blocks || []).reduce((s, k) => s + lineDelta(k.search || '', k.replace || '').total, 0);

// ---------- brief ----------
// The verifier's 1-2 paragraph task brief, built from the lead's task .md without a model call.
export function briefSummary(meta, body, o = {}) {
  const lines = nl(body).split('\n');
  const heading = l => /^\s*#{1,6}\s+\S/.test(l);
  const sect = names => {
    const re = new RegExp('^\\s*(?:#{1,6}\\s+|\\*\\*)\\s*(' + names + ')\\b', 'i');
    const i = lines.findIndex(l => re.test(l));
    if (i < 0) return '';
    const out = [];
    for (let k = i + 1; k < lines.length && !heading(lines[k]); k++) out.push(lines[k]);
    const inline = /:\s*(\S.*)$/.exec(lines[i].replace(/\*\*/g, ''));
    return ((inline && !heading(lines[i]) ? inline[1] + '\n' : '') + out.join('\n')).trim();
  };
  const strip = s => s.replace(/^@\w+.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  let goal = sect('goal|task|what|summary') || strip(lines.filter(l => !/^\s*@/.test(l)).join('\n')).split(/\n\s*\n/)[0] || '';
  const fixed = sect('fixed|decisions|contract');
  const done = sect('done when|acceptance');
  const cap = (s, n) => (s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + ' ...' : s);
  const allow = (meta.allow || []).join(', ') || '(any file)';
  const cmds = o.commands && o.commands.length ? o.commands.map(c => '`' + c + '`').join(', ') : 'none given (typecheck only)';
  return [`Goal: ${cap(strip(goal), o.goalChars || 900)}`,
    fixed ? `Fixed decisions: ${cap(strip(fixed).replace(/\n+/g, '; '), 600)}` : '',
    `Files/regions the change may touch: ${allow}.`,
    done ? `Acceptance: ${cap(strip(done).replace(/\n+/g, '; '), 500)}` : '',
    `Acceptance check commands: ${cmds}.`].filter(Boolean).join('\n');
}

// ---------- verifier prompt + answer ----------
export function verifierPrompt(inp) {
  const sec = (h, t) => `\n## ${h}\n${t}\n`;
  const un = (inp.unapplied || []).map(u => `- ${u.file}: ${u.error}\n\`\`\`\n${u.text}\n\`\`\``).join('\n');
  const ck = (inp.checks || []).map(c => `- \`${c.command}\`: ${c.verdict}${c.detail ? '\n' + c.detail.split('\n').map(l => '  ' + l).join('\n') : ''}`).join('\n') || '(no checks)';
  return `${inp.skill}\n` +
    sec('Task brief', inp.brief) +
    sec('Round', `${inp.round} of ${inp.maxRounds + 1} (writer fix rounds used: ${inp.fixRounds}/${inp.maxRounds}); patch limit ${inp.patchLimit} changed lines`) +
    (inp.notes ? sec('Writer notes', String(inp.notes).slice(0, 600)) : '') +
    (un ? sec('Writer edits that did NOT apply (apply them yourself, adjusted to the real code)', un.slice(0, 12000)) : '') +
    sec('Current change (already in your working copy)', inp.diff ? '```diff\n' + inp.diff.slice(0, inp.maxDiffChars) + '\n```' : '(none yet)') +
    sec('Check results (run by lc; typecheck counts only NEW errors)', ck) +
    (inp.prior && inp.prior.length ? sec('Earlier rounds', inp.prior.map(p => `- ${p}`).join('\n')) : '');
}

const RESULT_RE = /^[ \t>*#-]*RESULT:\s*(PASS|FIX|ESCALATE)\b/im;
// -> { result, note, fix: { text, regions: [{file, from, to}] } }; result 'NONE' when the verifier gave no verdict
export function parseVerifierAnswer(text) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  const all = [...t.matchAll(new RegExp(RESULT_RE.source, 'gim'))];
  const m = all.length ? all[all.length - 1] : null;
  if (!m) return { result: 'NONE', note: t.trim().slice(-600), fix: null };
  const after = t.slice(m.index + m[0].length);
  const before = t.slice(0, m.index);
  const grab = (re, s) => { const x = re.exec(s); return x ? x[1].trim() : ''; };
  const noteTxt = grab(/NOTE:?\s*([\s\S]*?)(?=\n\s*(?:FIX REQUEST|REGION)\b|$)/i, after) || grab(/NOTE:?\s*([\s\S]*?)$/i, before) || after.trim().split('\n').slice(0, 8).join('\n');
  const result = m[1].toUpperCase();
  let fix = null;
  if (result === 'FIX') {
    const fx = grab(/FIX REQUEST:?\s*([\s\S]*)$/i, after) || grab(/FIX REQUEST:?\s*([\s\S]*?)(?=\n\s*RESULT:|$)/i, before) || after.trim();
    const regions = [...(after + '\n' + before).matchAll(/^\s*REGION:\s*([\w./@-]+):(\d+)-(\d+)/gim)].map(r => ({ file: r[1], from: +r[2], to: +r[3] }));
    fix = { text: fx.replace(/^\s*REGION:.*$/gim, '').trim().slice(0, 3000), regions: regions.slice(0, 4) };
  }
  return { result, note: noteTxt.slice(0, 1500), fix };
}

// ---------- the checker call ----------
// Tests inject a runner: (prompt, opts) => Promise<{ok, text, usage?, cost?, turns?, error?}>.
let runner = null;
export function setVerifierRunner(fn) { runner = fn; }
export async function loadRunnerFromEnv() {
  if (runner || !process.env.LC_V3_RUNNER) return;
  const mod = await import('file:///' + path.resolve(process.env.LC_V3_RUNNER).replace(/\\/g, '/'));
  runner = mod.default;
}
export function haikuArgs(o) {
  // this machine's claude offers PowerShell, not Bash (verified 2026-11-11); list both so either works
  const tools = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'PowerShell'];
  const bash = ['node .lcv/check.mjs', 'npm run typecheck', ...(o.commands || [])].filter((c, i, a) => a.indexOf(c) === i).flatMap(c => [`Bash(${c})`, `PowerShell(${c})`]);
  bash.push('Bash(npm run sim:*)', 'PowerShell(npm run sim:*)');
  return ['-p', '--model', o.model || 'haiku', '--output-format', 'json', '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config',
    '--setting-sources', '', '--tools', tools.join(','), '--allowedTools', ...['Read', 'Edit', 'Write', 'Glob', 'Grep', ...bash],
    '--disallowedTools', 'WebFetch', 'WebSearch', 'Task',
    ...(o.maxTurns > 0 ? ['--max-turns', String(o.maxTurns)] : []), ...(o.maxBudgetUsd > 0 ? ['--max-budget-usd', String(o.maxBudgetUsd)] : [])];
}
export async function callVerifier(prompt, o) {
  if (runner) return runner(prompt, o);
  const { runAgent } = await import('./agentcli.mjs');
  return runAgent({ role: 'checker', harness: 'claude-code', prompt, cwd: o.cwd, model: o.model || 'haiku', timeoutMs: (o.timeoutSec || 600) * 1000, tools: 'verifier', commands: o.commands, maxTurns: o.maxTurns, maxBudgetUsd: o.maxBudgetUsd });
}

// ---------- check helpers ----------
export function runShell(command, cwd, timeoutSec) {
  return new Promise(resolve => {
    const t0 = Date.now();
    let out = '', done = false;
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
    const fin = exit => { if (done) return; done = true; clearTimeout(timer); resolve({ command, exit, out: out.replace(/\x1b\[[0-9;]*m/g, ''), seconds: Math.round((Date.now() - t0) / 100) / 10 }); };
    const timer = setTimeout(() => { try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch {} try { child.kill(); } catch {} out += `\n[timed out after ${timeoutSec}s]`; fin(124); }, (timeoutSec || 300) * 1000);
    child.stdout.on('data', c => { out += c; if (out.length > 4e6) out = out.slice(-2e6); });
    child.stderr.on('data', c => { out += c; if (out.length > 4e6) out = out.slice(-2e6); });
    child.on('error', e => { out += String(e.message); fin(127); });
    child.on('close', code => fin(code ?? 1));
  });
}
export const isTypecheck = c => /\btypecheck\b|\btsc\b/.test(c);
export const tail = (s, n = 900) => { const t = String(s || '').trim(); return t.length > n ? '...' + t.slice(-n) : t; };

// A per-task copy of the scratch check script: `node .lcv/check.mjs` prints the typecheck baseline diff and the focused checks.
export const CHECK_SCRIPT = `// written by lc (loop v3): run the task's checks in this working copy. Typecheck counts only errors that are NOT in .lcv/base-typecheck.txt.
import fs from 'node:fs'; import { spawnSync } from 'node:child_process';
const plan = JSON.parse(fs.readFileSync(new URL('./plan.json', import.meta.url), 'utf8'));
const norm = l => l.replace(/\\(\\d+,\\d+\\)/, '').replace(/:\\d+(:\\d+)?/g, '').trim();
let bad = 0;
for (const c of plan.commands) {
  const r = spawnSync(c, { shell: true, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  if (/typecheck|tsc/.test(c) && fs.existsSync(new URL('./base-typecheck.txt', import.meta.url))) {
    const base = new Set(fs.readFileSync(new URL('./base-typecheck.txt', import.meta.url), 'utf8').split('\\n').map(norm));
    const fresh = out.split('\\n').filter(l => /error TS\\d+/.test(l) && !base.has(norm(l)));
    console.log(c + ': ' + (fresh.length ? fresh.length + ' NEW error(s)\\n  ' + fresh.slice(0, 12).join('\\n  ') : 'no new errors'));
    if (fresh.length) bad++;
  } else {
    console.log(c + ': ' + (r.status === 0 ? 'exit 0' : 'exit ' + r.status + '\\n' + out.trim().split('\\n').slice(-14).join('\\n')));
    if (r.status !== 0) bad++;
  }
}
console.log(bad ? 'CHECKS: ' + bad + ' failing' : 'CHECKS: all pass');
`;
