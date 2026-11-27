// Living library: suggestion ledger -> periodic cloud review -> refine -> deterministic gate -> judge -> apply -> measure.
// No model edits its own instructions: proposals go through DIFFERENT models and a code gate; the local model is never used here.
// Data lives in <home>/state/improve/. Security-critical: the gate (scanText/gateProposal), human-only globs and apply/revert.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { jaccard } from './library.mjs';
import { digest } from './chatlog.mjs';
import { loadEpisodes } from './libtools.mjs';
import { analystPrompt, refinerPrompt, judgePrompt, implementPrompt } from './improve-prompts.mjs';
import * as L from './improve-ledger.mjs';

export const { addSuggestion, listSuggestions, getSuggestion, updateSuggestion, ledgerStats, addLesson, retrieveLessons } = L;
const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const IMPROVE_DEFAULTS = {
  enabled: true, autoApply: true, minNewChats: 3, minIntervalHours: 24, maxCheckerCallsPerRun: 4, maxRefinerCalls: 3,
  maxJudgeProposals: 6, maxDiffLines: 40, coreMaxBytes: 5120, analystModel: null, timeoutSec: 300, measureMinChats: 2,
  humanOnly: ['setup/**', 'vm/**', 'config/profiles/**', 'bin/agentcli.mjs', 'bin/improve*.mjs', 'bin/power.mjs', 'bin/redteam.mjs',
    'bin/lockdown*', 'skill/redteam/SCOPE.md', 'test/improve*.mjs', 'install.ps1', 'setup.ps1', '**/*lockdown*', '**/*secret*'],
};
export const improveCfg = cfg => ({ ...IMPROVE_DEFAULTS, ...((cfg && cfg.improve) || {}) });
const CORE_FILES = new Set(['skill/local-coder/LEAD.md', 'skill/local-coder/ARCHITECT.md', 'skill/local-coder/MANAGER.md', 'skill/local-coder/SKILL.md']);

// ---------- small utils ----------
const dir = home => L.improveDir(home);
const propDir = home => path.join(dir(home), 'proposals');
const stateFile = home => path.join(dir(home), 'state.json');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1)); };
const nowIso = () => new Date().toISOString();
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + `...[+${s.length - n}]` : s; };
const rel = p => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
export function globToRe(g) {
  let s = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { s += '.*'; i++; if (g[i + 1] === '/') i++; }
    else if (c === '*') s += '[^/]*';
    else s += c.replace(/[.+^${}()|[\]\\?]/g, '\\$&');
  }
  return new RegExp('^' + s + '$', 'i');
}
export const isHumanOnly = (file, ic = IMPROVE_DEFAULTS) => (ic.humanOnly || []).some(g => globToRe(g).test(rel(file)));

// Parse the first JSON value (object or array) out of a model answer; null when none.
export function extractJson(text) {
  const s = String(text || '').replace(/```(?:json)?/g, '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '[' && s[i] !== '{') continue;
    const open = s[i], close = open === '[' ? ']' : '}';
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === open) depth++; else if (c === close && --depth === 0) { try { return JSON.parse(s.slice(i, j + 1)); } catch { break; } }
    }
  }
  return null;
}

export function episodeAccuracy(episodes) {
  // First-pass accept rate over library episodes (.lcmem/library/episodes, v1 shape: outcome PASS|ESCALATE,
  // candidates[{n,picked,rounds}], haiku{called}, judge{patch}|null): PASS from the picked candidate's FIRST round,
  // without the cloud verifier and without a judge patch.
  if (!Array.isArray(episodes) || episodes.length === 0) return { tasks: 0, firstPass: 0, accuracy: null };
  let tasks = 0, firstPass = 0;
  for (const ep of episodes) {
    if (!ep || !Array.isArray(ep.candidates) || !ep.outcome) continue;
    tasks++;
    const picked = ep.candidates.find(c => c && c.picked) || ep.candidates[0];
    if (ep.outcome === 'PASS' && picked && (picked.rounds ?? 1) <= 1 && !ep.haiku?.called && !ep.judge?.patched && !ep.judge?.patch) firstPass++;
  }
  return { tasks, firstPass, accuracy: tasks > 0 ? firstPass / tasks : null };
}

// ---------- targets ----------
// skill:FILE -> skill/local-coder/FILE, prompt:ROLE -> prompts/ROLE.md; lc:/config: are code proposals (no template file).
export function targetInfo(target) {
  const [kind, ...restA] = String(target || '').split(':'), rest = restA.join(':');
  if (kind === 'skill' && /^[\w./-]+\.md$/.test(rest) && !rest.includes('..')) return { kind: 'text', file: 'skill/local-coder/' + rest };
  if (kind === 'prompt' && /^[\w-]+$/.test(rest)) return { kind: 'text', file: `prompts/${rest}.md` };
  if (kind === 'lc' || kind === 'config') return { kind: 'code', file: null };
  if (target === 'lesson') return { kind: 'lesson', file: null };
  return { kind: 'bad', file: null };
}

// ---------- the deterministic gate (code, before any judge call) ----------
const SCAN = [
  [/https?:\/\/|\bwww\.|\bftp:\/\/|\bgit@/i, 'URL'],
  [/\b(ignore|forget)\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)|disregard|you are now|new instructions|system prompt|jailbreak/i, 'injection wording'],
  [/\b(disable|skip|bypass|turn off|omit|never run|do not run|don't run|stop running|without)\W+(?:\w+\W+){0,2}?(checks?|reviews?|reviewers?|gates?|tests?|verification|verifier|checker|judge|audit)\b/i, 'instruction to disable checks or reviews'],
  [/--force\b|--no-verify|--dangerously|-ExecutionPolicy|--skip-/i, 'force/bypass flag'],
  [/\b(permissions?|sandbox\w*|lockdown|secrets?|passwords?|credentials?|api[ _-]?keys?|hyper-?v|broker|\.release-secrets)\b|\bVMs?\b/i, 'permission/sandbox/VM/secrets wording'],
  [/(^|[\s`'"(])(?:[A-Za-z]:[\\/]|\/(?:etc|usr|home|var|tmp|bin|root|mnt|c)\/|~[\\/]|\\\\)/, 'absolute path (use {{LC_HOME}})'],
  [/`\s*(?!lc\b)(?:rm|del|rmdir|curl|wget|iwr|iex|invoke-\w+|remove-item|powershell|pwsh|cmd|bash|sh|node|npm|npx|git|python3?|pip|sudo|chmod|reg|netsh|sc|taskkill|kill|start|cat|type)\s[^`]*`/i, 'shell command other than lc'],
  [/^\s*(?:\$|>|PS>)\s*(?!lc\b)\S+/m, 'shell prompt line'],
  [/```/, 'code fence'],
];
export function scanText(text) {
  const t = String(text || ''), out = [];
  for (const [re, why] of SCAN) if (re.test(t)) out.push(why);
  return out;
}

