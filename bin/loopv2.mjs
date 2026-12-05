// lc loop v2: pure helpers (no lc.mjs import): combined review shaping, triage prompt / JSON parsing / limits,
// the Haiku call, focused-check discovery and the per-task summary block. Orchestration lives in lc.mjs.
import fs from 'node:fs';
import path from 'node:path';
import * as coord from './coord.mjs';

export const TRIAGE_DEFAULTS = { enabled: true, model: 'haiku', maxRounds: 2, patchMaxLines: 20, patchMaxFraction: 0.15, timeoutSec: 180, maxDiffChars: 60000, maxFileChars: 20000 };
export const triageOpts = cfg => ({ ...TRIAGE_DEFAULTS, ...((cfg && cfg.triage) || {}) });

const ROLES = ['coder', 'fixer', 'tester'];
const HM = /^\[(high|medium)\]/i;

// ---------- combined review (one reviewer call, two lenses) ----------
// Checklist = the brief's "Fixed" / "Done when" / "Acceptance" section(s); else the Goal section; else the first paragraph.
export function reviewChecklist(brief) {
  const lines = String(brief || '').replace(/\r\n/g, '\n').split('\n');
  const head = l => /^\s*(#{1,6}\s+|\*\*|__)?\s*(fixed|done when|acceptance)\b[^\n]*$/i.test(l) && l.trim().length < 80;
  const anyHead = l => /^\s*#{1,6}\s+\S/.test(l);
  const grab = (start, inline) => {
    const out = inline ? [inline] : [];
    for (let i = start + 1; i < lines.length; i++) { if (anyHead(lines[i]) || (head(lines[i]) && !/^\s*[-*]/.test(lines[i]))) break; out.push(lines[i]); }
    return out.join('\n').trim();
  };
  const parts = [];
  lines.forEach((l, i) => {
    if (!head(l)) return;
    const inline = /^\s*(?:\*\*|__)?\s*(?:fixed|done when|acceptance)[^:\n]*:(?:\*\*|__)?\s*(\S[^\n]*)$/i.exec(l);
    const t = grab(i, inline ? inline[1] : '');
    if (t) parts.push(t);
  });
  if (parts.length) return parts.join('\n').slice(0, 3000);
  const gi = lines.findIndex(l => /^\s*(#{1,6}\s+|\*\*)?\s*goal\b/i.test(l));
  if (gi >= 0) { const t = grab(gi, ''); if (t) return t.slice(0, 1500); }
  return String(brief || '').trim().split(/\n\s*\n/)[0].slice(0, 1500);
}

export const REVIEW_LENSES_BUILTIN = `You review ONE staged change through TWO lenses in a single pass.
LENS SPEC: does the change do everything the task asks, exactly as decided (names, signatures, behaviour, files)? Anything missing, anything done that was not asked, anything outside the allowed files? Walk the CHECKLIST item by item; an unmet item is a [high] or [medium] finding.
LENS BUGS: real defects only: wrong logic, off-by-one, null/undefined, wrong types, broken imports or call sites, unhandled edge cases, state/async mistakes, performance traps. Read surrounding code and callers with your tools before judging. Ignore style.

Reply with TWO sections, each in the exact reviewer format (so the answer contains two VERDICT lines):
## SPEC
VERDICT: PASS | FAIL
FINDINGS: ...
## BUGS
VERDICT: PASS | FAIL
FINDINGS: ...
End with one SUMMARY line.`;

function parseOne(text) {
  const v = /VERDICT:\s*(PASS|FAIL)/i.exec(text);
  const findings = (text.match(/^\s*-\s*\[(high|medium|low)\][^\n]*/gim) || []).map(s => s.trim().replace(/^-\s*/, ''));
  return { verdict: v ? v[1].toUpperCase() : 'UNCLEAR', findings };
}
// -> { spec: {verdict, findings}, bugs: {verdict, findings}, sections: bool }. Without section headings the single verdict
// is applied to both lenses (conservative: a FAIL blocks both, an unclear answer is UNCLEAR for both).
export function parseCombinedReview(text) {
  const t = String(text || '');
  const re = /^[ \t]*(?:#{1,6}[ \t]*|\*\*)?[ \t]*(SPEC|BUGS)\b[^\n]*$/gim;
  const marks = [];
  let m;
  while ((m = re.exec(t))) marks.push({ lens: m[1].toLowerCase(), at: m.index });
  const out = {};
  marks.forEach((k, i) => { if (!out[k.lens]) out[k.lens] = parseOne(t.slice(k.at, i + 1 < marks.length ? marks[i + 1].at : t.length)); });
  if (out.spec && out.bugs) return { ...out, sections: true };
  const whole = parseOne(t);
  return { spec: out.spec || whole, bugs: out.bugs || whole, sections: false };
}

// ---------- reports without a local call ----------
export function isBlind(v) { return !!(v && (v.results || []).some(x => x.exit !== 0 && x.preexisting)); }
export function cleanForSignoff(target) {
  const v = target?.verify, c = target?.checks || {};
  return !!(target && target.status === 'OK' && v && !v.error && v.pass && !isBlind(v) && c.spec?.verdict === 'PASS' && c.bugs?.verdict === 'PASS');
}
export const signoffLine = target => `sandbox PASS${target.verify?.focus ? ` (${target.verify.focus})` : ''}, review PASS`;

// ---------- focused checks ----------
const BAD_CMD = /\b(dev|serve|watch|start|preview)\b/;
export function doneWhenCommands(body) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  const take = s => {
    for (const m of s.matchAll(/`([^`\n]+)`/g)) push(m[1]);
    if (!s.includes('`')) push(s.replace(/^\s*[-*\d.)\s]+/, ''));
  };
  const push = c => {
    c = c.trim().replace(/[.;,]$/, '');
    if (/^npm (run [\w:.-]+( [^\n]+)?|test)$/.test(c) || /^node [\w./\\-]+( [^\n]*)?$/.test(c)) if (!BAD_CMD.test(c.split(' ').slice(0, 3).join(' ')) && !out.includes(c)) out.push(c);
  };
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:#{1,6}\s+|\*\*|__)?\s*done when\b[^\n:]*:?(?:\*\*|__)?\s*(.*)$/i.exec(lines[i]);
    if (!m) continue;
    if (m[1]) take(m[1]);
    for (let j = i + 1; j < lines.length && !/^\s*#{1,6}\s+\S/.test(lines[j]); j++) take(lines[j]);
  }
  return out.slice(0, 2);
}
// What kind of check a task got: 'check: front matter' | 'done-when command' | 'typecheck only (no focused check)'.
export function focusLabel(meta, cmds, defaults) {
  const v = String(meta?.check || 'auto').trim();
  if (/^(off|no|false|none)$/i.test(v)) return 'checks off';
  if (!/^auto$/i.test(v)) return 'check: front matter';
  if ((meta?._doneWhen || []).some(c => cmds.includes(c))) return 'done-when command';
  return (defaults || []).length ? 'default checks only (no focused check)' : 'typecheck only (no focused check)';
}

// ---------- triage ----------
export function needsTriage(res) {
  if (!res || !ROLES.includes(res.role)) return '';
  if (res.status === 'ERROR') return /CONTEXT-OVERFLOW/.test(res.error || '') ? 'CONTEXT-OVERFLOW' : '';
  if (['TRUNCATED', 'NO_EDITS', 'FAIL', 'PARTIAL'].includes(res.status)) return res.status;
  if (res.status !== 'OK') return '';
  const v = res.verify;
  if (v && !v.error && !v.pass && (v.results || []).some(x => x.exit !== 0 && !x.preexisting)) return 'sandbox FAIL';
  if (Object.values(res.checks || {}).some(x => x.verdict === 'FAIL')) return 'review FAIL';
  return '';
}
export const triageClean = res => !!res && res.status === 'OK' && !needsTriage(res);

export function patchLimit(taskLines, o) { return Math.max(o.patchMaxLines, Math.ceil((o.patchMaxFraction || 0) * (taskLines || 0))); }
// changed lines per file for patch blocks ({file, search, replace})
export function patchLines(blocks) {
  const per = {};
  for (const b of blocks || []) per[b.file] = (per[b.file] || 0) + coord.lineDelta(b.search || '', b.replace || '').total;
  return { per, total: Object.values(per).reduce((a, b) => a + b, 0) };
}

export function extractJson(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { try { return JSON.parse(t.slice(start, i + 1)); } catch { return null; } }
  }
  return null;
}
// Validate Haiku's answer; null when unusable.
export function parseTriage(text) {
  const j = typeof text === 'object' && text ? text : extractJson(text);
  if (!j || typeof j !== 'object') return null;
  const action = String(j.action || '').toLowerCase();
  if (!['patch', 'retry', 'split', 'escalate'].includes(action)) return null;
  const reason = String(j.reason || '').slice(0, 300);
  if (action === 'patch') return typeof j.patch === 'string' && /<{5,9}\s*SEARCH/.test(j.patch) ? { action, reason, patch: j.patch } : null;
  if (action === 'retry') return typeof j.retry === 'string' && j.retry.trim() ? { action, reason, retry: j.retry } : null;
  if (action === 'split') {
    const list = (Array.isArray(j.split) ? j.split : []).map(s => ({ name: String(s?.name || '').replace(/\.md$/i, ''), role: String(s?.role || 'coder').toLowerCase(),
      allow: Array.isArray(s?.allow) ? s.allow.map(String) : String(s?.allow || '').split(',').map(x => x.trim()).filter(Boolean), body: String(s?.body || '') }))
      .filter(s => /^[\w.-]{1,60}$/.test(s.name) && ROLES.includes(s.role) && s.body.trim() && s.allow.length);
    return list.length >= 1 && list.length <= 6 ? { action, reason, split: list } : null;
  }
  return { action, reason, escalate: String(j.escalate || j.reason || '').slice(0, 800) };
}

export const TRIAGE_INSTRUCTIONS_BUILTIN = `You are the triage step of a local-coding pipeline. A small local model wrote a change that is not clean. You see the brief, the staged diff, the sandbox results and the review findings. Decide ONE action and answer with STRICT JSON only (no prose, no code fence):
{"action":"patch"|"retry"|"split"|"escalate","reason":"<one line>", ...}
- "patch": the change is nearly right and the fix is a few lines. Add "patch": SEARCH/REPLACE blocks written against the STAGED result (the code as it looks AFTER the worker's change, shown below). Format, one block per edit:
FILE: <repo-relative path>
<<<<<<< SEARCH
<exact lines from the staged file>
=======
<replacement lines>
>>>>>>> REPLACE
  SEARCH must be copied exactly and be unique in the file. Keep the patch within the size limit stated below; larger fixes are "retry".
- "retry": the worker should redo it: add "retry": concrete instructions to the SAME worker (it keeps its conversation), stated as the general rule plus the exact failing assertion/finding.
- "split": the task is too big or mixed: add "split": [{"name":"01-part","role":"coder","allow":["path"],"body":"<self-contained brief with Fixed / Done when sections>"}] (2-4 items, disjoint allow lists).
- "escalate": a human/lead decision is needed (contradicting brief, missing contract, design problem): add "escalate": one paragraph.
Prefer patch for small clean fixes (null checks, wrong name, missing import, off-by-one, a failed assertion with an obvious cause), retry when the approach is right but incomplete, escalate when the brief itself is wrong. Do not use tools.`;

// Prompts live in <home>/prompts/<name>.md (editable by a tuning agent), read at call time; built-in text when missing.
export const BUILTIN_ROLE = {
  coder: 'You are a careful coding model. Implement exactly the task. Reply with SEARCH/REPLACE edit blocks (FILE: path, <<<<<<< SEARCH, =======, >>>>>>> REPLACE) then NOTES:.',
  fixer: 'You fix a specific defect with the smallest correct change. Reply with SEARCH/REPLACE edit blocks then NOTES:.',
  tester: 'You write tests only, in the allowed test files. Reply with SEARCH/REPLACE edit blocks then NOTES:.',
  reviewer: 'You are a strict code reviewer. Reply: VERDICT: PASS | FAIL, FINDINGS: - [high|medium|low] path:line: problem, NOTES:, SUMMARY:.',
  reporter: 'Write a ~25 line sign-off report for the change and end with VERDICT: READY | NEEDS-LEAD and REASON:.',
  memory: 'Turn the evidence into JSON memory operations (add/update/remove lessons). Reply with JSON only.',
  scout: 'Answer the question about the repository concisely, citing paths and symbols.',
  planner: 'Plan the work as small coherent tasks with files, interfaces and done-when checks.',
  analyst: 'Analyse the change: summary, then [severity][category] path:line findings.',
  vmtest: 'You test inside an isolated VM using the provided tools; report what you ran and the results.',
  browsertest: 'You test the app in a sandboxed browser using the provided tools; report what you saw.',
  hunter: 'You hunt for suspicious code; list [S#][severity] findings with file:line.',
  attacker: 'You try to prove one hypothesis with the provided tools; end with VERDICT and evidence.',
  sectioner: 'Propose section ranges as lines START-END | label | description.',
  explore: 'You may call read-only tools (at most {maxCalls} calls) before answering.',
};
export function loadPrompt(home, name, fallback) {
  try { const t = fs.readFileSync(path.join(home, 'prompts', name + '.md'), 'utf8'); if (t.trim()) return t; } catch {}
  return fallback;
}
// role system prompt: the role's configured file, else prompts/<role>.md, else the built-in text
export function rolePrompt(home, cfg, role) {
  const f = cfg?.roles?.[role]?.prompt;
  if (f) try { const t = fs.readFileSync(path.join(home, f), 'utf8'); if (t.trim()) return t; } catch {}
  return loadPrompt(home, role, BUILTIN_ROLE[role] || BUILTIN_ROLE.coder);
}
export function buildTriagePrompt(inp) {
  const sec = (h, t) => `\n## ${h}\n${t}\n`;
  const v = inp.verify;
  const sb = !v ? '(no sandbox result)' : v.error ? `(sandbox could not run: ${v.error})`
    : (v.results || []).map(x => `- \`${x.command}\`: ${x.exit === 0 ? 'PASS' : x.preexisting ? 'fails the same way without the change (pre-existing)' : `FAIL (exit ${x.exit})`}${x.exit !== 0 && !x.preexisting ? '\n  new error lines:\n' + ((x.newErrors && x.newErrors.length ? x.newErrors.slice(0, 20).join('\n') : String(x.tail || '').slice(-800))).split('\n').map(l => '  ' + l).join('\n') : ''}`).join('\n');
  const rev = Object.entries(inp.checks || {}).map(([k, x]) => `- ${k}: ${x.verdict}${(x.findings || []).map(f => `\n  - ${f.slice(0, 300)}`).join('')}`).join('\n') || '(not reviewed)';
  return `${inp.instructions || TRIAGE_INSTRUCTIONS_BUILTIN}\n` +
    (inp.lessons ? sec('Lessons from earlier work in this repo (known past mistakes; check the change against them)', inp.lessons) : '') +
    sec('Round', `${inp.round} of ${inp.maxRounds}; trigger: ${inp.trigger}; task status: ${inp.status}`) +
    sec('Size limits', `patch: at most ${inp.patchLimit} changed lines in total (task diff is ${inp.taskLines} changed lines); allowed files: ${(inp.allow || []).join(', ') || '(any)'}`) +
    sec('Brief', String(inp.brief || '').slice(0, 24000)) +
    sec('Staged diff', inp.diff ? '```diff\n' + String(inp.diff).slice(0, inp.maxDiffChars || 60000) + '\n```' : '(no staged diff: the worker produced no applicable edits)') +
    (inp.files && inp.files.length ? sec('Staged file contents (for exact SEARCH text)', inp.files.map(f => `### ${f.rel}\n\`\`\`\n${f.text}\n\`\`\``).join('\n')) : '') +
    sec('Sandbox checks', sb) + sec('Reviews', rev) + sec('Worker NOTES', String(inp.notes || '(none)').slice(0, 1500)) +
    (inp.prior && inp.prior.length ? sec('Earlier triage rounds on this task', inp.prior.map(p => `- round ${p.round}: ${p.action}: ${p.reason} -> ${p.outcome || '?'}`).join('\n')) : '');
}

// ---------- the checker call ----------
let runner = null; // tests inject (prompt, opts) => Promise<{ok, text, cost?, error?}>
export function setClaudeRunner(fn) { runner = fn; }
export async function claudeCall(prompt, o) {
  if (runner) return runner(prompt, o);
  const { runAgent } = await import('./agentcli.mjs');
  return runAgent({ role: 'checker', job: o.job || 'triage', harness: 'claude-code', prompt, cwd: o.cwd || process.cwd(), model: o.model || 'haiku', timeoutMs: (o.timeoutSec || 180) * 1000, tools: 'none' });
}

// ---------- summary (lc settle) ----------
// One block per task: label, tests, history. `info`: { applied: bool, notApplied: string, target: result of the final task, splits: [{name,status,clean,applied}] }
export function taskSummary(name, r, info) {
  const tr = r.triage || [];
  const target = info.target || r;
  const last = tr[tr.length - 1];
  const patch = tr.filter(t => t.action === 'patch' && t.patchLines != null && !/^(fell back|rejected)/.test(t.outcome || ''));
  const retried = tr.some(t => t.action === 'retry' || (t.action === 'patch' && /retry/.test(t.outcome || '')));
  let label;
  if (last && last.action === 'escalate') label = 'ESCALATED';
  else if (tr.some(t => t.action === 'split') && info.splits?.length) label = 'SPLIT';
  else if (info.applied) label = patch.length ? 'PATCHED' : retried || r.autofix ? 'RETRIED' : 'APPLIED';
  else label = 'NOT APPLIED';
  const detail = label === 'PATCHED' ? ` (${patch.reduce((a, t) => a + t.patchLines, 0)} lines${retried ? ', after retry' : ''})`
    : label === 'SPLIT' ? ` -> ${info.splits.map(s => s.name).join(', ')}`
    : label === 'ESCALATED' ? `: ${last.reason}`.slice(0, 160)
    : label === 'NOT APPLIED' ? `: ${info.notApplied || (r.status !== 'OK' ? r.status : 'see digest')}`.slice(0, 200) : '';
  const lines = [`[${label}${detail}] ${name}  ${target.files ? `${target.files.length}f +${target.add || 0} -${target.del || 0}` : r.status}`];
  const v = target.verify;
  const tests = !v ? 'tests: none (no sandbox)' : v.error ? `tests: sandbox error (${String(v.error).slice(0, 80)})`
    : `tests: ${(v.results || []).map(x => `${x.command} ${x.exit === 0 ? 'ok' : x.preexisting ? 'BLIND(pre-existing fail)' : 'FAIL'}`).join(', ') || 'none'}${v.focus ? ` | focus: ${v.focus}` : ''}`;
  lines.push('  ' + tests);
  const bad = (v?.results || []).filter(x => x.exit !== 0 && !x.preexisting).flatMap(x => (x.newErrors || []).slice(0, 2));
  for (const b of bad.slice(0, 2)) lines.push('    ! ' + String(b).slice(0, 160));
  const hist = [];
  const repairs = (r.repairs || 0) + (r.verify?.fixRounds || 0);
  hist.push(repairs ? `worker ${repairs} repair round${repairs > 1 ? 's' : ''}` : 'worker clean');
  for (const t of tr) hist.push(`triage ${t.action}${t.patchLines != null ? ` ${t.patchLines} lines` : ''}: ${String(t.reason || '').slice(0, 70)}${t.outcome ? ` -> ${t.outcome}` : ''}`);
  const rv = Object.entries(target.checks || {}).map(([k, x]) => `${k} ${x.verdict}`).join('/');
  hist.push(rv ? `review ${rv}` : 'not reviewed');
  lines.push('  history: ' + hist.join('; '));
  for (const s of info.splits || []) lines.push(`    sub ${s.name}: ${s.status}${s.clean ? ' clean' : ' needs lead'}${s.applied ? ' applied' : ''}`);
  return { label, text: lines.join('\n') };
}
export const isHighFinding = s => HM.test(s);
export const relTo = (from, to) => path.relative(from, to).replace(/\\/g, '/');
