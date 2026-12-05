// Draft ledger (brief 304): one row per local-model task, written at lead release (`lc release --all`) or by
// `lc stats --draft --backfill`, so we can tell which task TYPES are worth drafting (value = Claude scratch cost - Claude
// verify/repair cost - local time). Records state/draft-ledger.jsonl. Measurement only: nothing here changes routing;
// the thresholds in `thresholds()` stay inactive until a type has >= MIN_ROWS rows.
import fs from 'node:fs';
import path from 'node:path';
import { readJsonl, appendJsonl, parseSince } from './stats.mjs';

export const TYPES = ['module', 'sweep', 'tests', 'data', 'ui', 'wiring', 'fix', 'docs'];
export const MIN_ROWS = 12;
export const ledgerFile = home => path.join(home, 'state', 'draft-ledger.jsonl');
const loopFile = home => path.join(home, 'state', 'loopv5-log.jsonl');
const taskLogFile = home => path.join(home, 'state', 'task-log.jsonl');
const keyOf = r => [r.repo, r.agent, r.wave, r.task].join('|').toLowerCase();

// `type:` line of a task's front matter. meta = parseTask(...).meta (keys lower-cased). Default = role.
export function typeOf(meta = {}) {
  const t = String(meta.type || '').trim().toLowerCase();
  return TYPES.includes(t) ? t : (String(meta.role || 'coder').toLowerCase());
}
// Warn-only lint for a wave: tasks with a missing or unknown `type:`. Returns lines (empty = fine).
export function lintTypes(items) { // items: [{ name, meta }]
  const out = [];
  for (const { name, meta } of items) {
    const t = String(meta.type || '').trim().toLowerCase();
    if (!t) out.push(`${name}: no "type:" line in the task front matter (one of ${TYPES.join(', ')}); the draft ledger will use the role`);
    else if (!TYPES.includes(t)) out.push(`${name}: unknown type "${t}" (use ${TYPES.join(', ')}); the draft ledger will use the role`);
  }
  return out;
}

// Last loopv5 row per task (a task can log several stages), keyed by repo|agent|wave|task.
export function lastRows(rows) {
  const m = new Map();
  for (const r of rows) if (r && r.task) m.set(keyOf({ repo: r.root, agent: r.agent || 'main', wave: r.wave, task: r.task }), r);
  return m;
}
function latestTaskLog(rows) {
  const m = new Map();
  for (const r of rows) if (r && r.task && !/\.v5$/.test(r.task) && r.role !== 'scout' && r.kind !== 'ask') m.set(keyOf({ repo: '', agent: r.agent || 'main', wave: r.wave, task: r.task }), r);
  return m;
}
// type from the task file when it can still be found (<root>/.lc/<wave>/<task>.md or one folder deeper)
export function findType(root, wave, task, parse) {
  try {
    const base = path.join(root, '.lc');
    const cands = [path.join(base, wave, task + '.md')];
    for (const d of fs.readdirSync(base, { withFileTypes: true })) if (d.isDirectory()) cands.push(path.join(base, d.name, wave, task + '.md'));
    for (const f of cands) if (fs.existsSync(f)) return typeOf(parse(fs.readFileSync(f, 'utf8')).meta);
  } catch {}
  return null;
}

// One ledger row. Fields not measurable today are null (listed by `lc stats --draft`).
export function buildRow(v5, tl = {}, extra = {}) {
  const drafted = (v5.add || 0) + (v5.del || 0);
  const pass = v5.status === 'OK';
  const landed = tl.lines != null && tl.outcome ? tl.lines : (pass ? drafted : 0);
  return {
    t: extra.t || new Date().toISOString(), repo: v5.root || '', job: extra.job || '', agent: v5.agent || 'main', wave: v5.wave || '', task: v5.task,
    role: v5.role || '', type: extra.type || v5.role || '', plannedSize: extra.plannedSize ?? null,
    drafted, landed, keptAtRelease: extra.keptAtRelease ?? null, keptSrc: extra.keptSrc || null,
    claudeEditedLcLines: null, handLines: extra.handLines ?? null,
    escalated: v5.status === 'ESCALATE', status: v5.status || '', fixRounds: v5.fixRounds || 0,
    haikuFixedLines: v5.repairAdd != null ? (v5.repairAdd || 0) + (v5.repairDel || 0) : null,
    haikuCalls: v5.haikuCalls || 0, haikuFixed: (v5.haikuWhy || []).includes('FIXED'), gateFailsBeforeClaude: null, reviewerFindings: null, claudeTok: null, claudeTurns: null,
    localSec: Math.round(v5.seconds || tl.runSec || 0), source: extra.source || 'release',
  };
}

