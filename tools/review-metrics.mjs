#!/usr/bin/env node
// Per-chat-kind counts of tool-call classes from Claude Code transcripts (shared classifier: bin/callclass.mjs).
// Usage: node tools/review-metrics.mjs <transcript-folder> [--since YYYY-MM-DD] [--agents a,b] [--json] [--help]
// <transcript-folder> is a Claude project folder (~/.claude/projects/<proj>): top-level <session>.jsonl plus
// <session>/subagents/agent-*.jsonl are read. Compare two runs (before/after a skill change) for the same kinds.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callsFromRows, classifyCalls, sessionCwd } from '../bin/callclass.mjs';

export const CLASS_COLUMNS = ['read-project-source', 'read-tool-source', 'poll', 'edit-via-shell', 'hand-edit-source', 'lc-run', 'lc-ask'];
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p.text ?? '').join(' ') : '';

export function listTranscripts(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name.endsWith('.jsonl')) out.push({ file: p, main: true });
    else if (e.isDirectory()) {
      const sd = path.join(p, 'subagents'); let fs2 = [];
      try { fs2 = fs.readdirSync(sd); } catch { continue; }
      for (const f of fs2) if (f.endsWith('.jsonl')) out.push({ file: path.join(sd, f), main: false });
    }
  }
  return out;
}

export function chatKind(agent, prompt, main) {
  const a = String(agent || '').toLowerCase(), head = prompt.slice(0, 900);
  if (/architect/.test(a) || /you are the architect/i.test(head)) return 'architect';
  if (/^(tooling|loop|tuner|chat-tuner)|work only in .*(LCC-evolve|lc-kit)|lc-kit[\/]dev[\/]briefs/i.test(a + ' ' + head)) return 'tooling';
  if (/^(review|validate|summar)|^research|^check/.test(a)) return 'review';
  if (/qa|browser|tester|walk/.test(a)) return 'qa';
  if (/^lead|^lc-lead|section/.test(a) || /LEAD\.md/.test(head) || /\bbriefs[\/]\d+-/.test(head)) return 'lead';
  if (main) return 'main';
  return 'other';
}

export function summarizeChat(file, main = false) {
  const rows = []; for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch {} }
  const first = rows.find(r => r.type === 'user');
  const prompt = textOf(first?.message?.content);
  const m = /agent name (?:is )?`?([A-Za-z][\w.-]*\w)/i.exec(prompt) || /--agent\s+([\w.-]+)/.exec(prompt) || /You are (lead-[\w-]+)/i.exec(prompt) || /briefs[\\/]\d+-([\w-]+)\.md/.exec(prompt);
  const agent = m ? m[1] : '';
  const calls = callsFromRows(rows), cls = classifyCalls(calls, { cwd: sessionCwd(rows) });
  const counts = {}; for (const c of cls) counts[c] = (counts[c] || 0) + 1;
  let turns = 0, sumCtx = 0, start = '';
  for (const r of rows) {
    if (r.timestamp && !start) start = r.timestamp;
    if (r.type !== 'assistant') continue;
    const u = r.message?.usage || {}, ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (ctx) { turns++; sumCtx += ctx; }
  }
  return { file: path.basename(file), id: path.basename(file, '.jsonl').replace(/^agent-/, '').slice(0, 8), agent, kind: chatKind(agent, prompt, main), start, turns, avgCtx: turns ? Math.round(sumCtx / turns) : 0, reread: sumCtx, calls: calls.length, counts };
}

export function collect(dir, { since = '', agents = [] } = {}) {
  const chats = [];
  for (const t of listTranscripts(dir)) {
    const c = summarizeChat(t.file, t.main);
    if (since && (c.start || '') < since) continue;
    if (agents.length && !agents.some(a => c.agent.includes(a))) continue;
    chats.push(c);
  }
  return chats;
}

export function aggregate(chats) {
  const kinds = {};
  for (const c of chats) {
    const k = kinds[c.kind] ||= { chats: 0, turns: 0, ctxSum: 0, reread: 0, calls: 0, counts: {} };
    k.chats++; k.turns += c.turns; k.ctxSum += c.avgCtx; k.reread += c.reread; k.calls += c.calls;
    for (const [n, v] of Object.entries(c.counts)) k.counts[n] = (k.counts[n] || 0) + v;
  }
  return kinds;
}

function table(kinds) {
  const head = ['kind', 'chats', 'turns/chat', 'avgCtx k', 'reread M', ...CLASS_COLUMNS.map(c => c + '/chat')];
  const lines = [head.join(' | ')];
  for (const [kind, k] of Object.entries(kinds).sort()) {
    const per = n => (k.chats ? (n / k.chats).toFixed(1) : '0');
    lines.push([kind, k.chats, per(k.turns), Math.round(k.ctxSum / k.chats / 1000), (k.reread / 1e6).toFixed(1), ...CLASS_COLUMNS.map(c => per(k.counts[c] || 0))].join(' | '));
  }
  return lines.join('\n');
}

const HELP = `review-metrics: tool-call class counts per chat kind (shared classifier bin/callclass.mjs)
usage: node tools/review-metrics.mjs <transcript-folder> [--since YYYY-MM-DD] [--agents a,b] [--json]
  <transcript-folder>  Claude project folder (top-level *.jsonl and <session>/subagents/agent-*.jsonl)
  --since              only chats that started on/after this date
  --agents             only chats whose agent name contains one of these substrings
  --json               machine-readable output (per-chat rows + per-kind totals)
columns: turns, avg ctx, re-read tokens and lc-run per chat kind, plus read-project-source, read-tool-source,
poll (repeated status call with unchanged result), edit-via-shell, hand-edit-source, lc-run, lc-ask.`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const flag = (n, d = '') => { const i = argv.indexOf('--' + n); return i < 0 ? d : (argv[i + 1] ?? d); };
  const dir = argv.find(a => !a.startsWith('--') && a !== flag('since') && a !== flag('agents'));
  if (argv.includes('--help') || argv.includes('-h') || !dir) { process.stdout.write(HELP + '\n'); process.exit(dir || argv.includes('--help') ? 0 : 2); }
  if (!fs.existsSync(dir)) { process.stderr.write(`review-metrics: folder not found: ${dir} (pass the Claude project folder, e.g. ~/.claude/projects/<project>)\n`); process.exit(2); }
  const chats = collect(dir, { since: flag('since'), agents: flag('agents') ? flag('agents').split(',') : [] });
  const kinds = aggregate(chats);
  if (argv.includes('--json')) process.stdout.write(JSON.stringify({ since: flag('since'), chats, kinds }, null, 1) + '\n');
  else process.stdout.write(`${chats.length} chats since ${flag('since') || 'ever'}\n${table(kinds)}\n`);
}
