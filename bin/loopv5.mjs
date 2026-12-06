// lc loop v5 "lean": pure helpers (no lc.mjs import). One local writer with leeway -> own checks (+1 fix round) -> ONE Haiku pass per
// group of related diffs (reviews AND edits in a scratch tree, repair never reject) -> Sonnet lead edits only what Haiku could not settle.
// Orchestration is in chainv5.mjs. Select with `lc run <wave> --loop v5` or config `"loop": "v5"`; `--loop v4` stays available.
import fs from 'node:fs';
import path from 'node:path';

export const V5_DEFAULTS = {
  writerMaxTokens: 32000, writerExploreCalls: 30, graceReads: 6, temperature: 0.6, fixRounds: 1, maxChainTokens: 300000, maxAttempts: 3,
  cards: true, cardsMaxChars: 5000, haikuGroup: true, groupMax: 5, groupWindowSec: 60, groupTimeoutSec: 900, groupMaxDiffChars: 60000, haikuTakesNoDraft: false,
  // brief 208: writer budget nudge; Haiku cap (rewrite-class drafts go straight to the lead; per-group turn/cost caps, 0 = off)
  budgetNudge: true, budgetNudgeFrac: 0.67, haikuRewriteSkip: true, rewriteTinyLines: 8, rewriteTinyDoneItems: 3, rewriteFailRatio: 0.6, rewriteTypeErrors: 25, groupMaxTurns: 40, groupMaxBudgetUsd: 0.25, writerThink: true,
};
export const v5Opts = cfg => ({ ...V5_DEFAULTS, ...((cfg && cfg.loopV5) || {}), ...(cfg && cfg.thinkPolicy === 'off' ? { writerThink: false } : {}) }); // thinkPolicy 'off' (catalogue) wins over loopV5.writerThink
export const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n - 3) + '...' : t; };

// ---------- writer budget nudge (brief 208) ----------
// Some writers spend ~37 tool calls reading and never write. At ~2/3 of the read budget (once) the tool result carries this reminder.
export const BUDGET_NUDGE_TEXT = '[lc budget] You have used about two thirds of your read budget and have not written edits yet. Write your edits now with what you know; NOTES may list open doubts. Do not start new broad searches.';
export function budgetNudgeDue(calls, maxCalls, { frac = 0.67, done = false, on = true } = {}) {
  if (!on || done || !(maxCalls > 0)) return false;
  return calls >= Math.max(1, Math.ceil(maxCalls * frac));
}

// ---------- rewrite-class drafts (brief 208) ----------
// A failing draft that clearly needs a rewrite (checks fail broadly, or the diff is tiny) skips the Haiku group pass: the lead gets it as ESCALATE
// with the check output (tiny = at most rewriteTinyLines changed lines while the brief lists >= rewriteTinyDoneItems done-when items). Near-right drafts (one failing check, a real diff) still go to Haiku (repair, not reject). -> reason string or ''.
// number of bullet/numbered items under the brief's `Done when` heading
export function doneWhenItems(body) {
  const m = /^(?:#+[ \t]*)?Done when:?[ \t]*\r?\n([\s\S]*?)(?=^#+[ \t]|(?![\s\S]))/im.exec(String(body || ''));
  return m ? m[1].split(/\r?\n/).filter(l => /^\s*(?:[-*]|\d+[.)])\s+\S/.test(l)).length : 0;
}
export function needsRewrite(r, o5 = V5_DEFAULTS, doneItems = 0) {
  if (!r || o5.haikuRewriteSkip === false || r.status === 'OK') return '';
  const res = r.verify?.results || [];
  const failing = res.filter(c => c.exit !== 0 && !c.preexisting);
  if (!failing.length) return '';
  const lines = (r.add || 0) + (r.del || 0);
  const typeErrs = failing.reduce((n, c) => n + ((c.newErrors || []).length), 0);
  if (res.length >= 2 && failing.length >= 2 && failing.length / res.length >= (o5.rewriteFailRatio ?? 0.6)) return `${failing.length} of ${res.length} checks fail`;
  if (typeErrs >= (o5.rewriteTypeErrors ?? 25)) return `${typeErrs} new type errors`;
  if (lines <= (o5.rewriteTinyLines ?? 8) && doneItems >= (o5.rewriteTinyDoneItems ?? 3)) return `the draft is tiny (${lines} changed lines) against ${doneItems} done-when items and its checks fail`;
  return '';
}

