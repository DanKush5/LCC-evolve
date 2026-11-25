// lc loop v4: pure helpers (no lc.mjs import). K writer candidates -> checks -> local review -> fix rounds -> judge (+ patch)
// -> checker verifier only when needed. Orchestration is in chainv4.mjs; the episode contract is DESIGN-V4.md section 3.
import fs from 'node:fs';
import path from 'node:path';

export const V4_DEFAULTS = {
  candidates: 2, smallCandidates: 1, retryCandidates: 3, maxRounds: 2, judgePatchMaxLines: 40, maxChainTokens: 400000,
  temperatures: [0.6, 0.85, 0.45], writerMaxTokens: 32000, writerThink: true, writerExploreCalls: 10, topUpCalls: 4, sharedScout: true, reviewerMaxTokens: 6000, judgeMaxTokens: 12000,
  maxFindingsShown: 12, maxDiffChars: 14000, busyQueued: 1, learnWaitSec: 600, review: true,
  citer: true, citerMaxTokens: 600, maxAttempts: 3, tinyMaxChars: 500,
};
export const v4Opts = cfg => ({ ...V4_DEFAULTS, ...((cfg && cfg.loopV4) || {}) });
export const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n - 3) + '...' : t; };
const one = s => String(s || '').replace(/\s+/g, ' ').trim();

// ---------- how many candidates ----------
// small: true -> 1; a re-run of a task that did not pass before (or `retry:`/`continue:` in the meta) -> retryCandidates;
// a busy slot queue (fair share first) -> 1.
export function chooseK(meta, o, { retry = false, load = null } = {}) {
  const truthy = v => /^(on|true|yes|1)$/i.test(String(v ?? ''));
  let k = truthy(meta.small) ? o.smallCandidates : (retry || meta.retry || meta.continue) ? o.retryCandidates : o.candidates;
  if (load && (load.queued || 0) >= o.busyQueued) k = 1;
  return Math.max(1, Math.min(k, (o.temperatures || []).length || k, 4));
}
export const isCareful = meta => /^(on|true|yes|1)$/i.test(String(meta.careful ?? ''));

// ---------- reviewer ----------
// Fixed format: VERDICT / FINDINGS (one `[high|medium|low] path:line what - why` per line) / SUMMARY.
export function parseFindings(text) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  const v = /VERDICT:\s*(PASS|FAIL)/i.exec(t);
  const findings = [];
  for (const m of t.matchAll(/^[ \t>*-]*\[(high|medium|low)\][ \t]*([^\n]*)$/gim)) {
    const rest = m[2].trim();
    const loc = /^`?([\w./@\\-]+\.[A-Za-z0-9]{1,8})(?::(\d+)(?:-(\d+))?)?`?[:\s]*([\s\S]*)$/.exec(rest);
    findings.push({ sev: m[1].toLowerCase(), file: loc ? loc[1].replace(/\\/g, '/') : '', line: loc && loc[2] ? +loc[2] : 0, to: loc && loc[3] ? +loc[3] : 0, text: one(loc ? loc[4] : rest).slice(0, 400) });
  }
  const s = /^SUMMARY:\s*(.*)$/im.exec(t);
  return { verdict: v ? v[1].toUpperCase() : 'UNCLEAR', findings, summary: s ? s[1].trim().slice(0, 300) : '' };
}
export const findingText = f => `[${f.sev}] ${f.file}${f.line ? ':' + f.line : ''} ${f.text}`.trim();
export const sevCount = (fs_, sev) => fs_.filter(f => f.sev === sev).length;
export const actionable = fs_ => fs_.filter(f => f.sev === 'high' || f.sev === 'medium');

