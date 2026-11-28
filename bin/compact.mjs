// Section-wise context compaction (brief 171, owner idea 2026-11-10): a worker's history is split into sections that
// are NEVER touched (system, brief, every user message, tool calls, the regions of the files it may edit, the last
// few turns, short results) and sections that may be summarized (old read/grep results of files it may NOT edit, old
// reasoning blocks). A separate small local call summarizes each such section on its own and nothing else is
// rewritten, so edits never depend on the model's summary: SEARCH text always comes from untouched sections (or
// from the exact reads digest of the ORIGINAL history, see lc.mjs closing call).
//
//   planCompaction(messages, opts) -> { tokens, needed, sections: [{ idx, kind, chars, title, text, rel }], keptChars }
//   applyCompaction(messages, summaries) -> new messages array; summaries: Map<idx, string>
//   sectionPrompt(section, brief) -> [{role,content}] for the summarizing call
export const CHARS_PER_TOKEN = 3.2;
export const COMPACT_MARK = '[compacted]';

export const estimateTokens = messages => Math.round(messages.reduce((a, m) =>
  a + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length) + (m.reasoning_content || '').length + JSON.stringify(m.tool_calls || '').length, 0) / CHARS_PER_TOKEN);

const READ_HEAD = /^(\S+) lines (\d+)-(\d+) of (\d+):/;
const normRel = p => String(p || '').replace(/\\/g, '/').replace(/#.*$/, '').toLowerCase();

// opts: allow (task allow list), keepTurns (assistant turns kept whole at the end), minToolChars, minReasoningChars,
// editableAfterTokens / editableIdleTurns (owner 2026-11-27): once the history passes editableAfterTokens, old reads of
// files the task MAY edit that no tool call touched in the last editableIdleTurns turns become a stub (kind 'editable',
// no model call): the model re-reads before editing, so its SEARCH text comes from a fresh read. force: stub every old
// editable read regardless of idleness (hard per-task cap).
export function planCompaction(messages, opts = {}) {
  const { allow = [], keepTurns = 4, minToolChars = 1500, minReasoningChars = 700, thresholdTokens = 36000, editableAfterTokens = 30000, editableIdleTurns = 3, force = false } = opts;
  const allowSet = new Set(allow.map(normRel));
  const tokens = estimateTokens(messages);
  const asst = messages.map((m, i) => (m.role === 'assistant' ? i : -1)).filter(i => i >= 0);
  const cutAt = asst.length > keepTurns ? asst[asst.length - keepTurns] : messages.length; // everything from here on stays whole
  const idleFrom = asst.length > editableIdleTurns ? asst[asst.length - editableIdleTurns] : 0; // a file used at/after this index is "in use"
  const lastUse = new Map(); // normRel(file) -> latest assistant index whose tool call names it
  for (const i of asst) for (const tc of messages[i].tool_calls || []) {
    const args = String(tc.function?.arguments || '').replace(/\\\\/g, '/').toLowerCase();
    for (const rel of allowSet) if (args.includes(rel)) lastUse.set(rel, i);
  }
  const editableOn = force || tokens > editableAfterTokens;
  const calls = new Map();
  const sections = [];
  messages.forEach((m, i) => {
    if (m.role === 'assistant') for (const tc of m.tool_calls || []) calls.set(tc.id, tc.function || {});
    if (i < 2 || i >= cutAt) return;
    if (m.role === 'assistant' && typeof m.reasoning_content === 'string' && m.reasoning_content.length >= minReasoningChars && !m.reasoning_content.startsWith(COMPACT_MARK))
      sections.push({ idx: i, kind: 'reasoning', chars: m.reasoning_content.length, title: 'reasoning', text: m.reasoning_content });
    if (m.role !== 'tool' || typeof m.content !== 'string' || m.content.length < minToolChars || m.content.startsWith(COMPACT_MARK)) return;
    const fn = calls.get(m.tool_call_id) || {};
    if (fn.name === 'read_file' || fn.name === 'read_symbol') {
      const h = READ_HEAD.exec(m.content);
      const rel = h ? normRel(h[1]) : '';
      if (!h) return;
      if (allowSet.has(rel)) { // files the task may edit: verbatim until the history is long AND the file is idle
        if (editableOn && (force || (lastUse.get(rel) ?? -1) < idleFrom))
          sections.push({ idx: i, kind: 'editable', chars: m.content.length, title: `${h[1]} lines ${h[2]}-${h[3]}`, rel: h[1], text: '' });
        return;
      }
      sections.push({ idx: i, kind: 'read', chars: m.content.length, title: `${h[1]} lines ${h[2]}-${h[3]}`, rel: h[1], text: m.content });
    } else if (fn.name === 'grep') {
      let a = {}; try { a = JSON.parse(fn.arguments || '{}'); } catch {}
      sections.push({ idx: i, kind: 'grep', chars: m.content.length, title: `search ${a.pattern || '?'}`, text: m.content });
    }
  });
  const sumChars = sections.reduce((a, s) => a + s.chars, 0);
  return { tokens, needed: (force || tokens > thresholdTokens || sections.some(s => s.kind === 'editable')) && sections.length > 0, sections, keptChars: Math.round(tokens * CHARS_PER_TOKEN) - sumChars };
}
// Stubs that need no model call: idle editable reads (re-read before editing) and, under pressure/cap, old reasoning.
export const editableStub = sec => `${COMPACT_MARK} ${sec.title}: removed to save context (not used for a while). This file is one you may edit: read_file it again before editing so your SEARCH text is exact and current.`;
export const reasoningStub = () => `${COMPACT_MARK} (old reasoning dropped to free context)`;

// A summary replaces exactly its section: a tool result's content, or an assistant message's reasoning_content.
export function applyCompaction(messages, summaries) {
  return messages.map((m, i) => {
    const s = summaries.get(i);
    if (s === undefined || s === null) return m;
    if (m.role === 'tool') return { ...m, content: s };
    if (m.role === 'assistant') return { ...m, reasoning_content: s };
    return m;
  });
}
export const sectionReplacement = (sec, summary) => sec.kind === 'reasoning'
  ? `${COMPACT_MARK} ${summary}`
  : `${COMPACT_MARK} ${sec.title} (${sec.chars} chars removed to save context; call the tool again if you need the exact text)\n${summary}`;

export function sectionPrompt(sec, brief) {
  const task = String(brief || '').replace(/\s+/g, ' ').slice(0, 900);
  if (sec.kind === 'reasoning') return [
    { role: 'system', content: 'You condense a coding agent\'s earlier private reasoning. Output at most 3 short sentences: what it had learned or decided, and what it planned next. Keep concrete names, file paths and line numbers. No preamble.' },
    { role: 'user', content: sec.text.slice(0, 12000) }];
  return [
    { role: 'system', content: 'You condense ONE tool result for a coding agent that must remember it later. Output at most 10 short lines of plain text: the relevant exports/signatures/types/constants with their names and line numbers, and the behaviour that matters for the task. Copy identifiers exactly. Never invent anything that is not in the text. No code blocks longer than one line, no preamble.' },
    { role: 'user', content: `Task the agent is working on:\n${task}\n\nTool result (${sec.title}):\n${sec.text.slice(0, 24000)}` }];
}
