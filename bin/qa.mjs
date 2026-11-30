// QA mode: skill cards for the local model, findings ledger, skill proposals, card tests, `lc qa ...` commands.
// Pure functions + small file helpers; lc.mjs wires gates, prompt composition and result recording into task runs.
import fs from 'node:fs';
import path from 'node:path';
import { didYouMean, closestLine, hint } from './suggest.mjs';

export const SEVS = ['blocker', 'high', 'medium', 'low', 'info'];
export const STATUSES = ['new', 'triaged', 'fixing', 'fixed', 'verified', 'wontfix', 'dup', 'invalid'];
const CLOSED = new Set(['fixed', 'verified', 'wontfix', 'invalid', 'dup']);
export const MAX_FINDINGS = 15, MAX_PROPOSALS = 2, MAX_PRODUCT = 3000;
const SKIP_DIRS = new Set(['tests', 'proposals']);

export const cardsDir = home => path.join(home, 'qa-cards');
export const qaDir = root => path.join(root, '.lc', 'qa');
const now = () => new Date().toISOString();

// ---------- front matter ----------
export function parseFront(text) {
  const t = String(text || '').replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(t);
  const meta = {};
  if (!m) return { meta, body: t };
  for (const line of m[1].split(/\r?\n/)) { const kv = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(line); if (kv) meta[kv[1].toLowerCase()] = kv[2]; }
  return { meta, body: t.slice(m[0].length) };
}

// ---------- cards ----------
export function listCards(home) {
  const root = cardsDir(home), out = [];
  const walk = (dir, rel) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!(rel === '' && SKIP_DIRS.has(e.name))) walk(path.join(dir, e.name), rel ? rel + '/' + e.name : e.name); continue; }
      if (!/\.md$/i.test(e.name) || /^readme\.md$/i.test(e.name)) continue;
      const file = path.join(dir, e.name);
      const { meta, body } = parseFront(fs.readFileSync(file, 'utf8'));
      if (!meta.name) continue; // not a card (no name: front matter)
      const name = meta.name.trim();
      out.push({ name, file, folder: rel || '.', roles: String(meta.roles || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
        tier: (meta.tier || 'commercial').toLowerCase(), model: (meta.model || 'local').toLowerCase(), source: meta.source || '', license: meta.license || '', version: meta.version || '', body });
    }
  };
  walk(root, '');
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export const closeNames = (name, names) => didYouMean(name, names, { max: 4 });

export const cardNames = meta => String(meta.cards || '').split(',').map(s => s.trim()).filter(Boolean);

export function qaMode(root) {
  try { return /\bnoncommercial\b/i.test(fs.readFileSync(path.join(qaDir(root), 'MODE'), 'utf8')) ? 'noncommercial' : 'commercial'; } catch { return 'commercial'; }
}