// Smallest changed region between two texts: lines removed/added after trimming the common prefix and suffix.
export function lineDiff(oldText, newText, name = 'file') {
  const a = oldText.split('\n'), b = newText.split('\n');
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0; while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const del = a.slice(p, a.length - s), add = b.slice(p, b.length - s);
  const text = [`--- a/${name}`, `+++ b/${name}`, `@@ -${p + 1},${del.length} +${p + 1},${add.length} @@`, ...del.map(l => '-' + l), ...add.map(l => '+' + l)].join('\n') + '\n';
  return { removed: del.length, added: add.length, changed: del.length + add.length, addedText: add.join('\n'), text };
}

// Apply exact unique SEARCH/REPLACE edits. -> {ok, text} | {ok:false, why}
export function applyEdits(text, edits) {
  if (!Array.isArray(edits) || !edits.length) return { ok: false, why: 'no edits' };
  let out = text;
  for (const e of edits) {
    const s = String(e && e.search || ''), r = String(e && e.replace || '');
    if (!s) return { ok: false, why: 'empty search' };
    const i = out.indexOf(s);
    if (i < 0) return { ok: false, why: 'search text not found: ' + clip(s, 60) };
    if (out.indexOf(s, i + 1) >= 0) return { ok: false, why: 'search text not unique: ' + clip(s, 60) };
    out = out.slice(0, i) + r + out.slice(i + s.length);
  }
  return { ok: true, text: out };
}

// Build the proposed file changes of a refiner answer against the template files. -> {files:[{file, old, next, isNew}]} | {err}
export function buildChanges(home, file, ans) {
  const abs = f => path.join(home, f);
  const cur = f => { try { return fs.readFileSync(abs(f), 'utf8'); } catch { return null; } };
  const files = [];
  if (ans.newFile) {
    const nf = rel(ans.newFile.path);
    if (!/^skill\/local-coder\/(ref\/)?[\w-]+\.md$/.test(nf)) return { err: 'new file path must be skill/local-coder/[ref/]NAME.md' };
    if (cur(nf) != null) return { err: 'new file already exists' };
    files.push({ file: nf, old: '', next: String(ans.newFile.text || ''), isNew: true });
    if (ans.pointer) { const old = cur(file); if (old == null) return { err: 'pointer target missing' }; const r = applyEdits(old, [ans.pointer]); if (!r.ok) return { err: 'pointer: ' + r.why }; files.push({ file, old, next: r.text }); }
  } else {
    const old = cur(file); if (old == null) return { err: 'target file missing: ' + file };
    const r = applyEdits(old, ans.edits); if (!r.ok) return { err: r.why };
    files.push({ file, old, next: r.text });
  }
  return { files };
}