// Rows for tasks not yet in the ledger. opts: { agent, root } restrict; parse = parseTask (for `type:`); audit = auditAgent result.
export function collect(home, opts = {}) {
  const have = new Set(readJsonl(ledgerFile(home)).map(keyOf));
  const tl = latestTaskLog(readJsonl(taskLogFile(home)));
  const out = [];
  for (const [, v5] of lastRows(readJsonl(loopFile(home)))) {
    if (opts.agent && (v5.agent || 'main') !== opts.agent) continue;
    if (opts.root && String(v5.root || '').toLowerCase() !== String(opts.root).toLowerCase()) continue;
    const k = keyOf({ repo: v5.root, agent: v5.agent || 'main', wave: v5.wave, task: v5.task });
    if (have.has(k)) continue;
    const type = opts.parse ? findType(v5.root, v5.wave, v5.task, opts.parse) : null;
    const a = opts.audit;
    let extra = { type: type || v5.role, source: opts.source || 'release' };
    if (a) { // agent-level kept share (lc lines still attributable at release / lc lines applied); per-task is not tracked
      const applied = (a.rows || []).reduce((s, r) => s + (r.lc || 0), 0);
      if (applied > 0) { const share = Math.min(1, a.lcLines / applied); extra = { ...extra, keptSrc: 'agent-audit', handLines: a.handLines, keptAtRelease: Math.round(((v5.add || 0) + (v5.del || 0)) * share) }; }
    }
    out.push(buildRow(v5, tl.get(keyOf({ repo: '', agent: v5.agent || 'main', wave: v5.wave, task: v5.task })), extra));
  }
  return out;
}
export function append(home, rows) { let n = 0; for (const r of rows) if (appendJsonl(ledgerFile(home), r)) n++; return n; }
// Release hook: never throws, never blocks the release.
export function recordRelease(home, root, agent, audit, parse) {
  try { return append(home, collect(home, { agent, root, audit, parse })); } catch { return 0; }
}
export function backfill(home, parse) { return append(home, collect(home, { parse, source: 'backfill' })); }