export function productText(root) {
  const f = path.join(qaDir(root), 'PRODUCT.md');
  if (!fs.existsSync(f)) return { text: '' };
  const t = fs.readFileSync(f, 'utf8').trim();
  if (t.length > MAX_PRODUCT) {
    const secs = t.split(/^(?=#{1,3}\s)/m).map(x => ({ h: (x.split('\n')[0] || '').slice(0, 40), n: x.length })).sort((a, b) => b.n - a.n).slice(0, 3);
    return { error: `.lc/qa/PRODUCT.md is ${t.length} chars (limit ${MAX_PRODUCT}), ${t.length - MAX_PRODUCT} too long: the small model's context must stay small. Longest sections: ${secs.map(x => `"${x.h}" ${x.n}`).join(', ')}; move detail to INVENTORY.md` };
  }
  return { text: t };
}

// Refusals that need no model. Returns an error string or ''.
export function cardGate(home, meta, root) {
  const names = cardNames(meta);
  if (meta.role === 'qa' && !names.length) { const q = listCards(home).filter(c => !c.roles.length || c.roles.includes('qa')).map(c => c.name).slice(0, 6); return `role qa needs cards: add "cards: <card names>" to the task header (cards for qa: ${q.join(', ') || 'none installed'}; lc qa cards lists all)`; }
  if (!names.length) return '';
  const all = listCards(home), known = all.map(c => c.name);
  for (const n of names) {
    const c = all.find(x => x.name.toLowerCase() === n.toLowerCase());
    if (!c) { const cl = closeNames(n, known); return `unknown card "${n}"${cl.length ? `: did you mean ${cl.map(x => '`' + x + '`').join(', ')}?` : ''} (installed: ${known.slice(0, 8).join(', ')}${known.length > 8 ? ', ...' : ''}; lc qa cards lists all with roles)`; }
    if (c.roles.length && !c.roles.includes(meta.role)) { const ok = all.filter(x => x.roles.includes(meta.role)).map(x => x.name).slice(0, 6); return `card ${c.name} is for roles ${c.roles.join(', ')}, not ${meta.role}: change the task to role: ${c.roles[0]}, or use a card for ${meta.role}${ok.length ? ' (' + ok.join(', ') + ')' : ' (none installed)'}`; }
    if (['haiku', 'checker'].includes(c.model)) return `card ${c.name} is checker-tier: the lead runs it with a checker subagent (lc qa compose ${c.name} --role ${c.roles[0] || 'qa'} --input <file> prints the prompt)`;
    if (c.tier === 'noncommercial' && qaMode(root) !== 'noncommercial') return `card ${c.name} is noncommercial-tier (licence: ${c.license || 'see card'}) and this repo is in commercial mode (.lc/qa/MODE): the ARCHITECT must decide, then run: lc qa mode noncommercial --agent <a> --reason "<why>"; or use a commercial-tier card instead`;
  }
  const p = productText(root);
  if (p.error) return p.error;
  return '';
}

// Same code for real tasks and `lc qa compose`: {system, prefix} (prefix goes at the top of the user message).
export function compose(home, root, meta, baseSystem) {
  const names = cardNames(meta);
  if (!names.length) return { system: baseSystem, prefix: '' };
  const all = listCards(home);
  const bodies = [];
  const rep = all.find(c => c.name === 'qa-report');
  if (rep) bodies.push(rep.body.trim());
  for (const n of names) { const c = all.find(x => x.name.toLowerCase() === n.toLowerCase()); if (c && c !== rep) bodies.push(c.body.trim()); }
  const p = productText(root);
  return { system: baseSystem + '\n\n' + bodies.join('\n\n---\n\n'), prefix: p.text ? `## Product (what this app is)\n${p.text}\n\n` : '' };
}

// ---------- findings / proposals parsing ----------
const SEP = '(?:\\u2014|\\u2013|--|-)';
const FINDING_RE = new RegExp(`^\\s*(?:[-*]\\s+)?FINDING:\\s*\\[(${SEVS.join('|')})\\]\\s*\\[([^\\]]+)\\]\\s*(.+?)\\s+${SEP}\\s+(.+?)\\s+${SEP}\\s+evidence:\\s*(.*?)\\s*$`, 'i');
const PROPOSAL_RE = new RegExp(`^\\s*(?:[-*]\\s+)?SKILL-PROPOSAL:\\s*(.+?)\\s+${SEP}\\s+when:\\s*(.+?)\\s+${SEP}\\s+steps:\\s*(.+?)\\s*$`, 'i');

// Small models wrap labels in markdown (**VERDICT:**, __FINDING__). Strip emphasis before parsing/grading.
export const plain = t => String(t || '').replace(/\*\*|__/g, '');
export function parseFinding(line) {
  const m = FINDING_RE.exec(String(line));
  return m ? { sev: m[1].toLowerCase(), kind: m[2].trim(), where: m[3].trim(), what: m[4].trim(), evidence: m[5].trim() } : null;
}
export function parseProposal(line) {
  const m = PROPOSAL_RE.exec(String(line));
  return m ? { name: m[1].trim(), when: m[2].trim(), steps: m[3].split(';').map(s => s.trim()).filter(Boolean) } : null;
}
// Why a FINDING:/SKILL-PROPOSAL: line did not parse (null when it parses or is not such a line).
export const FINDING_FORM = 'FINDING: [sev][kind] <where> — <what> — evidence: <evidence>  (sev: ' + SEVS.join('|') + ')';
export const PROPOSAL_FORM = 'SKILL-PROPOSAL: <name> — when: <when> — steps: <step; step>';
export function diagnoseLine(line) {
  const l = String(line).trim().replace(/^[-*]\s+/, '');
  if (/^FINDING:/i.test(l) && !parseFinding(l)) {
    const sev = /^FINDING:\s*\[([^\]]*)\]/i.exec(l);
    if (!sev) return { kind: 'finding', reason: 'missing [severity] right after "FINDING:"' };
    if (!SEVS.includes(sev[1].trim().toLowerCase())) return { kind: 'finding', reason: 'unknown severity "' + sev[1] + '"' + hint(sev[1], SEVS) + ' (use ' + SEVS.join('|') + ')' };
    if (!/^FINDING:\s*\[[^\]]*\]\s*\[[^\]]+\]/i.test(l)) return { kind: 'finding', reason: 'missing [kind] after [' + sev[1] + ']' };
    if (!/evidence:/i.test(l)) return { kind: 'finding', reason: 'missing "evidence:"' };
    return { kind: 'finding', reason: 'missing " — " separators (need "<where> — <what> — evidence: ...", a plain " - " also works)' };
  }
  if (/^SKILL-PROPOSAL:/i.test(l) && !parseProposal(l)) {
    const miss = ['when:', 'steps:'].filter(k => !l.toLowerCase().includes(k));
    return { kind: 'proposal', reason: miss.length ? 'missing "' + miss.join('", "') + '"' : 'missing " — " separators between name, when: and steps:' };
  }
  return null;
}
export function parseReport(text) {
  const lines = String(text || '').split(/\r?\n/);
  const unparsed = lines.map(l => { const d = diagnoseLine(l); return d ? { ...d, line: l.trim().slice(0, 300) } : null; }).filter(Boolean);
  return { findings: lines.map(parseFinding).filter(Boolean), proposals: lines.map(parseProposal).filter(Boolean), unparsed };
}

const normKey = (kind, where) => (kind + '|' + where).toLowerCase().replace(/\s+/g, ' ').replace(/[\s.,;:!?]+$/g, '').trim();