// The lead's short pass criteria for reviewer and judge: a "## Review" section of the task body (or meta `review:`).
export function reviewGuide(meta, body) {
  const m = /^##\s*Review(?:\s+guide|\s+criteria)?\s*:?\s*\r?\n([\s\S]*?)(?=\r?\n##\s|\s*$)/im.exec(String(body || ''));
  const g = (m ? m[1] : (meta && typeof meta.review === 'string' ? meta.review : '')).trim();
  return g ? clip(g, 600) : '';
}
const guideBlock = g => (g ? `\n\n## Pass criteria from the lead (check these first; a change that misses one is not done)\n${g}` : '');
export function reviewTaskText({ brief, diff, checks, maxDiffChars, guide }) {
  const ck = (checks || []).map(c => `- \`${c.command}\`: ${c.verdict}${c.detail ? '\n' + clip(c.detail, 600).split('\n').map(l => '  ' + l).join('\n') : ''}`).join('\n') || '(no checks)';
  return `---\nrole: reviewer\nexplore: on\nthink: on\n---\n# Review request\n\n## The task the change was written for\n${brief}${guideBlock(guide)}\n\n## Check results (run by lc on the changed working copy; trust them, do not re-derive compile errors)\n${ck}\n\n## The change (diff of the working copy; your read tools see the CHANGED files)\n\`\`\`diff\n${clip(diff, maxDiffChars || 14000)}\n\`\`\`\n\nReview it now. Answer in the required format only.\n`;
}

// ---------- fix request text ----------
export function fixRequest(checks, findings) {
  const parts = [];
  const bad = (checks || []).filter(c => c.verdict === 'FAIL');
  for (const c of bad) parts.push(`Check \`${c.command}\` FAILS:\n${clip(c.detail, 900)}`);
  const fl = actionable(findings || []);
  if (fl.length) parts.push('Reviewer findings (fix the high and medium ones):\n' + fl.slice(0, 8).map(f => '- ' + findingText(f)).join('\n'));
  const regions = [];
  for (const f of fl) if (f.file && f.line && !regions.some(r => r.file === f.file && Math.abs(r.from - f.line) < 15)) regions.push({ file: f.file, from: f.line, to: f.to || f.line + 6 });
  return { text: parts.join('\n\n') || 'Re-check the change against the task.', regions: regions.slice(0, 4) };
}