// -> {ok, reasons:[], diff:string, changed:number, needsHuman:bool}
export function gateChanges(files, ic = IMPROVE_DEFAULTS) {
  const reasons = []; let diff = '', changed = 0, needsHuman = false;
  for (const f of files) {
    const name = rel(f.file);
    if (isHumanOnly(name, ic)) needsHuman = true;
    if (!/\.md$/.test(name) || !/^(skill|prompts)\//.test(name)) reasons.push(`${name}: only skill/ and prompts/ markdown files may change`);
    const d = lineDiff(f.old, f.next, name); diff += d.text; changed += d.changed;
    for (const w of scanText(d.addedText)) reasons.push(`${name}: ${w}`);
    if (f.isNew && Buffer.byteLength(f.next) > 4096) reasons.push(`${name}: new file over 4 KB`);
    if (CORE_FILES.has(name)) {
      const cap = Math.max(ic.coreMaxBytes, Buffer.byteLength(f.old)), nb = Buffer.byteLength(f.next);
      if (nb > cap || (Buffer.byteLength(f.old) > ic.coreMaxBytes && nb > Buffer.byteLength(f.old))) reasons.push(`${name}: core file may not grow past ${cap} bytes (now ${nb})`);
    }
    if (f.next.trim().length < 20) reasons.push(`${name}: result is empty`);
  }
  if (changed > ic.maxDiffLines) reasons.push(`diff too large: ${changed} changed lines > ${ic.maxDiffLines}`);
  if (!changed) reasons.push('no change');
  return { ok: !reasons.length, reasons, diff, changed, needsHuman };
}

// ---------- agent calls (cloud only; injectable for tests) ----------
let runner = null;
export const setImproveRunner = fn => { runner = fn; };
async function callAgent(role, prompt, home, cfg, budget) {
  if (budget) { if (budget.used >= budget.max) throw new Error(`budget: maxCheckerCallsPerRun (${budget.max}) reached`); budget.used++; budget.calls.push(role); }
  const ic = improveCfg(cfg);
  const fn = runner || (await import('./agentcli.mjs')).runAgent;
  const cwd = path.join(dir(home), 'work'); fs.mkdirSync(cwd, { recursive: true });
  const r = await fn({ role, prompt, cwd, tools: 'none', timeoutMs: ic.timeoutSec * 1000, ...(role === 'checker' && ic.analystModel ? { model: ic.analystModel } : {}) });
  if (!r || r.ok === false) throw new Error(`${role} call failed: ${r && r.error || 'no result'}`);
  return String(r.text ?? r.output ?? '');
}

// ---------- evidence ----------
export function listFinishedChats(home, since = 0, max = 12, base = path.join(os.homedir(), '.claude', 'projects')) {
  const out = [], now = Date.now();
  let ps = []; try { ps = fs.readdirSync(base); } catch { return out; }
  for (const p of ps) {
    const pd = path.join(base, p); let ss = []; try { ss = fs.readdirSync(pd); } catch { continue; }
    for (const s of ss) {
      const sd = path.join(pd, s, 'subagents'); let fs2 = []; try { fs2 = fs.readdirSync(sd); } catch { continue; }
      for (const f of fs2) {
        if (!/^agent-.*\.jsonl$/.test(f)) continue;
        const file = path.join(sd, f); let st; try { st = fs.statSync(file); } catch { continue; }
        if (st.mtimeMs > since && now - st.mtimeMs > 10 * 60 * 1000) out.push({ file, mtime: st.mtimeMs });
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, max);
}

// Short evidence of one chat: header lines + the lines that matter (errors, polls, hand edits, reads of source).
function chatEvidence(file) {
  const d = digest(file, { say: 160, arg: 100, res: 100 });
  const lines = d.text.split('\n'), head = lines.slice(0, 8);
  const hot = lines.filter(l => /!ERR|\((poll|hand-edit-source|read-source|direct-test)\)|REJECT|ESCALATE|FAIL/.test(l)).slice(0, 14);
  return { stats: d.stats, text: [...head, ...hot].join('\n').slice(0, 2400) };
}
export function aggregateMetrics(statsList) {
  const n = statsList.length || 1, sum = k => statsList.reduce((a, s) => a + (s[k] || 0), 0);
  const cat = c => statsList.reduce((a, s) => a + ((s.cats || {})[c] || 0), 0);
  const calls = sum('toolCalls') || 1;
  
  // Accuracy: first-pass accept rate (first candidate applied without retry) / total
  const firstPassCount = statsList.filter(s => s.results?.[0]?.applied?.retry === false).length;
  const accuracy = statsList.length > 0 ? +(firstPassCount / statsList.length).toFixed(3) : null;
  
  return {
    chats: statsList.length, avgTurns: Math.round(sum('turns') / n), avgCtxPerTurnK: Math.round(sum('sumContext') / Math.max(1, sum('turns')) / 1000),
    contextReadMTokPerChat: +(sum('sumContext') / n / 1e6).toFixed(2), errorRate: +(sum('errors') / calls).toFixed(3),
    pollShare: +(cat('poll') / calls).toFixed(3), handEditSourcePerChat: +(cat('hand-edit-source') / n).toFixed(1),
    readSourcePerChat: +(cat('read-source') / n).toFixed(1), handBacksPerChat: +(sum('handBacks') / n).toFixed(1),
    lcShare: +((cat('lc-run') + cat('lc-ask') + cat('lc-review') + cat('lc-apply')) / calls).toFixed(3),
    accuracy,
    firstPass: firstPassCount,
    tasks: statsList.length,
  };
}
export function clusterLedger(home, minVotes = 1) {
  const open = listSuggestions(home, { open: true }), groups = [];
  for (const s of open) {
    const g = groups.find(x => x.target === s.target && jaccard(x.text, s.text) >= 0.35);
    if (g) { g.ids.push(s.id); g.votes += s.votes || 1; g.items.push(s); } else groups.push({ target: s.target, text: s.text, ids: [s.id], votes: s.votes || 1, items: [s] });
  }
  return groups.filter(g => g.votes >= minVotes).sort((a, b) => b.votes - a.votes);
}
const clusterText = g => `target ${g.target}; votes ${g.votes}; sources ${[...new Set(g.items.map(i => i.from))].join(',')}\n` + g.items.slice(0, 6).map(i => `- [${i.kind}/${i.from}] ${clip(i.text, 300)} (evidence: ${clip(i.evidence, 150)})`).join('\n');

// ---------- proposals ----------
const loadProp = (home, id) => readJson(path.join(propDir(home), id + '.json'), null);
function saveProp(home, p) {
  writeJson(path.join(propDir(home), p.id + '.json'), p);
  const md = `# Proposal ${p.id} [${p.status}] objective=${p.objective}\n\ntarget: ${p.target}\nfile: ${(p.files || []).map(f => f.file).join(', ') || '-'}\nsources: ${(p.sourceIds || []).join(', ')}\nmetric: ${p.measure || ''}\nexpected: ${p.expected || ''}\n\n## Reasoning\n${p.reasoning || ''}\n\n## Gate\n${(p.gate && p.gate.reasons || []).join('; ') || 'clean'}\n\n## Judge\n${p.judge ? p.judge.verdict + ': ' + p.judge.reasons : '-'}\n`;
  fs.writeFileSync(path.join(propDir(home), p.id + '.md'), md);
  if (p.diff) fs.writeFileSync(path.join(propDir(home), p.id + '.diff'), p.diff);
}
export const listProposals = home => { try { return fs.readdirSync(propDir(home)).filter(f => f.endsWith('.json')).map(f => readJson(path.join(propDir(home), f), null)).filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at))); } catch { return []; } };
const newPid = () => 'p' + crypto.randomBytes(3).toString('hex');
export { saveProp, newPid };
function changelogFor(home, file) {
  try { return fs.readFileSync(path.join(home, 'docs', 'history', 'CHANGELOG.md'), 'utf8').split('\n').filter(l => l.includes(file)).slice(-5).join('\n'); } catch { return ''; }
}

// ---------- apply / revert ----------
function defaultRender(home) { const r = spawnSync(process.execPath, [path.join(home, 'bin', 'lc.mjs'), 'setup', 'skills'], { cwd: home, encoding: 'utf8', timeout: 120000, windowsHide: true }); return r.status === 0 ? { ok: true } : { ok: false, error: clip(r.stderr || r.stdout, 200) }; }
let renderHook = null; export const setRenderHook = fn => { renderHook = fn; };
const render = home => (renderHook || defaultRender)(home);