// ---------- knowledge cards ----------
// <repo>/.lc/know/GAME.md (always attached) + any other *.md there with front matter `paths: glob, glob` (attached when a task's allow
// list touches one of the globs). Each card is short (<= ~2k chars) and carries that area's house rules.
export function parseCard(file, raw) {
  const m = /^(?:﻿)?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(raw));
  const head = m ? m[1] : '', body = (m ? m[2] : String(raw)).trim();
  const get = k => { const x = new RegExp('^\\s*' + k + '\\s*:\\s*(.*)$', 'im').exec(head); return x ? x[1].trim() : ''; };
  const name = path.basename(file).replace(/\.md$/i, '');
  return { name, always: /^game$/i.test(name) || /^(true|on|yes)$/i.test(get('always')), paths: get('paths').split(',').map(s => s.trim()).filter(Boolean), title: get('title') || name, body };
}
export function loadCards(root) {
  const dir = path.join(root, '.lc', 'know');
  let files = []; try { files = fs.readdirSync(dir).filter(f => /\.md$/i.test(f)).sort(); } catch { return []; }
  return files.map(f => { try { return parseCard(f, fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } }).filter(c => c && c.body);
}
const norm = s => String(s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/#.*$/, '');
const staticPrefix = g => { const i = g.search(/[*?]/); return i < 0 ? g : g.slice(0, i); };
export function globToRe(g) {
  let s = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { s += '.*'; i++; if (g[i + 1] === '/') i++; } else s += '[^/]*'; }
    else if (c === '?') s += '[^/]'; else s += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + s + '$');
}
// does a card path pattern cover a task allow entry (file, folder/, glob, file#region)?
export function patternMatches(pattern, allowEntry) {
  const p = norm(pattern), a = norm(allowEntry);
  if (!p || !a) return false;
  if (globToRe(p).test(a)) return true;
  const ps = staticPrefix(p), as = staticPrefix(a);
  return (a.endsWith('/') || /[*?]/.test(a)) ? (ps.startsWith(as) || as.startsWith(ps)) : false;
}
// -> text block for the writer (GAME overview + the cards whose paths match the task's allow list), capped.
export function cardsFor(cards, allow, maxChars = 5000) {
  const al = (allow || []).filter(Boolean);
  const picked = (cards || []).filter(c => c.always || c.paths.some(p => al.some(a => patternMatches(p, a))));
  picked.sort((x, y) => (y.always ? 1 : 0) - (x.always ? 1 : 0) || x.name.localeCompare(y.name));
  const out = []; let used = 0;
  for (const c of picked) {
    const t = `### ${c.title}\n${c.body}`;
    if (used + t.length > maxChars && out.length) continue;
    out.push(t); used += t.length;
  }
  return { text: out.join('\n\n'), names: picked.map(c => c.name) };
}

// ---------- writer task text ----------
// Same front matter/body as the lead's task (relative `continue:` / `@diff` made absolute); `explore: on` unless the lead set it (the writer
// gets its native tool loop and a larger read budget); knowledge cards are prepended to the body.
export function candidateTaskText(raw, taskDir, cardsText) {
  const m = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)([\s\S]*)$/.exec(raw);
  let head = m ? m[2] : '', body = m ? m[4] : raw;
  head = head.replace(/^(\s*continue\s*:\s*)(.+?)\s*$/gim, (all, k, v) => `${k}${path.resolve(taskDir, v)}`);
  body = body.replace(/^(\s*@diff\s+)(\S+)\s*$/gim, (all, k, v) => `${k}${path.resolve(taskDir, v).replace(/\\/g, '/')}`);
  if (!/^\s*explore\s*:/im.test(head)) head += (head ? '\n' : '') + 'explore: on';
  if (cardsText) body = `## Repo knowledge (the house rules of this repo; follow them)\n${cardsText}\n\n` + body;
  return `---\n${head}\n---\n${body}`;
}

// ---------- check failure text for the lead (T4) ----------
// Strip node child_process / stack noise so the sim's own failure lines show (from the first FAIL/assert line on), ~maxLines max.
const NODE_NOISE = /^\s*at\s.+(\(|:\d+)|node:internal|^\s*(checkExecSyncError|spawnSync|execSync)\b|^\s*(status|signal|output|pid|stdout|stderr|error):\s*(\[|null|\d|Buffer|<Buffer)|^\s*Error: Command failed|^\s*Node\.js v\d|^\s*[}\]],?\s*$|^\s*\^+\s*$/;
export function cleanCheckOutput(text, maxLines = 30) {
  let lines = String(text || '').replace(/\r\n/g, '\n').split('\n').filter(l => l.trim() && !NODE_NOISE.test(l));
  const i = lines.findIndex(l => /\bFAIL(ED)?\b|AssertionError|not ok|Error:/i.test(l));
  if (i > 0) lines = lines.slice(i);
  return lines.slice(0, maxLines).join('\n').slice(0, 3000);
}
export function failingChecksText(checks, tailChars = 600) {
  return (checks || []).filter(c => c.verdict === 'FAIL').map(c => {
    const d = String(c.detail || ''), cl = cleanCheckOutput(d);
    return `${c.command} ->\n${cl || d.slice(-tailChars)}`;
  }).join('\n');
}

