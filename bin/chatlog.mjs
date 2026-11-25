// Condense a Claude Code agent transcript (.jsonl) into a compact, reviewable digest: stats + a timeline of the
// agent's own words and tool calls with short results. Used by the post-lead chat review (skill CHAT-REVIEW.md):
// a cheap reviewer (checker) reads the digest instead of the 1-2 MB raw transcript.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + ` …[+${s.length - n}]` : s; };
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p.text ?? (typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? textOf(p.content) : '')).join(' ') : '';

// Classify a tool call into the categories the skill rules care about.
export function classify(name, input = {}) {
  const cmd = String(input.command || '');
  if (name === 'Read') return /\.(ts|tsx|js|mjs|cjs|py|css)$/i.test(input.file_path || '') ? 'read-source' : 'read-doc';
  if (name === 'Grep' || name === 'Glob') return 'search';
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') return /\.(ts|tsx|js|mjs|cjs|py|css)$/i.test(input.file_path || '') ? 'hand-edit-source' : 'hand-edit-doc';
  if (name === 'Bash' || name === 'PowerShell') {
    if (/\blc (wait|status|load|board)\b/.test(cmd) || /\bsleep\b|Start-Sleep/.test(cmd)) return 'poll';
    if (/\blc (run|reply|fix)\b/.test(cmd)) return 'lc-run';
    if (/\blc (ask|outline|plan|sections show)\b/.test(cmd)) return 'lc-ask';
    if (/\blc (digest|show|changes)\b/.test(cmd)) return 'lc-review';
    if (/\blc apply\b/.test(cmd)) return 'lc-apply';
    if (/\blc (claim|release|audit)\b/.test(cmd)) return 'lc-coord';
    if (/\blc sh\b/.test(cmd)) return 'lc-sh';
    if (/\b(cat|sed -n|head|tail|grep|rg|awk)\b/.test(cmd) && /\.(ts|tsx|js|mjs|cjs)\b/.test(cmd)) return 'read-source';
    if (/npm (run|test)|node tools|tsc/.test(cmd)) return 'direct-test';
    return 'shell';
  }
  if (name === 'Monitor' || name === 'ScheduleWakeup') return 'poll';
  return 'other:' + name;
}

export function digest(file, o = {}) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const rows = []; for (const l of lines) { try { rows.push(JSON.parse(l)); } catch {} }
  const results = new Map();
  for (const r of rows) if (r.type === 'user' && Array.isArray(r.message?.content))
    for (const p of r.message.content) if (p.type === 'tool_result') results.set(p.tool_use_id, { text: textOf(p.content), err: !!p.is_error });
  const st = { turns: 0, toolCalls: 0, cats: {}, outTokens: 0, maxContext: 0, sumContext: 0, errors: 0, start: '', end: '', textOnly: 0, waitingOnly: 0, handBacks: 0 };
  const tl = [], byMsg = new Map();
  let first = '';
  for (const r of rows) {
    if (r.timestamp) { st.start ||= r.timestamp; st.end = r.timestamp; }
    if (r.type === 'user' && !first) first = textOf(r.message?.content);
    if (r.type !== 'assistant') continue;
    const m = r.message || {}, u = m.usage || {};
    const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (ctx) { st.turns++; st.sumContext += ctx; st.maxContext = Math.max(st.maxContext, ctx); }
    st.outTokens += u.output_tokens || 0;
    if (m.id) { const g = (byMsg.get(m.id) || byMsg.set(m.id, { tool: false, txt: '' }).get(m.id)); for (const p of m.content || []) { if (p.type === 'tool_use') g.tool = true; if (p.type === 'text') g.txt += ' ' + p.text; } }
    for (const p of m.content || []) {
      if (p.type === 'text' && p.text.trim()) tl.push(`[${(r.timestamp || '').slice(11, 16)}] SAY ${clip(p.text, o.say || 400)}`);
      if (p.type === 'tool_use') {
        st.toolCalls++;
        const cat = classify(p.name, p.input); st.cats[cat] = (st.cats[cat] || 0) + 1;
        const res = results.get(p.id) || { text: '', err: false }; if (res.err) st.errors++;
        const arg = p.input?.command || p.input?.file_path || p.input?.pattern || p.input?.prompt || JSON.stringify(p.input || {});
        tl.push(`[${(r.timestamp || '').slice(11, 16)}] ${p.name}(${cat}) ${clip(arg, o.arg || 220)}${res.err ? ' !ERR' : ''}\n      -> ${clip(res.text, o.res || 240)}`);
      }
    }
  }
  const WAITRE = /waiting|standing by|stand by|will (resume|continue|wait)|pending|notification|nothing to do|idle|still running/i;
  for (const g of byMsg.values()) {
    const txt = g.txt.trim();
    if (g.tool || !txt) continue;
    st.textOnly++; st.handBacks++;
    if (txt.length < 400 && WAITRE.test(txt)) st.waitingOnly++;
  }
  const mins = st.start && st.end ? Math.round((Date.parse(st.end) - Date.parse(st.start)) / 60000) : 0;
  const head = [
    `# Chat digest: ${path.basename(file)}`,
    `brief/prompt: ${clip(first, 300)}`,
    `duration ${mins} min | assistant turns ${st.turns} | tool calls ${st.toolCalls} (errors ${st.errors}) | output tokens ${st.outTokens}`,
    `context per turn: avg ${st.turns ? Math.round(st.sumContext / st.turns / 1000) : 0}k, max ${Math.round(st.maxContext / 1000)}k | total context re-read ~${Math.round(st.sumContext / 1e6 * 10) / 10}M tokens`,
    `text-only turns (turn ends / hand-backs) ${st.textOnly}, of which waiting-only (no work, <400 chars) ${st.waitingOnly}`,
    `tool categories: ${Object.entries(st.cats).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`,
    '', '## Timeline',
  ];
  return { stats: { ...st, minutes: mins }, text: head.concat(tl).join('\n') };
}

// Find the transcript of a subagent by id (searches ~/.claude/projects/*/*/subagents/).
export function findTranscript(id) {
  if (fs.existsSync(id)) return id;
  const base = path.join(os.homedir(), '.claude', 'projects');
  for (const p of fs.readdirSync(base)) {
    const pd = path.join(base, p); let ss = []; try { ss = fs.readdirSync(pd); } catch { continue; }
    for (const s of ss) { const f = path.join(pd, s, 'subagents', `agent-${id.replace(/^agent-/, '')}.jsonl`); if (fs.existsSync(f)) return f; }
  }
  return null;
}