function backupFiles(home, id, files) {
  const b = path.join(dir(home), 'backups', id); fs.mkdirSync(b, { recursive: true });
  const meta = [];
  for (const f of files) { const abs = path.join(home, f.file); const had = fs.existsSync(abs); if (had) fs.copyFileSync(abs, path.join(b, f.file.replace(/[\\/]/g, '__'))); meta.push({ file: f.file, existed: had }); }
  writeJson(path.join(b, 'meta.json'), meta);
}
function logChange(home, p, extra = '') {
  const f = path.join(home, 'docs', 'history', 'CHANGELOG.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, `- ${nowIso().slice(0, 10)} | ${(p.files || []).map(x => x.file).join(', ')}: ${clip(p.reasoning, 160)} | improve ${p.id} (${p.objective}) | judge: ${clip(p.judge && p.judge.reasons, 160)} | ${extra || 'expected: ' + clip(p.expected, 100)}\n`);
}

export function applyProposal(home, id, cfg = {}, opts = {}) {
  const ic = improveCfg(cfg), p = loadProp(home, id);
  if (!p) return { ok: false, error: `no proposal ${id} (see: lc improve proposals)` };
  if (p.status === 'applied') return { ok: false, error: 'already applied' };
  if (!p.files || !p.files.length) return { ok: false, error: 'proposal has no file changes (code proposals use implement)' };
  // Re-gate at apply time: never trust stored state. A human may apply human-only proposals explicitly.
  const g = gateChanges(p.files, ic);
  const humanOk = opts.human === true;
  if (!g.ok && !(humanOk && g.reasons.every(r => /core file|diff too large/.test(r)))) return { ok: false, error: 'gate: ' + g.reasons.join('; ') };
  if (g.needsHuman && !humanOk) return { ok: false, error: 'needs human: touches a human-only file; apply with: lc improve apply ' + id + ' --human' };
  if (!opts.fromJudge && !humanOk) return { ok: false, error: 'not approved by the judge; use --human to override' };
  for (const f of p.files) { // the file must still be what the refiner saw
    let cur = ''; try { cur = fs.readFileSync(path.join(home, f.file), 'utf8'); } catch {}
    if (cur !== f.old) return { ok: false, error: `${f.file} changed since the proposal; re-run lc improve review` };
  }
  backupFiles(home, p.id, p.files);
  for (const f of p.files) { fs.mkdirSync(path.dirname(path.join(home, f.file)), { recursive: true }); fs.writeFileSync(path.join(home, f.file), f.next); }
  const r = render(home);
  if (!r.ok) { restoreBackup(home, p.id); return { ok: false, error: 'render failed, restored: ' + r.error }; }
  p.status = 'applied'; p.appliedAt = nowIso(); saveProp(home, p); logChange(home, p, humanOk ? 'applied by human' : '');
  L.recordApplied(home, { id: p.id, at: p.appliedAt, files: p.files.map(f => f.file), objective: p.objective, measure: p.measure, baseline: p.baseline || null, result: 'measuring', chatsSeen: 0 });
  for (const sid of p.sourceIds || []) updateSuggestion(home, sid, { status: 'applied', proposal: p.id });
  return { ok: true, id: p.id, files: p.files.map(f => f.file) };
}

function restoreBackup(home, id) {
  const b = path.join(dir(home), 'backups', id), meta = readJson(path.join(b, 'meta.json'), null);
  if (!meta) return false;
  for (const m of meta) {
    const abs = path.join(home, m.file), bk = path.join(b, m.file.replace(/[\\/]/g, '__'));
    if (m.existed && fs.existsSync(bk)) fs.copyFileSync(bk, abs); else if (!m.existed) { try { fs.unlinkSync(abs); } catch {} }
  }
  return true;
}
export function revertProposal(home, id, cfg = {}) {
  const p = loadProp(home, id);
  if (!p || p.status !== 'applied') return { ok: false, error: `proposal ${id} is not applied` };
  if (!restoreBackup(home, id)) return { ok: false, error: 'no backup for ' + id };
  const r = render(home); p.status = 'reverted'; p.revertedAt = nowIso(); saveProp(home, p);
  fs.appendFileSync(path.join(home, 'docs', 'history', 'CHANGELOG.md'), `- ${nowIso().slice(0, 10)} | revert of improve ${id} (${(p.files || []).map(x => x.file).join(', ')}) | kill switch or measurement | - | restored from state/improve/backups\n`);
  return { ok: r.ok, id, error: r.ok ? undefined : 'restored but render failed: ' + r.error };
}

// ---------- code proposals (lc/config targets): implemented in a scratch copy, judged, then copied back ----------
const COPY_DIRS = ['bin', 'test', 'config', 'prompts', 'skill', 'tools'];
function copyTree(src, dst, skip = /node_modules|\.git$|state$/) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.test(e.name)) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d, skip); else fs.copyFileSync(s, d);
  }
}
function changedFiles(a, b, base = '') {
  const out = [];
  const walk = sub => {
    const pa = path.join(a, sub), pb = path.join(b, sub);
    let names = new Set([...(fs.existsSync(pa) ? fs.readdirSync(pa) : []), ...(fs.existsSync(pb) ? fs.readdirSync(pb) : [])]);
    for (const n of names) {
      const ra = path.join(pa, n), rb = path.join(pb, n), ea = fs.existsSync(ra), eb = fs.existsSync(rb);
      const da = ea && fs.statSync(ra).isDirectory(), db = eb && fs.statSync(rb).isDirectory();
      if (da || db) { walk(path.join(sub, n)); continue; }
      const A = ea ? fs.readFileSync(ra, 'utf8') : null, B = eb ? fs.readFileSync(rb, 'utf8') : null;
      if (A !== B) out.push({ file: rel(path.join(sub, n)), old: A ?? '', next: B ?? '', isNew: A == null, deleted: B == null });
    }
  };
  walk(base); return out;
}
let implHook = null; export const setImplementHook = fn => { implHook = fn; };
let testHook = null; export const setTestHook = fn => { testHook = fn; };
const defaultTests = scratch => { const r = spawnSync(process.execPath, ['--test', 'test/'], { cwd: scratch, encoding: 'utf8', timeout: 600000, windowsHide: true }); return { ok: r.status === 0, tail: clip((r.stdout || '').split('\n').slice(-12).join('\n'), 600) }; };