// ---------- Haiku group pass ----------
// items: [{name, brief, notes, status, checks:[{command,verdict,detail}], diff, noDraft}]
// wave INTENT.md text -> capped block for the prompt ('' when none); per-task `## Why` section -> short text ('' when none)
export function intentBlock(text, max = 2500) {
  const t = String(text || '').trim(); if (!t) return '';
  return `# Lead's INTENT for this wave (judge every draft against it)\n${t.length > max ? t.slice(0, max) + '\n[truncated]' : t}\n\n`;
}
export function taskWhy(body, max = 600) {
  const m = /^##[ \t]+Why[ \t]*\r?\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/im.exec(String(body || ''));
  return m ? m[1].trim().slice(0, max) : '';
}
export function haikuSkipped(meta) { return /^(skip|off|no)$/i.test(String(meta?.haiku || '').trim()); }
export function groupPromptText(skill, items, { maxDiffChars = 60000, intent = '' } = {}) {
  const per = Math.max(3000, Math.floor(maxDiffChars / Math.max(1, items.length)));
  const sec = items.map(it => {
    const ck = (it.checks || []).map(c => `  - \`${c.command}\`: ${c.verdict}${c.verdict !== 'PASS' && c.detail ? '\n' + clip(c.detail, 900).split('\n').map(l => '    ' + l).join('\n') : ''}`).join('\n') || '  - (no checks)';
    return `## TASK ${it.name}  [writer status: ${it.status}${it.noDraft ? ', NO DRAFT' : ''}]\n${it.brief}\n${it.why ? `Why (lead): ${clip(String(it.why).replace(/\s+/g, ' '), 600)}\n` : ''}${it.notes ? `Writer notes: ${clip(String(it.notes).replace(/\s+/g, ' '), 400)}\n` : ''}Checks run by lc on the writer's draft:\n${ck}\n${it.diff ? '```diff\n' + clip(it.diff, per) + '\n```' : '(no draft)'}`;
  }).join('\n\n');
  return `${skill}\n\n# Group of ${items.length} task(s)\nAll drafts below are ALREADY applied in your working copy (shared tree). Review each, fix what is wrong by editing the files, re-run \`node .lcv/check.mjs\`. Task names are exact; use them in the verdict lines.\n\n${intentBlock(intent)}${sec}\n`;
}
const VERDICT_RE = /^[ \t>*#-]*TASK[ \t]+([\w.\-]+)[ \t]*:[ \t]*(PASS|FIXED|ESCALATE)\b[ \t]*[-:]?[ \t]*(.*)$/gim;
// -> Map name -> {result: PASS|FIXED|ESCALATE|NONE, note, cat}; cat is one of REPAIR_CATEGORIES ('unknown' when the line has none/an invalid one, '' when there is no verdict line)
export const REPAIR_CATEGORIES = ['syntax', 'import', 'css-a11y', 'logic', 'test-runtime', 'spec-gap', 'none'];
const CAT_RE = /[\[(]?\bCATEGORY:[ \t]*([A-Za-z-]+)[\])]?[ \t]*/i;
export function parseGroupVerdicts(text, names) {
  const out = new Map(names.map(n => [n, { result: 'NONE', note: '', cat: '' }]));
  for (const m of String(text || '').replace(/\r\n/g, '\n').matchAll(VERDICT_RE)) if (out.has(m[1])) {
    const cm = CAT_RE.exec(m[3]), c = cm ? cm[1].toLowerCase() : '';
    out.set(m[1], { result: m[2].toUpperCase(), note: (cm ? m[3].replace(CAT_RE, '') : m[3]).replace(/^[ \t]*[-:][ \t]*/, '').trim().slice(0, 500), cat: REPAIR_CATEGORIES.includes(c) ? c : 'unknown' });
  }
  return out;
}
// Line delta of a Haiku repair: lines added / removed going from the writer draft (a) to the post-Haiku text (b) (multiset of lines, so moves cost 0). Pure.
export function lineDelta(a, b) {
  const bag = new Map(); for (const l of String(a ?? '').split('\n')) bag.set(l, (bag.get(l) || 0) + 1);
  let add = 0; for (const l of String(b ?? '').split('\n')) { const n = bag.get(l) || 0; if (n > 0) bag.set(l, n - 1); else add++; }
  let del = 0; for (const n of bag.values()) del += n;
  return { add, del };
}
// groups of related diffs: one group per wave folder, split at `max` tasks. entries: [{dir, name}]
export function groupBatches(entries, max = 5) {
  const byDir = new Map();
  for (const e of entries) { if (!byDir.has(e.dir)) byDir.set(e.dir, []); byDir.get(e.dir).push(e); }
  const out = [];
  for (const list of byDir.values()) for (let i = 0; i < list.length; i += max) out.push(list.slice(i, i + max));
  return out;
}
// files touched by more than one task of a group: Haiku edits there cannot be attributed to one task
export function sharedFiles(owned) {
  const n = new Map();
  for (const rels of owned.values()) for (const r of rels) n.set(r, (n.get(r) || 0) + 1);
  return new Set([...n].filter(([, k]) => k > 1).map(([r]) => r));
}

// ---------- bare wave name resolution (T3) ----------
// `lc run w1` must resolve inside the caller's session folder. Order: an existing path; the session of the cwd (.lc/<session>/...);
// LC_SESSION / --session; the single .lc/*/<name>; otherwise an explicit error listing the candidates (never a silent guess).
export function resolveWaveName(a, { cwd, repo, session }) {
  const direct = path.resolve(cwd, a);
  if (fs.existsSync(direct)) return { path: direct };
  if (/[\/\\]/.test(a)) return { path: direct };
  const lcd = path.join(repo, '.lc');
  const rel = path.relative(lcd, path.resolve(cwd)).replace(/\\/g, '/').split('/');
  const sess = session || (rel[0] && rel[0] !== '..' && !path.isAbsolute(rel[0]) ? rel[0] : '');
  if (sess && fs.existsSync(path.join(lcd, sess, a))) return { path: path.join(lcd, sess, a) };
  let hits = []; try { hits = fs.readdirSync(lcd).map(d => path.join(lcd, d, a)).filter(x => { try { return fs.statSync(x).isDirectory(); } catch { return false; } }); } catch {}
  if (hits.length === 1) return { path: hits[0] };
  if (hits.length > 1) return { error: `wave name "${a}" is ambiguous (${hits.map(h => path.relative(repo, h).replace(/\\/g, '/')).join(', ')}); pass .lc/<session>/${a} or set --session <name>` };
  return { path: direct };
}

// ---------- suffix / totals for lc output ----------
export function v5Suffix(r) {
  const x = r?.v5; if (!x) return '';
  return `v5${x.fixRounds ? ', fix x' + x.fixRounds : ''}${x.formatRetries ? ', format retry x' + x.formatRetries : ''}${x.haiku?.verdict === 'SKIP' ? ', haiku skipped' : x.haiku?.verdict ? ', haiku ' + x.haiku.verdict + (x.haiku.group ? ' [' + x.haiku.group + ']' : '') : ''}`;
}
export function v5Totals(results) {
  const t = { tasks: 0, fixRounds: 0, haikuPass: 0, haikuFixed: 0, haikuEscalate: 0, groups: 0, formatRetries: 0, noop: 0 };
  const g = new Set();
  for (const r of results || []) {
    const x = r?.v5; if (!x) continue; t.tasks++; t.fixRounds += x.fixRounds || 0; t.formatRetries += x.formatRetries || 0; if (r.status === 'NOOP') t.noop++;
    const v = x.haiku?.verdict; if (v === 'PASS') t.haikuPass++; else if (v === 'FIXED') t.haikuFixed++; else if (v === 'ESCALATE') t.haikuEscalate++;
    if (x.haiku?.group) g.add(x.haiku.group);
  }
  t.groups = g.size;
  return t;
}

// ---------- NEW FILE marking (loop-review P2, D98) ----------
// Allowed paths (no glob, #region stripped) that do not exist yet under root: the writer must CREATE them (empty SEARCH), not edit them.
export const NEW_FILE_HINT = 'NEW FILE: create it with an empty SEARCH and the whole file in REPLACE';
export function missingAllowPaths(root, allow, exists = p => fs.existsSync(p)) {
  const out = [];
  for (const a of allow || []) { const rel = String(a).replace(/#[^/]*$/, ''); if (!rel || /[*?]/.test(rel) || out.includes(rel)) continue; if (!exists(path.resolve(root, rel))) out.push(rel); }
  return out;
}