// ---------- jsonl ledger ----------
const readJsonl = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const writeJsonl = (f, rows) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const tmp = f + '.tmp' + process.pid; fs.writeFileSync(tmp, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')); fs.renameSync(tmp, f); };
const appendJsonl = (f, rows) => { if (!rows.length) return; fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };
const nextId = (rows, p) => rows.reduce((m, r) => Math.max(m, +String(r.id || '').slice(1) || 0), 0) + 1;

export const findingsFile = root => path.join(qaDir(root), 'findings.jsonl');
export const proposalsFile = root => path.join(qaDir(root), 'skill-proposals.jsonl');
export const unparsedFile = root => path.join(qaDir(root), 'unparsed.jsonl');
export const inboxFile = home => path.join(cardsDir(home), 'proposals', 'inbox.jsonl');

export function addFindings(root, list, ctx = {}) {
  const rows = readJsonl(findingsFile(root));
  let n = nextId(rows, 'F');
  const added = [];
  for (const f of list) {
    const key = normKey(f.kind, f.where);
    const orig = rows.find(r => !CLOSED.has(r.status) && r.status !== 'dup' && normKey(r.kind, r.where) === key);
    const row = { id: 'F' + n++, sev: f.sev, kind: f.kind, where: f.where, what: f.what, evidence: f.evidence, task: ctx.task || '', agent: ctx.agent || '', time: now(),
      status: orig ? 'dup' : 'new', dupOf: orig ? orig.id : null, notes: [] };
    rows.push(row); added.push(row);
  }
  appendJsonl(findingsFile(root), added);
  return added;
}

// lc qa finding U# --promote [--as "<FINDING line>"] | --invalid | --set open|invalid [--note T]: triage a tester id (an unparsed
// finding line). --promote turns it into an F# (the stored line must parse, else --as supplies the corrected line); --invalid closes it.
export const U_STATUSES = ['open', 'promoted', 'invalid'];
export function unparsedTriage(id, fl, { root, agent = 'main', log = console.log }) {
  const rows = readJsonl(unparsedFile(root));
  const u = rows.find(r => r.id.toLowerCase() === String(id).toLowerCase());
  if (!u) { const ids = rows.map(r => r.id); log(`ERROR: no tester id ${id}${hint(String(id), ids)}${ids.length ? ' (latest: ' + ids.slice(-3).join(', ') + ')' : ' (nothing unparsed)'}; lc qa findings --unparsed --all lists them`); return 1; }
  const who = `${agent} ${now()}`; u.notes ||= [];
  if (fl.promote && (fl.invalid || fl.set)) { log('ERROR: use one of --promote, --invalid, --set'); return 1; }
  if (fl.promote) {
    if (u.status === 'promoted') { log(`ERROR: ${u.id} was already promoted to ${u.promotedTo}`); return 1; }
    const src = typeof fl.as === 'string' ? fl.as : u.line;
    const srcLine = String(src).trim().replace(/^[-*]\s+/, '');
    const f = parseFinding(srcLine);
    if (!f) { const d = diagnoseLine(srcLine); log(`ERROR: ${u.id} does not parse${d ? ': ' + d.reason : ''}. Fix: lc qa finding ${u.id} --promote --as "<corrected FINDING line>"  (form: ${FINDING_FORM}), or --invalid`); return 1; }
    const [row] = addFindings(root, [f], { agent: u.agent || agent, task: u.task || 'manual' });
    u.status = 'promoted'; u.promotedTo = row.id; u.notes.push(`${who}: promoted to ${row.id}`);
    if (typeof fl.note === 'string') u.notes.push(`${who}: ${fl.note}`);
    writeJsonl(unparsedFile(root), rows); log(`${u.id} promoted -> ${fmtF(row)}`); return 0;
  }
  const want = fl.invalid ? 'invalid' : typeof fl.set === 'string' ? fl.set : null;
  if (want) {
    if (!U_STATUSES.includes(want) || want === 'promoted') { log(`ERROR: tester ids take status open or invalid${hint(want, ['open', 'invalid'])}; to make an F# use --promote`); return 1; }
    u.status = want; u.notes.push(`${who}: status -> ${want}`);
  }
  if (typeof fl.note === 'string') u.notes.push(`${who}: ${fl.note}`);
  if (!want && typeof fl.note !== 'string') { log(JSON.stringify(u, null, 2)); return 0; }
  writeJsonl(unparsedFile(root), rows); log(`${u.id} ${u.status}: ${u.reason}`); return 0;
}

export function addProposals(root, home, list, ctx = {}) {
  const inbox = readJsonl(inboxFile(home)), repoRows = readJsonl(proposalsFile(root));
  let n = Math.max(nextId(inbox, 'P'), nextId(repoRows, 'P'));
  const added = list.map(p => ({ id: 'P' + n++, name: p.name, when: p.when, steps: p.steps, task: ctx.task || '', agent: ctx.agent || '', repo: root, time: now(), status: 'new' }));
  appendJsonl(proposalsFile(root), added);
  appendJsonl(inboxFile(home), added);
  return added;
}

// Called by lc after a task WITH cards finished. text = answer (text roles) or NOTES (edit roles).
export function recordTask(root, home, meta, text, ctx = {}) {
  if (!cardNames(meta).length) return null;
  const rep = parseReport(plain(text));
  const dropped = Math.max(0, rep.findings.length - MAX_FINDINGS) + Math.max(0, rep.proposals.length - MAX_PROPOSALS);
  const fs_ = addFindings(root, rep.findings.slice(0, MAX_FINDINGS), ctx);
  const ps = addProposals(root, home, rep.proposals.slice(0, MAX_PROPOSALS), ctx);
  const ur = readJsonl(unparsedFile(root)); let un = nextId(ur, 'U');
  const uAdded = rep.unparsed.map(u => ({ id: 'U' + un++, kind: u.kind, reason: u.reason, line: u.line, task: ctx.task || '', agent: ctx.agent || '', time: now(), status: 'open' }));
  appendJsonl(unparsedFile(root), uAdded);
  const bySev = {}; for (const f of fs_) bySev[f.sev] = (bySev[f.sev] || 0) + 1;
  const sevTxt = SEVS.filter(s => bySev[s] && (s === 'blocker' || s === 'high')).map(s => `${bySev[s]} ${s}`).join(', ');
  const line = `qa: ${fs_.length} finding${fs_.length === 1 ? '' : 's'}${sevTxt ? ` (${sevTxt})` : ''}, ${ps.length} skill proposal${ps.length === 1 ? '' : 's'}${uAdded.length ? `, ${uAdded.length} unparsed: ${[...new Set(uAdded.map(u => u.reason))].slice(0, 2).join('; ')} (lc qa findings --unparsed)` : ''}${dropped ? `; ${dropped} dropped (cap ${MAX_FINDINGS} findings / ${MAX_PROPOSALS} proposals per task)` : ''}`;
  return { findings: fs_.length, unparsed: uAdded.length, bySev, dup: fs_.filter(f => f.dupOf).length, proposals: ps.length, dropped, ids: fs_.map(f => f.id), line };
}

// ---------- card test grading ----------
export function parseCase(text) {
  const { meta, body } = parseFront(text);
  const sec = n => { const m = new RegExp(`^##\\s*${n}\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'im').exec(body); return m ? m[1].replace(/^\r?\n/, '').replace(/\s+$/, '') : ''; };
  const expect = sec('Expect').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
    const m = /^(contains|not|regex|count):\s*(.*)$/i.exec(l); return m ? { kind: m[1].toLowerCase(), arg: m[2].trim() } : null;
  }).filter(Boolean);
  const errors = [];
  const all = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  let inExpect = false, sawExpect = false, sawInput = false;
  all.forEach((l, i) => {
    const h = /^##\s*(.*?)\s*$/.exec(l);
    if (h) { inExpect = /^expect$/i.test(h[1]); sawExpect ||= inExpect; sawInput ||= /^input$/i.test(h[1]); return; }
    if (inExpect && l.trim() && !/^(contains|not|regex|count):/i.test(l.trim())) {
      const kw = /^([A-Za-z]+)\s*:/.exec(l.trim());
      errors.push('line ' + (i + 1) + ': expectation "' + l.trim().slice(0, 50) + '" is not one of contains:/not:/regex:/count:' + (kw ? hint(kw[1].toLowerCase(), ['contains', 'not', 'regex', 'count']) : ' (each line is "kind: argument")'));
    }
  });
  if (!sawInput) errors.push('no "## Input" section (the task text sent to the model)');
  if (!sawExpect) errors.push('no "## Expect" section (lines like "contains: text", "regex: /re/", "not: text", "count: /re/ >= 2")');
  else if (!expect.length && !errors.length) errors.push('"## Expect" has no expectations');
  return { meta, input: sec('Input'), expect, errors };
}
function mkRegex(src, flags = 'im') { const m = /^\/(.*)\/([a-z]*)$/s.exec(src); return m ? new RegExp(m[1], m[2] || flags) : new RegExp(src, flags); }
export function gradeAnswer(expect, answer) {
  const a = plain(answer), low = a.toLowerCase();
  return expect.map(e => {
    let ok = false, why = '', hintTxt = '';
    try {
      if (e.kind === 'contains') ok = low.includes(e.arg.toLowerCase());
      else if (e.kind === 'not') ok = !low.includes(e.arg.toLowerCase());
      else if (e.kind === 'regex') ok = mkRegex(e.arg).test(a);
      else if (e.kind === 'count') {
        const m = /^(.*?)\s*(>=|<=|==|>|<)\s*(\d+)\s*$/.exec(e.arg);
        if (!m) why = 'bad count syntax: write count: <regex> >= N (operators >= <= == > <)';
        else { const re = mkRegex(m[1], 'gim'); const re2 = re.global ? re : new RegExp(re.source, re.flags + 'g'); const c = (a.match(re2) || []).length; const N = +m[3];
          ok = { '>=': c >= N, '<=': c <= N, '==': c === N, '>': c > N, '<': c < N }[m[2]]; why = `found ${c}`; }
      }
    } catch (err) { why = 'bad regex: ' + err.message + ' (write regex: as plain text or /pattern/flags)'; }
    if (!ok) {
      const lines = a.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      if (!a.trim()) hintTxt = 'the answer is empty (task failed or was truncated?)';
      else if (e.kind === 'contains') hintTxt = 'text not found; closest answer line: "' + closestLine(a, e.arg) + '"';
      else if (e.kind === 'regex') hintTxt = 'regex not found; closest answer line: "' + closestLine(a, e.arg.replace(/[\\^$.*+?()[\]{}|\/]/g, ' ')) + '"';
      else if (e.kind === 'not') { const l = lines.find(x => x.toLowerCase().includes(e.arg.toLowerCase())); hintTxt = l ? 'forbidden text present in line: "' + l.slice(0, 120) + '"' : ''; }
      else if (e.kind === 'count' && !why.startsWith('bad')) {
        const m = /^(.*?)\s*(>=|<=|==|>|<)\s*(\d+)\s*$/.exec(e.arg);
        try { const re = mkRegex(m[1], 'im'); const hits = lines.filter(x => re.test(x)).slice(0, 3);
          hintTxt = 'wanted count ' + m[2] + ' ' + m[3] + ', ' + why + (hits.length ? '; matching lines: ' + hits.map(x => '"' + x.slice(0, 60) + '"').join(' | ') : '; no line matches'); } catch {}
      }
      hintTxt = hintTxt.slice(0, 300);
    }
    return { ...e, ok, why, hint: hintTxt };
  });
}

// ---------- RESULTS.md ----------
const resultsFile = home => path.join(cardsDir(home), 'tests', 'RESULTS.md');
export function lastResults(home) {
  const out = {}; // card -> {case -> {pass, n}}
  let t = ''; try { t = fs.readFileSync(resultsFile(home), 'utf8'); } catch { return out; }
  for (const l of t.split('\n')) {
    const m = /^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(\d+)\/(\d+|SKIP-VM)\s*\|/.exec(l);
    if (m && m[1] !== 'card' && !/^-+$/.test(m[1])) (out[m[1]] ||= {})[m[2]] = m[4] === 'SKIP-VM' ? { skip: true } : { pass: +m[3], n: +m[4] };
  }
  return out;
}

// ---------- CLI ----------
function parseArgv(argv) {
  const pos = [], fl = {};
  const VAL = new Set(['agent', 'reason', 'status', 'sev', 'kind', 'set', 'dup', 'note', 'role', 'input', 'repo', 'root', 'n', 'vm', 'as']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (VAL.has(k) && argv[i + 1] !== undefined) fl[k] = argv[++i]; else fl[k] = true;
  }
  return { pos, fl };
}
const fmtF = f => `${f.id.padEnd(5)} ${f.sev.padEnd(8)} ${f.status.padEnd(8)} [${f.kind}] ${f.where.slice(0, 50)} - ${f.what.slice(0, 110)}${f.dupOf ? ` (dup of ${f.dupOf})` : ''}`;
const TEMPLATE_HEAD = { 'PRODUCT.md': '# Product (what this app is)\n\nOne short paragraph: what it is, who uses it, what matters most. Max 3000 chars.\n', 'INVENTORY.md': '# Inventory\n\n## Screens / features\n\n## Flows\n', 'CHARTERS.md': '# Test charters\n\n## Charter\nMission:\nAreas:\nTime box:\n' };

// deps: {HOME, cfg, rootOf(path), runTask(cfg, file, root, agent, ropts), isUp(cfg), outOf(taskFile), rolePrompt(role), log}
export async function cli(argv, deps) {
  const { pos, fl } = parseArgv(argv);
  const sub = pos.shift();
  { const KNOWN = ['agent', 'reason', 'status', 'sev', 'kind', 'set', 'dup', 'note', 'role', 'input', 'repo', 'root', 'n', 'vm', 'all', 'keep', 'grade', 'unparsed'];
    const bad = Object.keys(fl).filter(k => !KNOWN.includes(k));
    if (bad.length) { (deps.log || console.log)(bad.map(k => 'ERROR: unknown flag --' + k + hint(k, KNOWN)).join('\n') + '\nflags: ' + KNOWN.map(k => '--' + k).join(' ')); return 1; } }
  const log = deps.log || console.log;
  const home = deps.HOME;
  const root = deps.rootOf(String(fl.root || fl.repo || process.cwd()));
  const agent = typeof fl.agent === 'string' ? fl.agent : 'main';

  if (sub === 'init') {
    const d = qaDir(root); fs.mkdirSync(d, { recursive: true });
    const made = [];
    for (const [f, head] of Object.entries(TEMPLATE_HEAD)) {
      const dst = path.join(d, f); if (fs.existsSync(dst)) continue;
      const src = path.join(home, 'skill', 'qa', 'templates', f);
      fs.writeFileSync(dst, fs.existsSync(src) ? fs.readFileSync(src, 'utf8') : head); made.push(f);
    }
    if (!fs.existsSync(path.join(d, 'MODE'))) { fs.writeFileSync(path.join(d, 'MODE'), 'commercial\n'); made.push('MODE'); }
    log(`qa init: ${path.relative(process.cwd(), d) || d} ${made.length ? 'created ' + made.join(', ') : '(already set up, nothing overwritten)'}`);
    return 0;
  }
  if (sub === 'mode') {
    const want = pos[0];
    if (!want) { log(`qa mode: ${qaMode(root)}`); return 0; }
    if (!['commercial', 'noncommercial'].includes(want)) { log(`ERROR: mode "${want}" is not valid${hint(want, ['commercial', 'noncommercial'])}; use commercial or noncommercial`); return 1; }
    if (typeof fl.agent !== 'string' || typeof fl.reason !== 'string') { log('usage: lc qa mode <commercial|noncommercial> --agent <a> --reason "<why>"'); return 1; }
    const d = qaDir(root); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'MODE'), want + '\n');
    fs.appendFileSync(path.join(d, 'mode.log'), `${now()} ${agent} -> ${want}: ${fl.reason}\n`);
    log(`qa mode: ${want} (logged)`); return 0;
  }
  if (sub === 'findings') {
    if (fl.unparsed) {
      const u = readJsonl(unparsedFile(root)).filter(r => fl.all || r.status === 'open');
      log(u.length ? u.map(r => r.id.padEnd(5) + ' ' + r.kind + ' (' + r.task + '): ' + r.reason + '\n      line: ' + r.line.slice(0, 160)).join('\n') + '\nexpected: ' + FINDING_FORM + '\nfix: lc qa add "<corrected FINDING line>" --agent <a>, or lc reply the task with the expected form' : 'no unparsed lines');
      return 0;
    }
    if (fl.status && !STATUSES.includes(fl.status)) { log('ERROR: unknown status "' + fl.status + '"' + hint(fl.status, STATUSES) + ' (valid: ' + STATUSES.join(', ') + ')'); return 1; }
    if (fl.sev && !SEVS.includes(fl.sev)) { log('ERROR: unknown severity "' + fl.sev + '"' + hint(fl.sev, SEVS) + ' (valid: ' + SEVS.join(', ') + ')'); return 1; }
    let rows = readJsonl(findingsFile(root));
    if (!fl.all && !fl.status) rows = rows.filter(r => !CLOSED.has(r.status));
    if (fl.status) rows = rows.filter(r => r.status === fl.status);
    if (fl.sev) rows = rows.filter(r => r.sev === fl.sev);
    if (fl.kind) rows = rows.filter(r => r.kind.toLowerCase() === String(fl.kind).toLowerCase());
    rows.sort((a, b) => SEVS.indexOf(a.sev) - SEVS.indexOf(b.sev) || (+a.id.slice(1)) - (+b.id.slice(1)));
    log(rows.length ? rows.map(fmtF).join('\n') : 'no findings'); return 0;
  }
  if (sub === 'finding' && /^Ud+$/i.test(String(pos[0] || ''))) return unparsedTriage(pos[0], fl, { root, agent, log });
  if (sub === 'finding') {
    const id = pos[0]; const rows = readJsonl(findingsFile(root));
    const f = rows.find(r => r.id.toLowerCase() === String(id).toLowerCase());
    if (!f) { const ids = rows.map(r => r.id); log(`ERROR: no finding ${id}${hint(String(id), ids)}${ids.length ? ' (latest: ' + ids.slice(-3).join(', ') + ')' : ' (the ledger is empty)'}; lc qa findings --all lists every id`); return 1; }
    const who = `${agent} ${now()}`;
    if (typeof fl.set === 'string') { if (!STATUSES.includes(fl.set)) { log(`ERROR: unknown status "${fl.set}"${hint(fl.set, STATUSES)}; valid: ${STATUSES.join(', ')}`); return 1; } f.status = fl.set; f.notes.push(`${who}: status -> ${fl.set}`); }
    if (typeof fl.dup === 'string') {
      if (!rows.some(r => r.id.toLowerCase() === fl.dup.toLowerCase())) { log(`ERROR: --dup ${fl.dup} is not a finding${hint(fl.dup, rows.map(r => r.id))}; lc qa findings --all lists ids`); return 1; }
      f.dupOf = fl.dup.toUpperCase(); f.status = 'dup'; f.notes.push(`${who}: dup of ${f.dupOf}`);
    }
    if (typeof fl.note === 'string') f.notes.push(`${who}: ${fl.note}`);
    writeJsonl(findingsFile(root), rows);
    if (pos.length === 1 && !fl.set && !fl.dup && !fl.note) log(JSON.stringify(f, null, 2)); else log(fmtF(f));
    return 0;
  }
  if (sub === 'add') {
    const f = parseFinding(pos[0] || '');
    if (!f) { const d = diagnoseLine(pos[0] || ''); log('ERROR: could not parse' + (d ? ': ' + d.reason : (pos[0] ? ': the line must start with "FINDING:"' : ': no line given')) + '. expected: ' + FINDING_FORM); return 1; }
    const [row] = addFindings(root, [f], { agent, task: 'manual' }); log(fmtF(row)); return 0;
  }
  if (sub === 'proposals') {
    const seen = new Set(), rows = [];
    for (const r of [...readJsonl(proposalsFile(root)), ...readJsonl(inboxFile(home))]) { const k = r.id + '|' + r.repo; if (!seen.has(k)) { seen.add(k); rows.push(r); } }
    const list = fl.all ? rows : rows.filter(r => r.status === 'new');
    log(list.length ? list.map(r => `${r.id.padEnd(5)} ${r.status.padEnd(8)} ${r.name} - when: ${r.when.slice(0, 70)} - steps: ${r.steps.join('; ').slice(0, 120)}`).join('\n') : 'no proposals'); return 0;
  }
  if (sub === 'proposal') {
    const [id, verb] = pos;
    if (!['accept', 'reject'].includes(verb)) { log(`ERROR: verb "${verb || ''}" is not accept or reject${hint(String(verb || ''), ['accept', 'reject'])}; usage: lc qa proposal <P#> accept|reject --note "<why>" --agent <a>`); return 1; }
    let hit = 0;
    for (const f of [proposalsFile(root), inboxFile(home)]) {
      const rows = readJsonl(f); let ch = false;
      for (const r of rows) if (r.id.toLowerCase() === String(id).toLowerCase() && (f === proposalsFile(root) || path.resolve(r.repo || '') === path.resolve(root))) { r.status = verb === 'accept' ? 'accepted' : 'rejected'; r.note = fl.note || ''; r.decidedBy = agent; r.decided = now(); ch = true; hit++; }
      if (ch) writeJsonl(f, rows);
    }
    log(hit ? `${id} ${verb}ed (Claude writes the card)` : `ERROR: no proposal ${id} for this repo; lc qa proposals --all lists ids`); return hit ? 0 : 1;
  }
  if (sub === 'cards') {
    const res = lastResults(home);
    const rows = listCards(home).map(c => { const r = res[c.name]; const cs = r ? Object.values(r) : [];
      const test = !cs.length ? '-' : cs.every(x => x.skip) ? 'SKIP-VM' : cs.filter(x => !x.skip).every(x => x.pass === x.n) ? 'pass' : `FAIL ${cs.filter(x => !x.skip).reduce((s, x) => s + x.pass, 0)}/${cs.filter(x => !x.skip).reduce((s, x) => s + x.n, 0)}`;
      return [c.name, c.folder, c.roles.join(',') || '(any)', c.tier, c.model, test]; });
    const head = ['name', 'folder', 'roles', 'tier', 'model', 'last test'];
    const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
    log([head, ...rows].map(r => r.map((c, i) => c.padEnd(w[i])).join(' | ')).join('\n')); return 0;
  }
  if (sub === 'compose') {
    const card = pos[0];
    if (!card || typeof fl.role !== 'string') { log('usage: lc qa compose <card> --role <r> --input <file.md> [--repo <path>]'); return 1; }
    const meta = { role: fl.role.toLowerCase(), cards: card };
    const g = cardGate(home, { ...meta }, root, { compose: true });
    // a Haiku-tier card is exactly what compose is for
    const isHaikuOnly = /(Haiku|checker)-tier/i.test(g);
    if (g && !isHaikuOnly) { log('ERROR: ' + g); return 1; }
    // Note: g is a gate message; if it contains 'Haiku-tier' it must pass (isHaikuOnly=true)
    // We now accept both 'haiku' and 'checker' as valid model names for checker-tier cards.
    const input = typeof fl.input === 'string' ? fs.readFileSync(fl.input, 'utf8') : '';
    const base = deps.rolePrompt(meta.role);
    const c = compose(home, root, meta, base);
    log(`===== SYSTEM =====\n${c.system}\n\n===== USER =====\n${c.prefix}${parseFront(input).body}`); return 0;
  }
  if (sub === 'cardtest') return cardtest(pos, fl, deps, { home, log });
  { const SUBS = ['init', 'mode', 'findings', 'finding', 'add', 'proposals', 'proposal', 'cards', 'compose', 'cardtest']; if (sub) log(`ERROR: unknown subcommand "${sub}"${hint(sub, SUBS)}`); }
  log('usage: lc qa init | mode [m] --agent a --reason r | findings [--status s --sev s --kind k --all] | finding <F#> [--set s] [--dup F#] [--note t] | add "<FINDING line>" | proposals [--all] | proposal <P#> accept|reject --note t | cards | compose <card> --role r --input f | cardtest <card|--all> [--n 2] [--vm <leased vm>] | cardtest --grade <case.md> <answer.txt>');
  return 1;
}

async function cardtest(pos, fl, deps, { home, log }) {
  if (fl.grade) {
    const [caseFile, ansFile] = pos;
    if (!caseFile || !ansFile) { log('usage: lc qa cardtest --grade <case.md> <answer.txt>'); return 1; }
    for (const f of [caseFile, ansFile]) if (!fs.existsSync(f)) { log('ERROR: file not found: ' + f + hint(path.basename(f), fs.existsSync(path.dirname(path.resolve(f))) ? fs.readdirSync(path.dirname(path.resolve(f))) : []) + '; usage: lc qa cardtest --grade <case.md> <answer.txt>'); return 1; }
    const pc = parseCase(fs.readFileSync(caseFile, 'utf8'));
    if (pc.errors.length) { log('ERROR: ' + caseFile + ': ' + pc.errors.join('; ')); return 1; }
    const res = gradeAnswer(pc.expect, fs.readFileSync(ansFile, 'utf8'));
    for (const r of res) log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.kind}: ${r.arg}${r.why ? ' (' + r.why + ')' : ''}${!r.ok && r.hint ? '\n      hint: ' + r.hint : ''}`);
    const ok = res.length > 0 && res.every(r => r.ok);
    log(ok ? 'ALL PASS' : 'SOME FAILED'); return ok ? 0 : 1;
  }
  const tdir = path.join(cardsDir(home), 'tests');
  // positional: <card> or <card>/<case>, several allowed
  const only = new Map(); for (const p of pos) { const [c, k] = String(p).split('/'); if (!only.has(c)) only.set(c, new Set()); if (k) only.get(c).add(k); }
  let cards = fl.all ? (fs.existsSync(tdir) ? fs.readdirSync(tdir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('_')).map(e => e.name) : []) : [...only.keys()];
  if (!cards.length) { log('ERROR: no card given. usage: lc qa cardtest <card>[/<case>] | --all [--n 2]'); return 1; }
  const haveCards = fs.existsSync(tdir) ? fs.readdirSync(tdir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('_')).map(e => e.name) : [];
  if (!fl.all) for (const c of cards) {
    if (!haveCards.includes(c)) { log('ERROR: no test cases for card "' + c + '"' + hint(c, haveCards) + ' (cards with cases: ' + (haveCards.join(', ') || 'none') + ')'); return 1; }
    for (const k of only.get(c) || []) {
      const names = fs.readdirSync(path.join(tdir, c)).filter(x => x.endsWith('.case.md')).map(x => x.replace(/\.case\.md$/, ''));
      if (!names.includes(k)) { log('ERROR: card ' + c + ' has no case "' + k + '"' + hint(k, names) + ' (cases: ' + (names.join(', ') || 'none') + '); form is <card>/<case>'); return 1; }
    }
  }
  const cases = [];
  for (const c of cards) {
    const d = path.join(tdir, c);
    for (const f of fs.existsSync(d) ? fs.readdirSync(d).filter(x => x.endsWith('.case.md') && !(only.get(c)?.size && !only.get(c).has(x.replace(/.case.md$/, '')))).sort() : []) cases.push({ card: c, name: f.replace(/\.case\.md$/, ''), ...parseCase(fs.readFileSync(path.join(d, f), 'utf8')) });
  }
  if (!cases.length) { log('ERROR: no cases found: add qa-cards/tests/<card>/<name>.case.md (front matter role:, ## Input, ## Expect)'); return 1; }
  { const bad = cases.filter(c => c.errors.length); if (bad.length) { for (const c of bad) log('ERROR: case ' + c.card + '/' + c.name + ' (qa-cards/tests/' + c.card + '/' + c.name + '.case.md): ' + c.errors.join('; ')); return 1; } }
  const vmName = typeof fl.vm === 'string' ? fl.vm : '';
  const needModel = cases.some(c => (c.meta.role || 'qa').toLowerCase() !== 'browsertest' || (vmName && c.meta.site));
  if (needModel && !(await deps.isUp(deps.cfg))) { log('ERROR: server down: cardtest needs the local model for these cases. Start it with: lc start (then re-run), or grade saved answers offline with: lc qa cardtest --grade <case.md> <answer.txt>'); return 2; }
  const n = Math.max(1, +(fl.n || cases[0].meta.n || 2));
  const run = path.join(home, 'state', 'cardtest', new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(run, { recursive: true });
  const rows = [];
  for (const c of cases) {
    const role = (c.meta.role || 'qa').toLowerCase();
    const cardList = [c.card, ...String(c.meta.cards || '').split(',').map(s => s.trim()).filter(Boolean)].filter((x, i, a) => a.indexOf(x) === i).join(', ');
    const meta = { role, cards: cardList };
    const tmpRoot = path.join(run, 'root'); fs.mkdirSync(tmpRoot, { recursive: true });
    const g = cardGate(home, meta, tmpRoot);
    if (g) { rows.push({ card: c.card, name: c.name, pass: 0, n: 1, failed: ['gate: ' + g] }); continue; }
    let extra = '';
    if (role === 'browsertest') {
      compose(home, tmpRoot, meta, deps.rolePrompt(role));
      const src = c.meta.site ? path.resolve(tdir, c.meta.site) : '';
      if (!vmName || !src || !src.startsWith(tdir + path.sep) || !fs.existsSync(src)) {
        log(`SKIP-VM ${c.card}/${c.name}: needs --vm (lease: lc vm open <vm> --agent cardtest)${c.meta.site ? '' : ' and a "site:" folder in the case'}`);
        rows.push({ card: c.card, name: c.name, skip: true, failed: [] }); continue;
      }
      const clean = s => s.replace(/[^\w.-]/g, '_');
      const serve = 'qa-site/' + clean(c.card) + '-' + clean(c.name);
      fs.cpSync(src, path.join(tmpRoot, serve), { recursive: true });
      extra = `serve: ${serve}\nvm: ${vmName}\n`;
    }
    let pass = 0; const failed = new Set(); const details = new Map();
    for (let i = 1; i <= n; i++) {
      const tf = path.join(run, `${c.card}-${c.name}-${i}.md`);
      fs.writeFileSync(tf, `---\nrole: ${role}\ncards: ${cardList}\n${extra}---\n${c.input}\n`);
      let ans = '';
      try { const r = await deps.runTask(deps.cfg, tf, tmpRoot, 'cardtest', { noClaims: true }); ans = deps.outOf(tf); if (!ans && r?.error) failed.add('run error: ' + String(r.error).slice(0, 100)); } catch (e) { failed.add('run error: ' + String(e.message || e).slice(0, 100)); }
      if (fl.keep) { const kd = path.join(home, 'state', 'cardtest-answers'); fs.mkdirSync(kd, { recursive: true }); fs.writeFileSync(path.join(kd, `${c.card}-${c.name}-${i}.txt`), ans || ''); }
      const res = gradeAnswer(c.expect, ans);
      if (res.length && res.every(r => r.ok) && ans) pass++; else for (const r of res.filter(x => !x.ok)) { failed.add(`${r.kind}: ${r.arg}`); if (r.hint && !details.has(`${r.kind}: ${r.arg}`)) details.set(`${r.kind}: ${r.arg}`, r.hint); }
    }
    rows.push({ card: c.card, name: c.name, pass, n, failed: [...failed], details });
  }
  const lines = [`\n## ${new Date().toISOString().slice(0, 16).replace('T', ' ')} (n=${n})`, '', '| card | case | pass | failed expectations |', '|---|---|---|---|',
    ...rows.map(r => `| ${r.card} | ${r.name} | ${r.skip ? '0/SKIP-VM' : r.pass + '/' + r.n} | ${r.failed.join('; ').replace(/\|/g, '\\|') || '-'} |`)];
  fs.mkdirSync(tdir, { recursive: true });
  fs.appendFileSync(resultsFile(home), (fs.existsSync(resultsFile(home)) ? '' : '# Card test results\n') + lines.join('\n') + '\n');
  for (const r of rows) log(`${r.card}/${r.name}: ${r.skip ? 'SKIP-VM (composition only)' : r.pass + '/' + r.n}${r.failed.length ? '  failed: ' + r.failed.join('; ') : ''}${r.details ? [...r.details].map(([k, v]) => '\n    ' + k + ' -> ' + v).join('') : ''}`);
  try { fs.rmSync(run, { recursive: true, force: true }); } catch {}
  return rows.every(r => r.skip || r.pass === r.n) ? 0 : 1;
}