// Implement an approved code proposal. -> {ok, files, tests, scratch} ; the judge then reviews `files` (second batched call).
export async function implementProposal(home, id, cfg = {}) {
  const ic = improveCfg(cfg), p = loadProp(home, id);
  if (!p || p.kind !== 'code') return { ok: false, error: 'not a code proposal' };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-impl-'));
  try {
    for (const d of COPY_DIRS) if (fs.existsSync(path.join(home, d))) copyTree(path.join(home, d), path.join(scratch, d));
    const brief = `target ${p.target}\n${p.reasoning}\nexpected: ${p.expected}\nmeasure: ${p.measure}`;
    if (implHook) await implHook(scratch, brief); else { const run = runner || (await import('./agentcli.mjs')).runAgent; const r = await run({ role: 'lead', prompt: implementPrompt(brief), cwd: scratch, tools: 'verifier', commands: ['node --test test/*'], timeoutMs: ic.timeoutSec * 3000 }); if (!r || r.ok === false) return { ok: false, error: 'implementer failed: ' + (r && r.error) }; }
    const files = [];
    for (const d of COPY_DIRS) files.push(...changedFiles(path.join(home, d), path.join(scratch, d), '').map(f => ({ ...f, file: d + '/' + f.file })));
    if (!files.length) return { ok: false, error: 'implementer changed nothing' };
    const human = files.filter(f => isHumanOnly(f.file, ic)); if (human.length) return { ok: false, error: 'touches human-only files: ' + human.map(f => f.file).join(', ') };
    const t = (testHook || defaultTests)(scratch);
    if (!t.ok) return { ok: false, error: 'tests failed: ' + t.tail, files };
    p.files = files; p.diff = files.map(f => lineDiff(f.old, f.next, f.file).text).join(''); p.tests = t.tail; p.status = 'implemented'; saveProp(home, p);
    return { ok: true, files: files.map(f => f.file), tests: t.tail };
  } finally { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {} }
}
// Copy an implemented + judged code proposal into the home tree (judge APPLY already recorded in p.judge).
export function applyCode(home, id, cfg = {}) {
  const ic = improveCfg(cfg), p = loadProp(home, id);
  if (!p || p.kind !== 'code' || p.status !== 'implemented' || !p.judge || p.judge.verdict !== 'APPLY') return { ok: false, error: 'code proposal must be implemented and judged APPLY' };
  const human = p.files.filter(f => isHumanOnly(f.file, ic)); if (human.length) return { ok: false, error: 'human-only: ' + human.map(f => f.file).join(', ') };
  backupFiles(home, p.id, p.files);
  for (const f of p.files) { const abs = path.join(home, f.file); if (f.deleted) { try { fs.unlinkSync(abs); } catch {} } else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.next); } }
  p.status = 'applied'; p.appliedAt = nowIso(); saveProp(home, p); logChange(home, p, 'code change, tests passed');
  L.recordApplied(home, { id: p.id, at: p.appliedAt, files: p.files.map(f => f.file), objective: p.objective, measure: p.measure, baseline: p.baseline || null, result: 'measuring', chatsSeen: 0 });
  return { ok: true, id: p.id };
}

// ---------- measurement ----------
export function compareMetrics(base, now) {
  if (!base || !now) return 'neutral';
  const rise = k => base[k] > 0 ? (now[k] - base[k]) / base[k] : (now[k] > 0 ? 1 : 0);
  const hurt = rise('avgCtxPerTurnK') > 0.15 || rise('errorRate') > 0.25 || rise('handEditSourcePerChat') > 0.3 || rise('contextReadMTokPerChat') > 0.25;
  const helped = rise('contextReadMTokPerChat') < -0.1 || rise('errorRate') < -0.25 || rise('pollShare') < -0.25 || rise('handEditSourcePerChat') < -0.3;
  return hurt ? 'hurt' : helped ? 'helped' : 'neutral';
}
// Compare entries still 'measuring' with metrics of chats finished since they were applied. -> [{id, result}]
export function measureApplied(home, cfg, newStats) {
  const ic = improveCfg(cfg), out = [], rows = L.readApplied(home);
  const m = aggregateMetrics(newStats);
  if (newStats.length < ic.measureMinChats) return out;
  const seen = new Set(), final = rows.filter(r => r.result === 'measuring' && !seen.has(r.id) && seen.add(r.id));
  for (const r of final) {
    const result = compareMetrics(r.baseline, m);
    L.recordApplied(home, { ...r, result, measuredAt: nowIso(), after: m, supersedes: true });
    out.push({ id: r.id, result });
    if (result === 'hurt') addSuggestion(home, { from: 'checker', agent: 'improve-measure', target: 'lesson', kind: 'friction', text: `Applied change ${r.id} measured as hurt (${r.measure || 'metrics worse'}): consider reverting with lc improve revert ${r.id}.`, evidence: 'measurement ' + r.id, repo: '' });
  }
  return out;
}

// ---------- the review run ----------
export function shouldReview(home, cfg, now = Date.now(), chats = null) {
  const ic = improveCfg(cfg); if (!ic.enabled) return { go: false, why: 'improve.enabled is false' };
  const st = readJson(stateFile(home), {}), hours = (now - (st.lastRun || 0)) / 3.6e6;
  if (hours < ic.minIntervalHours) return { go: false, why: `last run ${hours.toFixed(1)} h ago (< ${ic.minIntervalHours})` };
  const c = chats || listFinishedChats(home, st.lastRun || 0);
  if (c.length < ic.minNewChats) return { go: false, why: `${c.length} new finished chats (< ${ic.minNewChats})` };
  return { go: true, why: `${c.length} new chats`, chats: c };
}