// ---------- report ----------
const med = a => { const s = a.filter(x => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
export function aggregate(rows, { by = 'type', since = 0 } = {}) {
  const g = new Map();
  for (const r of rows) {
    if (since && Date.parse(r.t) < since) continue;
    const key = by === 'role' ? r.role : r.type;
    if (!g.has(key)) g.set(key, []);
    g.get(key).push(r);
  }
  return [...g.entries()].map(([key, rs]) => {
    const withK = rs.filter(r => r.keptAtRelease != null && r.drafted > 0);
    const dr = withK.reduce((s, r) => s + r.drafted, 0), kept = withK.reduce((s, r) => s + r.keptAtRelease, 0);
    const keptLines = rs.reduce((s, r) => s + (r.keptAtRelease ?? r.landed ?? 0), 0);
    const ct = rs.filter(r => r.claudeTok != null);
    return {
      key, n: rs.length, escalated: rs.filter(r => r.escalated).length, E: rs.filter(r => r.escalated).length / rs.length,
      firstTryClean: rs.filter(r => r.status === 'OK' && !r.fixRounds && !(r.haikuFixedLines > 0) && !r.haikuFixed).length / rs.length,
      K: dr ? kept / dr : null, kN: withK.length, drafted: rs.reduce((s, r) => s + r.drafted, 0), landed: rs.reduce((s, r) => s + (r.landed || 0), 0),
      claudeTokPerKept: ct.length && keptLines ? ct.reduce((s, r) => s + r.claudeTok, 0) / keptLines : null,
      localSecPerKept: keptLines ? rs.reduce((s, r) => s + (r.localSec || 0), 0) / keptLines : null,
      medianFix: med(rs.map(r => r.fixRounds)), haikuFixed: rs.reduce((s, r) => s + (r.haikuFixedLines || 0), 0),
    };
  }).sort((a, b) => b.n - a.n);
}
// Routing proposal per type (brief 304 / design 2.3). Inactive below MIN_ROWS rows: returns 'inactive'.
export function thresholds(a) {
  if (a.n < MIN_ROWS) return { action: 'inactive', why: `${a.n}/${MIN_ROWS} rows` };
  if (a.K == null) return { action: 'inactive', why: 'no kept-lines data' };
  if (a.K < 0.6 || a.E > 0.35) return { action: 'shrink', why: `K ${a.K.toFixed(2)} E ${(a.E * 100).toFixed(0)}%` };
  if (a.K >= 0.85 && a.E <= 0.15) return { action: 'grow', why: `K ${a.K.toFixed(2)} E ${(a.E * 100).toFixed(0)}%` };
  return { action: 'hold', why: `K ${a.K.toFixed(2)} E ${(a.E * 100).toFixed(0)}%` };
}
export function emptyFields(rows) {
  const f = ['plannedSize', 'keptAtRelease', 'claudeEditedLcLines', 'handLines', 'haikuFixedLines', 'gateFailsBeforeClaude', 'reviewerFindings', 'claudeTok', 'claudeTurns'];
  return f.map(k => [k, rows.filter(r => r[k] == null).length]).filter(([, n]) => n === rows.length || n > rows.length / 2).map(([k, n]) => `${k} (${n}/${rows.length})`);
}
export function formatDraft(aggs, rows) {
  const p = x => (x == null ? '-' : (x * 100).toFixed(0) + '%'), f = (x, d = 1) => (x == null ? '-' : x.toFixed(d));
  const L = [`Draft ledger: ${rows.length} rows (${ledgerHint()})`, '', 'type/role    n  accept  firstTry  K(kept)  kN  drafted  landed  claudeTok/kept  localSec/kept  routing'];
  for (const a of aggs) {
    const th = thresholds(a);
    L.push(`${String(a.key).padEnd(10)} ${String(a.n).padStart(4)}  ${p(1 - a.E).padStart(5)}  ${p(a.firstTryClean).padStart(7)}  ${p(a.K).padStart(6)}  ${String(a.kN).padStart(3)}  ${String(a.drafted).padStart(7)}  ${String(a.landed).padStart(6)}  ${f(a.claudeTokPerKept, 0).padStart(13)}  ${f(a.localSecPerKept).padStart(12)}  ${th.action} (${th.why})`);
  }
  const ef = emptyFields(rows);
  L.push('', `Routing stays 'inactive' below ${MIN_ROWS} rows per type; no routing is changed by this report.`);
  if (ef.length) L.push('Mostly-empty fields (not yet instrumented): ' + ef.join(', '));
  return L.join('\n');
}
const ledgerHint = () => 'state/draft-ledger.jsonl';

export function draftCli({ home, flag, parse = null }) {
  if (flag('backfill')) {
    console.log(`backfilled ${backfill(home, parse)} row(s) into ${ledgerFile(home)}`);
  }
  const by = flag('by') === 'role' ? 'role' : 'type';
  const since = parseSince(flag('since'));
  const rows = readJsonl(ledgerFile(home)).filter(r => !since || Date.parse(r.t) >= since);
  if (!rows.length) { console.log('draft ledger is empty. Fix: lc stats --draft --backfill (rows from loopv5/task logs), or release a lead with lc release --all'); return 0; }
  const aggs = aggregate(rows, { by });
  console.log(flag('json') ? JSON.stringify({ aggs, thresholds: Object.fromEntries(aggs.map(a => [a.key, thresholds(a)])), emptyFields: emptyFields(rows) }, null, 2) : formatDraft(aggs, rows));
  return 0;
}