// ---------- judge ----------
export function judgeTaskText({ brief, cands, patchLimit, maxDiffChars, blindNote, guide }) {
  const body = cands.map(c => `### Candidate ${c.n}\nChecks: ${c.checkLine}\nRemaining findings: ${c.findings.length ? '\n' + c.findings.slice(0, 8).map(f => '- ' + findingText(f)).join('\n') : 'none'}\nWriter notes: ${clip(one(c.notes), 300) || '-'}\n\`\`\`diff\n${clip(c.diff, maxDiffChars || 14000)}\n\`\`\``).join('\n\n');
  return `---\nrole: judge\nexplore: off\nthink: on\n---\n# Judge request\n\n## The task\n${brief}${guideBlock(guide)}\n\n## Candidates\n${body}\n\n${blindNote || ''}Patch limit: ${patchLimit} changed lines. Answer in the required format only.\n`;
}
// -> { pick (n or 0), confidence 'high'|'low', reasons, patchText }
export function parseJudge(text, validNs) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  const all = [...t.matchAll(/^[ \t>*#-]*PICK:?\s*(?:candidate\s*)?(\d+)/gim)];
  const m = all.length ? all[all.length - 1] : null;
  const pick = m && validNs.includes(+m[1]) ? +m[1] : 0;
  const c = [...t.matchAll(/^[ \t>*#-]*CONFIDENCE:?\s*(high|low|medium)/gim)];
  const confidence = c.length && /^high$/i.test(c[c.length - 1][1]) ? 'high' : 'low';
  const ri = t.search(/^[ \t>*#-]*REASONS?:/im);
  let reasons = '';
  if (ri >= 0) { const seg = t.slice(ri).replace(/^[^\n]*?:[ \t]*/, ''); const pj = seg.search(/^[ \t>*#-]*PATCH:?/im); reasons = (pj >= 0 ? seg.slice(0, pj) : seg).trim(); }
  const pi = t.search(/^[ \t>*#-]*PATCH:?/im);
  const patchText = pi >= 0 ? t.slice(pi).replace(/^[^\n]*\n?/, '') : '';
  return { pick, rawConfidence: confidence, confidence: pick ? confidence : 'low', reasons: reasons.slice(0, 600), patchText: /<{5,9}\s*SEARCH/.test(patchText) ? patchText : '' };
}
// the judge's fallback / ordering: passing checks first, then fewer failing checks, fewer high+medium findings, smaller diff
export function rankCandidates(cands) {
  const key = c => [c.failChecks, actionable(c.findings).length, c.diffLen];
  return [...cands].sort((a, b) => { const x = key(a), y = key(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return a.n - b.n; });
}
// "checks got worse": more failing checks than before, or a different check now fails
export function checksWorse(before, after) {
  const f = ck => new Set((ck || []).filter(c => c.verdict === 'FAIL').map(c => c.command));
  const b = f(before), a = f(after);
  if (a.size > b.size) return true;
  for (const c of a) if (!b.has(c)) return true;
  const ne = ck => (ck || []).reduce((s, c) => s + (c.newErrors ? c.newErrors.length : 0), 0);
  return ne(after) > ne(before);
}

// ---------- citations / rules ----------
// "RULES USED: r-1a2b, r-3c4d" (last such line); only ids that were retrieved count
export function parseRulesUsed(text, retrieved) {
  const all = [...String(text || '').matchAll(/^[ \t>*-]*RULES? USED:?[ \t]*([^\n]*)$/gim)];
  if (!all.length) return [];
  const ids = all[all.length - 1][1].split(/[\s,;]+/).map(s => s.replace(/[`*\[\]().]/g, '').trim()).filter(Boolean);
  const ok = new Set(retrieved || []);
  return [...new Set(ids.filter(i => ok.has(i)))];
}
export const stripRulesUsed = s => String(s || '').replace(/^[ \t>*-]*RULES? USED:?[^\n]*$/gim, '').trim();
// Checker `HARNESS: target | kind | text` line -> improve-ledger suggestion (from=checker)
export function parseHarnessLines(text) {
  return [...String(text || '').matchAll(/^[ \t>*-]*HARNESS:[ \t]*([^|\n]+)\|([^|\n]+)\|[ \t]*(.{8,400})$/gim)].map(m => ({ target: m[1].trim(), kind: m[2].trim(), text: m[3].trim() })).slice(0, 1);
}
// Haiku `RULE: <text>` lines
export function parseRuleLines(text) {
  return [...String(text || '').matchAll(/^[ \t>*-]*RULE:[ \t]*(.{8,400})$/gim)].map(m => m[1].trim()).slice(0, 3);
}

// ---------- episode (DESIGN-V4 section 3) ----------
export const KINDS = ['test', 'ui', 'data', 'refactor', 'new-module', 'fix', 'other'];
export function guessKind(meta, body, existsFn = () => true) {
  if (KINDS.includes(String(meta.kind || '').toLowerCase())) return String(meta.kind).toLowerCase();
  const allow = (meta.allow || []).map(a => String(a).split('#')[0]);
  const text = String(body || '').replace(/^@\w+.*$/gm, '').slice(0, 3000);
  if (meta.role === 'tester' || allow.some(a => /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.\w+$/i.test(a))) return 'test';
  if (allow.some(a => /\.(tsx|jsx|css|html)$|(^|\/)(ui|components|panels)\//i.test(a))) return 'ui';
  if (allow.length && allow.every(a => /\.(json|csv|ya?ml)$|(^|\/)data\//i.test(a))) return 'data';
  if (allow.some(a => !/[*?]/.test(a) && !existsFn(a))) return 'new-module';
  if (/\b(refactor|rename|restructure|extract|move)\w*/i.test(text)) return 'refactor';
  if (/\b(fix|bug|regression|broken|crash)\w*/i.test(text)) return 'fix';
  return 'other';
}
export function sessionWave(taskFile, root) {
  const rel = path.relative(path.join(root, '.lc'), path.resolve(taskFile)).replace(/\\/g, '/').split('/');
  if (rel[0] !== '..' && rel.length >= 3) return { session: rel[0], wave: rel[1] };
  return { session: '', wave: path.basename(path.dirname(path.resolve(taskFile))) };
}
export const checksLabel = ck => ((ck || []).some(c => c.verdict === 'FAIL') ? 'fail' : (ck || []).some(c => c.verdict === 'BLIND') ? 'blind' : 'pass');
export function stateLine(ck, findings) {
  const bad = (ck || []).filter(c => c.verdict !== 'PASS');
  const cs = !bad.length ? 'checks pass' : 'checks ' + bad.map(c => `${c.verdict === 'BLIND' ? 'blind' : 'fail'}: ${clip(c.command, 40)}${c.newErrors?.length ? ' +' + c.newErrors.length : ''}`).join(', ');
  const h = sevCount(findings || [], 'high'), m = sevCount(findings || [], 'medium');
  return `${cs} / review ${h} high${m ? ', ' + m + ' medium' : ''}`;
}

// -> list of problems (empty = valid)
export function validateEpisode(e) {
  const bad = [];
  const need = (k, t) => { if (e?.[k] === undefined || (t === 'array' ? !Array.isArray(e[k]) : typeof e[k] !== t)) bad.push(`${k}: expected ${t}`); };
  if (!e || typeof e !== 'object') return ['not an object'];
  if (e.v !== 1) bad.push('v must be 1');
  for (const k of ['task', 'session', 'wave', 'repo', 't', 'brief', 'role', 'kind', 'outcome']) need(k, 'string');
  for (const k of ['allow', 'retrieved', 'cited', 'candidates', 'exchanges', 'harm']) need(k, 'array');
  if (!KINDS.includes(e.kind)) bad.push('kind: unknown ' + e.kind);
  if (!['PASS', 'ESCALATE'].includes(e.outcome)) bad.push('outcome: PASS|ESCALATE');
  if (String(e.brief || '').length > 3000) bad.push('brief: > 3000 chars');
  for (const c of e.candidates || []) {
    if (typeof c.n !== 'number' || !['pass', 'fail', 'blind'].includes(c.checks) || typeof c.findings !== 'number' || typeof c.rounds !== 'number' || typeof c.picked !== 'boolean') bad.push('candidate shape: ' + JSON.stringify(c).slice(0, 80));
  }
  for (const x of e.exchanges || []) {
    if (typeof x.cand !== 'number' || typeof x.round !== 'number' || !['review', 'check', 'judge', 'haiku'].includes(x.source) || typeof x.flagged !== 'string' || typeof x.fixDiff !== 'string' || typeof x.before !== 'string' || typeof x.after !== 'string') bad.push('exchange shape: ' + JSON.stringify(x).slice(0, 80));
    if (typeof x.fixDiff === 'string' && x.fixDiff.length > 2000) bad.push('exchange fixDiff > 2000');
  }
  const j = e.judge;
  if (!j || typeof j.pick !== 'number' || !['high', 'low'].includes(j.confidence) || typeof j.reasons !== 'string' || typeof j.patched !== 'boolean') bad.push('judge shape');
  const h = e.haiku;
  if (!h || typeof h.called !== 'boolean' || typeof h.notes !== 'string' || !Array.isArray(h.rules)) bad.push('haiku shape');
  const d = e.finalDiffStat;
  if (!d || typeof d.add !== 'number' || typeof d.del !== 'number' || typeof d.files !== 'number') bad.push('finalDiffStat shape');
  return bad;
}
// atomic write: temp file in the same folder, then rename (retry on Windows EPERM/EBUSY)
export function writeAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  for (let i = 0; i < 6; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) { if (i === 5 || !/EPERM|EBUSY|EACCES/.test(String(e.code))) { try { fs.writeFileSync(file, fs.readFileSync(tmp)); fs.unlinkSync(tmp); return; } catch { throw e; } } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); }
  }
}

// ---------- --settle suffix ----------
export function v4Suffix(r) {
  const x = r?.v4;
  if (!x) return '';
  return `cand ${x.candidates}, rounds ${x.rounds}${x.judgePatched ? ', judge patch' : ''}${x.haikuCalls ? `, haiku x${x.haikuCalls}` : ''}`;
}
export function v4Totals(results) {
  const t = { tasks: 0, candidates: 0, rounds: 0, judgePatches: 0, haikuCalls: 0 };
  for (const r of results || []) { const x = r?.v4; if (!x) continue; t.tasks++; t.candidates += x.candidates || 0; t.rounds += x.rounds || 0; t.judgePatches += x.judgePatched ? 1 : 0; t.haikuCalls += x.haikuCalls || 0; }
  return t;
}

// ---------- attempt budget (brief 181) ----------
// history: [{result, note, checks}] of earlier attempts of this task (lc.mjs builds it, passes it as the 7th argument `opts.history`
// of chainv4.runChain). Every entry that is not a PASS counts. Front matter `attempts: N` overrides loopV4.maxAttempts (default 3).
export function attemptBudget(meta, history, o = V4_DEFAULTS) {
  const n = parseInt(meta?.attempts, 10);
  const max = n > 0 ? n : (o?.maxAttempts > 0 ? o.maxAttempts : V4_DEFAULTS.maxAttempts);
  const attempts = (Array.isArray(history) ? history : []).filter(h => h && !/^(PASS|OK|ERROR)$/i.test(String(h.result || ''))).length; // ERROR = setup/infra failure, no writer ran
  return { exhausted: attempts >= max, attempts, max };
}
export const budgetNote = ab => `WRONG: ${ab.attempts} attempts failed (limit ${ab.max}); lc does not start another writer run for this task.\nTRIED: ${ab.attempts} earlier loop run(s) ended without PASS.\nSUGGEST: change approach (different harness / split the task / lead edits); raise \`attempts: N\` in the task front matter only if you changed the brief substantially.`;

// ---------- tiny-edit path (brief 181) ----------
// `tiny: true|false` wins. Heuristic (conservative): short brief, at most 2 named files, an explicit small change, no retry/continue/careful.
const TINY_WORDS = /\b(rename|renam\w+|one[- ]?liner|one[- ]line|1[- ]line|single line|typo|add (?:an? )?import|fix (?:the )?import|change (?:the )?import|swap)\b/i;
export function isTiny(meta, body, o = V4_DEFAULTS) {
  const v = String(meta?.tiny ?? '').trim();
  if (/^(off|false|no|0)$/i.test(v)) return false;
  if (/^(on|true|yes|1)$/i.test(v)) return true;
  if (meta?.retry || meta?.continue || isCareful(meta || {})) return false;
  const allow = Array.isArray(meta?.allow) ? meta.allow : [];
  if (!allow.length || allow.length > 2) return false;
  const text = String(body || '').trim();
  if (text.length > (o.tinyMaxChars || 500)) return false;
  return TINY_WORDS.test(text);
}

// ---------- citer (brief 181) ----------
export function citerTaskText({ brief, diff, rules, maxDiffChars }) {
  return `---\nrole: judge\nexplore: off\nthink: off\n---\n# Rule usage request\n\n## The task\n${clip(brief, 1500)}\n\n## Rules that were shown to the writer (numbered by id)\n${clip(rules, 4000)}\n\n## The final change\n\`\`\`diff\n${clip(diff, maxDiffChars || 14000)}\n\`\`\`\n\nWhich of the shown rules does the change follow, and which does it violate? Answer with the JSON object only.\n`;
}
// strict JSON {"followed":[ids],"violated":[ids]}; ids outside `shown` are dropped; an id in both lists counts as violated.
// -> { ok, followed, violated }
export function parseCiter(text, shown) {
  const ok = new Set(shown || []);
  const t = String(text || '').replace(/```(?:json)?/gi, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return { ok: false, followed: [], violated: [] };
  let j; try { j = JSON.parse(t.slice(a, b + 1)); } catch { return { ok: false, followed: [], violated: [] }; }
  if (!j || typeof j !== 'object' || (!Array.isArray(j.followed) && !Array.isArray(j.violated))) return { ok: false, followed: [], violated: [] };
  const clean = l => [...new Set((Array.isArray(l) ? l : []).map(x => String(x).trim()).filter(x => ok.has(x)))];
  const violated = clean(j.violated);
  return { ok: true, followed: clean(j.followed).filter(x => !violated.includes(x)), violated };
}