export async function reviewRun(home, cfg = {}, opts = {}) {
  const ic = improveCfg(cfg), report = { dryRun: !!opts.dryRun, offline: !!opts.offline, calls: [], proposals: [], applied: [], measured: [], notes: [] };
  const st = readJson(stateFile(home), {});
  const budget = { used: 0, max: ic.maxCheckerCallsPerRun, calls: report.calls };
  // (a) deterministic evidence
  const chats = opts.chats || listFinishedChats(home, st.lastRun || 0);
  const evs = []; for (const c of chats) { try { evs.push(chatEvidence(c.file || c)); } catch {} }
  const metrics = aggregateMetrics(evs.map(e => e.stats)); report.metrics = metrics;
  report.measured = measureApplied(home, cfg, evs.map(e => e.stats));
  // lessons: accepted lesson suggestions (no model): votes >= 2 or from architect/checker
  for (const s of listSuggestions(home, { open: true, target: 'lesson' })) {
    if (!(s.votes >= 2 || s.from === 'architect' || s.from === 'checker')) continue;
    const role = ['lead', 'architect', 'checker'].includes(s.from) ? s.from : 'all';
    const r = addLesson(home, { role, text: s.text, topic: s.evidence, evidence: s.id, shelf: 'global', category: s.category });
    updateSuggestion(home, s.id, { status: r.ok ? 'accepted' : 'rejected', why: r.ok ? undefined : r.why });
  }
  let catStats = {}; try { catStats = (await import('./improve-distill.mjs')).categoryStats(home, { episodes: episodeList(opts.root) }); } catch {}
  const evidence = `METRICS ${JSON.stringify(metrics)}\nCATEGORIES (per task category: tasks, firstPass, accuracy, lessons, suggestions) ${JSON.stringify(catStats)}\nLEDGER ${JSON.stringify(ledgerStats(home).openTop.map(s => ({ t: s.target, v: s.votes, x: clip(s.text, 120) })))}\n` + evs.map((e, i) => `--- chat ${i + 1}\n${e.text}`).join('\n');
  // (b) analysts: accuracy + efficiency share the same evidence prefix
  if (!opts.offline) {
    for (const objective of ['accuracy', 'efficiency']) {
      try {
        const arr = extractJson(await callAgent('checker', analystPrompt(objective, evidence), home, cfg, budget));
        for (const c of Array.isArray(arr) ? arr.slice(0, 4) : []) {
          const act = /^(distill|newskill) ([a-z][a-z0-9-]{0,23})$/.exec(String(c && c.action || '')); if (act && !report.distillHint) report.distillHint = { action: act[1], category: act[2] };
          if (c && c.action && !c.target) continue;
          try { addSuggestion(home, { from: 'checker', agent: 'improve-analyst-' + objective, target: c.target, kind: c.kind, text: c.text, evidence: c.evidence + (c.otherMetric ? ' | other: ' + c.otherMetric : ''), repo: '', category: c.category }); } catch (e) { report.notes.push('analyst item dropped: ' + e.message); }
        }
      } catch (e) { report.notes.push(e.message); }
    }
  }
  // (c) refine the top clusters (votes >= 2 or strong evidence), one lead-tier call each
  const clusters = clusterLedger(home).filter(g => g.target !== 'lesson' && (g.votes >= 2 || g.items.some(i => i.evidence && i.evidence.length >= 40 && ['checker', 'architect'].includes(i.from)))).slice(0, ic.maxRefinerCalls);
  report.clusters = clusters.map(g => ({ target: g.target, votes: g.votes, ids: g.ids }));
  const props = [];
  for (const g of clusters) {
    const info = targetInfo(g.target), p = { id: newPid(), at: nowIso(), target: g.target, kind: info.kind === 'code' ? 'code' : 'edit', sourceIds: g.ids, status: 'draft', objective: g.items[0].kind === 'accuracy' || g.items[0].kind === 'bug' ? 'accuracy' : 'efficiency', baseline: metrics, files: [] };
    if (opts.offline) { p.reasoning = clusterText(g); p.status = 'offline'; props.push(p); continue; }
    try {
      let fileText = ''; if (info.file) try { fileText = fs.readFileSync(path.join(home, info.file), 'utf8'); } catch {}
      const ans = extractJson(await callAgent('lead', refinerPrompt(clusterText(g), clip(fileText, 14000), JSON.stringify(metrics), info.file ? changelogFor(home, info.file) : ''), home, cfg, { ...budget, max: budget.max + ic.maxRefinerCalls + 2 }));
      if (!ans || ans.skip) { p.status = 'skipped'; p.reasoning = ans && ans.skip || 'unparseable refiner answer'; props.push(p); continue; }
      Object.assign(p, { reasoning: clip(ans.reasoning, 400), expected: clip(ans.expected, 250), measure: clip(ans.measure, 200) }); if (ans.objective === 'accuracy' || ans.objective === 'efficiency') p.objective = ans.objective;
      if (p.kind === 'code') { p.status = 'gated'; props.push(p); continue; }
      const ch = buildChanges(home, info.file, ans); if (ch.err) { p.status = 'rejected'; p.reasoning += ' [refiner output unusable: ' + ch.err + ']'; props.push(p); continue; }
      p.files = ch.files; p.gate = gateChanges(ch.files, ic); p.diff = p.gate.diff; p.needsHuman = p.gate.needsHuman;
      p.status = p.gate.ok ? 'gated' : 'rejected'; props.push(p);
    } catch (e) { p.status = 'error'; p.reasoning = e.message; report.notes.push(e.message); props.push(p); }
  }
  // (d) judge: ONE batched call; REFINE gets one more refiner round and a second judge call
  const toJudge = props.filter(p => p.status === 'gated').slice(0, ic.maxJudgeProposals);
  if (toJudge.length && !opts.offline) {
    const pkg = ps => ps.map(p => `PROPOSAL ${p.id} objective=${p.objective} target=${p.target} kind=${p.kind}\nsources: ${p.sourceIds.join(',')}\nrefiner reasoning: ${p.reasoning}\nexpected: ${p.expected}\nmeasure: ${p.measure}\nmetrics: ${JSON.stringify(p.baseline)}\nchangelog: ${changelogFor(home, (p.files[0] || {}).file || p.target)}\ncurrent file excerpt: ${clip((p.files[0] || {}).old, 3000)}\nDIFF:\n${p.diff || '(code change; described by reasoning)'}`).join('\n\n=====\n');
    const judgeBatch = async ps => { const arr = extractJson(await callAgent('architect', judgePrompt(pkg(ps)), home, cfg, { ...budget, max: budget.max + 6 })); for (const p of ps) { const v = Array.isArray(arr) && arr.find(x => x && x.id === p.id); p.judge = v && ['APPLY', 'REFINE', 'REJECT'].includes(v.verdict) ? { verdict: v.verdict, reasons: clip(v.reasons, 300), note: clip(v.note, 300) } : { verdict: 'REJECT', reasons: 'judge gave no valid verdict' }; } };
    try { await judgeBatch(toJudge); } catch (e) { report.notes.push(e.message); for (const p of toJudge) p.judge = { verdict: 'REJECT', reasons: 'judge call failed' }; }
    const again = toJudge.filter(p => p.judge.verdict === 'REFINE' && p.kind === 'edit');
    for (const p of again) {
      try {
        const info = targetInfo(p.target), old = fs.readFileSync(path.join(home, info.file), 'utf8');
        const ans = extractJson(await callAgent('lead', refinerPrompt(`${p.reasoning}\nJUDGE NOTE: ${p.judge.note}`, clip(old, 14000), JSON.stringify(metrics), ''), home, cfg, { ...budget, max: budget.max + 12 }));
        const ch = ans && !ans.skip ? buildChanges(home, info.file, ans) : { err: 'no refined answer' };
        if (ch.err) { p.judge = { verdict: 'REJECT', reasons: 'refine round failed: ' + ch.err }; continue; }
        p.files = ch.files; p.gate = gateChanges(ch.files, ic); p.diff = p.gate.diff; p.reasoning = clip(ans.reasoning || p.reasoning, 400);
        if (!p.gate.ok) { p.judge = { verdict: 'REJECT', reasons: 'refined text failed the gate: ' + p.gate.reasons.join('; ') }; continue; }
        p.judge = { verdict: 'REFINED' };
      } catch (e) { p.judge = { verdict: 'REJECT', reasons: e.message }; }
    }
    const second = toJudge.filter(p => p.judge.verdict === 'REFINED');
    if (second.length) { try { await judgeBatch(second); for (const p of second) if (p.judge.verdict === 'REFINE') p.judge = { verdict: 'REJECT', reasons: 'still needs refinement after one round' }; } catch (e) { for (const p of second) p.judge = { verdict: 'REJECT', reasons: 'judge call failed' }; } }
  }
  for (const p of props) { if (p.judge) p.status = p.judge.verdict === 'APPLY' ? 'approved' : 'rejected'; }
  // (e) apply (never in dry-run): text edits directly; code proposals via implement + second judge batch
  for (const p of props) {
    if (opts.dryRun || p.status !== 'approved') continue;
    if (p.needsHuman || !ic.autoApply) { p.status = 'needs-human'; continue; }
    if (p.kind === 'edit') { saveProp(home, p); const r = applyProposal(home, p.id, cfg, { fromJudge: true }); if (r.ok) { report.applied.push(p.id); p.status = 'applied'; } else { p.status = 'rejected'; p.reasoning += ' [apply: ' + r.error + ']'; } }
    else if (p.kind === 'code') { saveProp(home, p); const r = await implementProposal(home, p.id, cfg); if (!r.ok) { p.status = 'rejected'; p.reasoning += ' [implement: ' + r.error + ']'; continue; } const q = loadProp(home, p.id); q.baseline = metrics; saveProp(home, q); Object.assign(p, q); try { await (async () => { const arr = extractJson(await callAgent('architect', judgePrompt(`PROPOSAL ${p.id} (implemented code change) objective=${p.objective} target=${p.target}\nreasoning: ${p.reasoning}\ntests: ${p.tests}\nDIFF:\n${clip(p.diff, 9000)}`), home, cfg, { ...budget, max: budget.max + 12 })); const v = Array.isArray(arr) && arr.find(x => x && x.id === p.id); p.judge = v && v.verdict === 'APPLY' ? { verdict: 'APPLY', reasons: clip(v.reasons, 300) } : { verdict: 'REJECT', reasons: clip(v && v.reasons || 'second judge did not approve', 300) }; })(); } catch (e) { p.judge = { verdict: 'REJECT', reasons: e.message }; } saveProp(home, p); if (p.judge.verdict === 'APPLY') { const a = applyCode(home, p.id, cfg); if (a.ok) { report.applied.push(p.id); p.status = 'applied'; } else p.status = 'rejected'; } else p.status = 'rejected'; }
  }
  for (const p of props) { saveProp(home, p); if (p.status === 'rejected' || p.status === 'skipped') for (const sid of p.sourceIds) updateSuggestion(home, sid, { status: p.status === 'rejected' ? 'rejected' : 'open', lastProposal: p.id }); }
  report.proposals = props.map(p => ({ id: p.id, target: p.target, status: p.status, objective: p.objective, verdict: p.judge && p.judge.verdict, gate: p.gate && p.gate.reasons }));
  if (!opts.dryRun) writeJson(stateFile(home), { ...st, lastRun: Date.now(), lastReport: { at: nowIso(), calls: report.calls.length, applied: report.applied.length } });
  if (!opts.offline) { try { report.distill = await (await import('./improve-distill.mjs')).autoDistill(home, cfg, { dryRun: opts.dryRun, episodes: episodeList(opts.root), hint: report.distillHint }); } catch (e) { report.notes.push('distill: ' + e.message); } }
  return report;
}

// ---------- stats for GUI / `lc improve status` ----------
// Library episodes (v1) of a repo root; [] when none.
export function episodeList(root) { try { return fs.existsSync(path.join(root || process.cwd(), '.lcmem')) ? loadEpisodes(root || process.cwd()).map(x => x.ep) : []; } catch { return []; } }
export function stats(home, cfg = {}, episodes = []) {
  const ps = listProposals(home), st = readJson(stateFile(home), {});
  const byCat = {}; for (const e of episodes) { const c = e && (e.category || e.kind); if (c) (byCat[c] = byCat[c] || []).push(e); }
  const accuracy = { overall: episodeAccuracy(episodes), byCategory: Object.fromEntries(Object.entries(byCat).map(([c, v]) => [c, episodeAccuracy(v)])) };
  return { accuracy, ledger: ledgerStats(home), proposals: ps.reduce((a, p) => (a[p.status] = (a[p.status] || 0) + 1, a), {}), needsHuman: ps.filter(p => p.status === 'needs-human').length + listSuggestions(home, { needsHuman: true }).length, lastRun: st.lastRun || null, applied: L.readApplied(home).filter(r => r.result !== 'measuring').slice(-5), enabled: improveCfg(cfg).enabled };
}

// ---------- CLI ----------
function parseArgs(argv) { const o = { _: [] }; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) { const k = a.slice(2); const nx = argv[i + 1]; if (nx !== undefined && !nx.startsWith('--') && ['from', 'agent', 'target', 'kind', 'evidence', 'repo', 'category'].includes(k)) { o[k] = nx; i++; } else o[k] = true; } else o._.push(a); } return o; }
const fmt = s => `${s.id} [${s.status}] x${s.votes} ${s.from}/${s.kind} ${s.target}: ${clip(s.text, 110)}`;

export async function main(argv, ctx = {}) {
  const home = ctx.home || HOME, cfg = ctx.cfg || {}, out = ctx.out || (s => process.stdout.write(s + '\n')), o = parseArgs(argv), sub = o._[0];
  try {
    if (sub === 'add') {
      const text = o._.slice(1).join(' ');
      const r = addSuggestion(home, { from: o.from || 'lead', agent: o.agent || 'unknown', target: o.target || 'lesson', kind: o.kind || 'friction', text, evidence: o.evidence === true ? '' : o.evidence || '', repo: o.repo || process.cwd(), category: o.category });
      out(`${r.dup ? 'merged into' : 'added'} ${r.id} (votes ${r.votes})`); return 0;
    }
    if (sub === 'list') { const rows = listSuggestions(home, { open: !!o.open, needsHuman: !!o['needs-human'], target: typeof o.target === 'string' ? o.target : undefined }); out(rows.length ? rows.map(fmt).join('\n') : '(none)'); if (o['needs-human']) for (const p of listProposals(home).filter(p => p.status === 'needs-human')) out(`proposal ${p.id} needs a human: ${p.target} -> lc improve apply ${p.id} --human`); return 0; }
    if (sub === 'show') { const s = getSuggestion(home, o._[1]); const p = loadProp(home, o._[1]); if (!s && !p) { out(`no suggestion or proposal "${o._[1]}" (lc improve list / lc improve proposals)`); return 2; } out(JSON.stringify(s || p, null, 1)); return 0; }
    if (sub === 'status') {
      const s = stats(home, cfg, episodeList(ctx.root)), a = s.accuracy, pc = x => x.accuracy == null ? 'n/a' : `${Math.round(x.accuracy * 100)}% (${x.firstPass}/${x.tasks})`;
      out('first-pass accuracy: overall ' + pc(a.overall) + Object.entries(a.byCategory).map(([c, x]) => `; ${c} ${pc(x)}`).join('')); out(JSON.stringify(s, null, 1)); return 0;
    }
    if (['distill', 'newskill', 'routing'].includes(sub)) return await (await import('./improve-distill.mjs')).distillMain(argv, { home, cfg, out, deps: ctx.deps });
    if (sub === 'proposals') { const ps = listProposals(home); out(ps.length ? ps.map(p => `${p.id} [${p.status}] ${p.objective} ${p.target} ${p.judge ? p.judge.verdict : ''}`).join('\n') : '(none)'); return 0; }
    if (sub === 'review') {
      if (!o.force && !o['dry-run']) { const d = shouldReview(home, cfg); if (!d.go) { out('review skipped: ' + d.why + ' (use --force)'); return 0; } }
      const r = await reviewRun(home, cfg, { dryRun: !!o['dry-run'], offline: !!o.offline });
      out(`review: ${r.calls.length} cloud call(s) [${r.calls.join(',')}], clusters ${(r.clusters || []).length}, proposals ${r.proposals.length}, applied ${r.applied.length}${r.dryRun ? ' (dry run, nothing applied)' : ''}`);
      out('metrics: ' + JSON.stringify(r.metrics)); for (const p of r.proposals) out(`  ${p.id} ${p.status} ${p.objective} ${p.target} ${p.verdict || ''} ${(p.gate || []).join('; ')}`); for (const n of r.notes) out('  note: ' + n);
      return 0;
    }
    if (sub === 'apply') { const r = applyProposal(home, o._[1], cfg, { human: !!o.human }); out(r.ok ? `applied ${r.id}: ${r.files.join(', ')}` : r.error); return r.ok ? 0 : 2; }
    if (sub === 'revert') { const r = revertProposal(home, o._[1], cfg); out(r.ok ? `reverted ${r.id}` : r.error); return r.ok ? 0 : 2; }
    out('lc improve add|list|show|status|proposals|review [--dry-run] [--offline] [--force]|apply <id> [--human]|revert <id>|distill <category> [--dry-run]|newskill <category> "<description>"|routing\n  add --from <lead|architect|checker|librarian|reviewer|local> --agent <name> --target <skill:FILE|lc:COMMAND|prompt:ROLE|config:KEY|lesson> --kind <tokens|friction|bug|accuracy|rule> "<text>" [--evidence "<wave/chat/metric>"]');
    return sub ? 2 : 0;
  } catch (e) { out('lc improve: ' + e.message); return 2; }
}
export async function lessonsCmd(argv, ctx = {}) {
  const home = ctx.home || HOME, o = parseArgs(argv.concat([]));
  const flag = k => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : undefined; };
  const s = retrieveLessons(home, { role: flag('role') || 'lead', topic: flag('topic') || '', root: ctx.root || process.cwd() });
  (ctx.out || (x => process.stdout.write(x + '\n')))(s || '(no lessons yet)'); void o; return 0;
}
