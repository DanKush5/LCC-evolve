// Context kit (loop tuner 2026-11-10): small pure helpers that keep the local worker's context short and its
// answers usable. Used by lc.mjs (explore budget finalization, truncated-answer salvage, compact retries).
//  - collectReads / readsDigest: what the worker read, merged per file (overlaps and repeats gone)
//  - finalMessages: a CLEAN conversation (system + brief + digest + instruction) for the closing call, so a model that
//    kept emitting tool-call markup in a 25-turn tool history writes edit blocks instead
//  - compactContinue: a retry conversation = brief + previous change (canonical blocks) + feedback + digest
//  - decodeJsonStringPrefix / salvageText: edit blocks inside a truncated {"edits":"..."} answer
//  - serializeBlocks / mergeBlocks / describeBlocks: continuation of a truncated answer
//  - Coverage: overlap-aware duplicate-read tracking for the explore tools

export const DIGEST_MARK = '## What you read while exploring';

// ---------- coverage (explore tools) ----------
export class Coverage {
  constructor() { this.map = new Map(); }
  _runs(rel) { return this.map.get(rel) || []; }
  add(rel, s, e) {
    const runs = [...this._runs(rel), [s, e]].sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const r of runs) { const l = out[out.length - 1]; if (l && r[0] <= l[1] + 1) l[1] = Math.max(l[1], r[1]); else out.push([r[0], r[1]]); }
    this.map.set(rel, out);
  }
  forget(rel) { this.map.delete(rel); }
  covered(rel, s, e) { return this._runs(rel).some(r => r[0] <= s && r[1] >= e); }
  // first sub-range of [s, e] not yet read: [s2, e2] or null when everything was read
  firstGap(rel, s, e) {
    let cur = s;
    for (const r of this._runs(rel)) {
      if (r[1] < cur) continue;
      if (r[0] > cur) return [cur, Math.min(e, r[0] - 1)];
      cur = r[1] + 1;
      if (cur > e) return null;
    }
    return cur <= e ? [cur, e] : null;
  }
}

// ---------- reads digest ----------
const READ_HEAD = /^(\S+) lines (\d+)-(\d+) of (\d+):\n/m;
const DIGEST_RUN = /^### (\S+) lines (\d+)-(\d+)\n/;
function parseReadResult(text) {
  const m = READ_HEAD.exec(text);
  if (!m) return null;
  const body = text.slice(m.index + m[0].length);
  return { rel: m[1], s: +m[2], e: +m[3], lines: body.split('\n').slice(0, +m[3] - +m[2] + 1) };
}
// files: Map<rel, Map<line, text>>, greps: [{pattern, text}] from tool results and from earlier digests
export function collectReads(messages) {
  const files = new Map(), greps = [];
  const put = (rel, s, lines) => { let f = files.get(rel); if (!f) files.set(rel, f = new Map()); lines.forEach((l, i) => f.set(s + i, l)); };
  const calls = new Map();
  for (const m of messages) {
    if (m.role === 'assistant') for (const tc of m.tool_calls || []) calls.set(tc.id, tc.function || {});
    if (m.role === 'user' && typeof m.content === 'string' && m.content.includes(DIGEST_MARK)) {
      const part = m.content.slice(m.content.indexOf(DIGEST_MARK));
      let cur = null;
      for (const chunk of part.split(/\n(?=### )/)) {
        const h = DIGEST_RUN.exec(chunk + (chunk.endsWith('\n') ? '' : '\n'));
        if (!h) { const g = /^### search (.*)\n([\s\S]*)$/.exec(chunk); if (g) greps.push({ pattern: g[1], text: g[2].trimEnd() }); continue; }
        const body = chunk.slice(h[0].length).replace(/\n$/, '');
        put(h[1], +h[2], body.split('\n').slice(0, +h[3] - +h[2] + 1)); cur = h[1];
      }
    }
    if (m.role !== 'tool' || typeof m.content !== 'string') continue;
    const fn = calls.get(m.tool_call_id) || {};
    if (fn.name === 'grep') {
      let a = {}; try { a = JSON.parse(fn.arguments || '{}'); } catch {}
      if (m.content && m.content !== 'no matches' && !/^(EXPLORE BUDGET|You already made)/.test(m.content)) greps.push({ pattern: String(a.pattern || '?'), text: m.content });
      continue;
    }
    if (fn.name && fn.name !== 'read_file' && fn.name !== 'read_symbol') continue;
    const rd = parseReadResult(m.content);
    if (rd) put(rd.rel, rd.s, rd.lines);
  }
  return { files, greps };
}
export function readsDigest(messages, { allow = [], maxChars = 40000, maxGrepChars = 1800, maxGreps = 5 } = {}) {
  const { files, greps } = collectReads(messages);
  const allowSet = new Set((allow || []).map(a => String(a).replace(/#[^/]*$/, '').replace(/\\/g, '/')));
  const runs = [];
  let order = 0;
  for (const [rel, f] of files) {
    const nums = [...f.keys()].sort((a, b) => a - b);
    let s = null, prev = null;
    const flush = () => { if (s !== null) runs.push({ rel, s, e: prev, text: Array.from({ length: prev - s + 1 }, (_, i) => f.get(s + i)).join('\n'), allowed: allowSet.has(rel), order: order++ }); };
    for (const n of nums) { if (s === null) s = n; else if (n !== prev + 1) { flush(); s = n; } prev = n; }
    flush();
  }
  // keep allow-listed files first, then most recently read (later order), until the cap
  const pick = [...runs].sort((a, b) => (b.allowed - a.allowed) || (b.order - a.order));
  let used = 0; const keep = new Set();
  for (const r of pick) { if (used + r.text.length > maxChars && keep.size) continue; keep.add(r); used += r.text.length; }
  const body = runs.filter(r => keep.has(r)).map(r => `### ${r.rel} lines ${r.s}-${r.e}\n${r.text}`).join('\n');
  const gs = greps.slice(-maxGreps).map(g => `### search ${g.pattern}\n${g.text.slice(0, maxGrepChars)}`).join('\n');
  const dropped = runs.length - keep.size;
  const text = [body, gs, dropped ? `(${dropped} older excerpt(s) left out to save space; re-read what you need)` : ''].filter(Boolean).join('\n');
  return { text, chars: text.length, files: files.size, runs: runs.length, dropped };
}

const SYSTEMY = /^(Stop exploring now|Tools are closed|Tool calls are not available|Your reply contained no edit blocks|These edit blocks could not be applied)/;
function lastFeedback(messages) {
  for (let i = messages.length - 1; i >= 2; i--) {
    const m = messages[i];
    if (m.role === 'user' && typeof m.content === 'string' && !SYSTEMY.test(m.content) && !m.content.includes(DIGEST_MARK)) return m.content;
    if (m.role === 'user' && typeof m.content === 'string' && m.content.includes(DIGEST_MARK)) return m.content.slice(0, m.content.indexOf(DIGEST_MARK)).trim();
  }
  return '';
}
export const FINAL_INSTRUCTION = 'Exploring is over; tools are closed. Using ONLY the code shown in the task and above, write the final answer now: plain-text edit blocks (FILE: / <<<<<<< SEARCH / ======= / >>>>>>> REPLACE), then NOTES. No tool calls, no JSON, no explanations. SEARCH text must be copied exactly from the code above. If the task cannot be done, reply with no blocks and `NOTES: BLOCKED: <why>`; if nothing needs changing, `NOTES: NOTHING TO CHANGE: <why>`.';
// Clean closing conversation: system + brief (+ latest feedback) + digest + instruction (no tool-call history).
export function finalMessages(messages, opts = {}) {
  const dg = readsDigest(messages, opts);
  const fb = lastFeedback(messages);
  const tail = `${fb ? fb + '\n\n' : ''}${DIGEST_MARK} (already in your context; copy SEARCH text exactly from here)\n${dg.text || '(nothing read; rely on the task context)'}\n\n${opts.extra ? opts.extra + '\n\n' : ''}${opts.instruction || FINAL_INSTRUCTION}`;
  return { messages: [messages[0], messages[1], { role: 'user', content: tail }], digest: dg };
}

// ---------- edit block text ----------
export function serializeBlocks(blocks, notes = '') {
  const out = [];
  let file = null;
  for (const b of blocks) {
    if (b.file !== file) { out.push(`FILE: ${b.file}`); file = b.file; }
    out.push(`<<<<<<< SEARCH\n${b.search}\n=======\n${b.replace}\n>>>>>>> REPLACE`);
  }
  if (notes) out.push(`NOTES: ${notes}`);
  return out.join('\n');
}
const blockKey = b => `${b.file}\u0000${b.search}`;
export function mergeBlocks(first, second) {
  const seen = new Set(), out = [];
  for (const b of [...first, ...second]) { const k = blockKey(b); if (!seen.has(k)) { seen.add(k); out.push(b); } }
  return out;
}
export function describeBlocks(blocks) {
  return blocks.map((b, i) => `- block ${i + 1}: ${b.file} ${b.search.trim() === '' ? '(new file, complete)' : `(edit near: ${b.search.split('\n').find(l => l.trim())?.trim().slice(0, 70) || '...'})`}`).join('\n');
}
// Decode the JSON string value that follows `"key":"` in a (possibly cut-off) answer.
export function decodeJsonStringPrefix(text, from = 0) {
  let out = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '"') return { value: out, closed: true, end: i + 1 };
    if (c !== '\\') { out += c; continue; }
    const n = text[++i];
    if (n === undefined) break;
    if (n === 'n') out += '\n'; else if (n === 't') out += '\t'; else if (n === 'r') out += '\r'; else if (n === 'b') out += '\b'; else if (n === 'f') out += '\f';
    else if (n === 'u') { const h = text.slice(i + 1, i + 5); if (/^[0-9a-fA-F]{4}$/.test(h)) { out += String.fromCharCode(parseInt(h, 16)); i += 4; } else break; }
    else out += n;
  }
  return { value: out, closed: false, end: text.length };
}
// Text a parser can use from a cut-off answer: plain blocks as they are; a cut-off JSON wrapper ({"edits":"...) decoded.
export function salvageText(content) {
  const s = String(content ?? '');
  const m = /^\s*(?:\[\s*)?\{\s*"(?:edits|answer|review)"\s*:\s*"/.exec(s);
  if (m) return decodeJsonStringPrefix(s, m[0].length).value;
  const q = /^\s*"/.exec(s);
  if (q) return decodeJsonStringPrefix(s, q[0].length).value;
  return s;
}
export function continuationRequest(done, extra = '') {
  return `Your previous answer hit the output length limit and was cut off. These edit blocks were COMPLETE and are saved (do NOT repeat them):\n${describeBlocks(done)}\n\nReply with ONLY the remaining edit blocks (everything the task still needs, including the block that was cut off, written in full but compactly), then NOTES. Do not rewrite whole files: use small SEARCH hunks; keep each block short. ${extra}Plain text blocks, no JSON.`;
}

// ---------- compact retry ----------
// A retry conversation instead of the previous one with all its tool turns, reasoning and the (often 70-90 KB)
// previous answer text: [system, brief, previous change as canonical blocks, feedback + reads digest].
export function compactContinue(prev, prevEdits, prevNotes, feedback, opts = {}) {
  if (!Array.isArray(prev) || prev.length < 2 || !Array.isArray(prevEdits)) return null;
  const dg = readsDigest(prev, { maxChars: 24000, ...opts });
  const ans = serializeBlocks(prevEdits, prevNotes || '');
  const fb = `${feedback}${dg.text ? `\n\n${DIGEST_MARK} earlier (the code you read before; copy SEARCH text exactly from here or re-read with your tools)\n${dg.text}` : ''}`;
  return { messages: [prev[0], prev[1], ...(prevEdits.length ? [{ role: 'assistant', content: ans }] : []), { role: 'user', content: fb }], digest: dg, prevChars: JSON.stringify(prev).length };
}

// ---------- NO_EDITS reason ----------
export function noEditsReason(content, finish) {
  const c = String(content || '');
  if (finish === 'length') return 'answer hit the output limit before any edit block was complete';
  if (!c.trim()) return 'empty answer';
  if (/<tool_call>|<function=/.test(c)) return 'answer was tool-call markup (the worker kept exploring after its read budget)';
  if (/^\s*[\[{]/.test(c)) return 'answer was JSON without usable edit blocks';
  if (/<{5,9}\s*SEARCH/.test(c)) return 'edit blocks were present but malformed (missing FILE line or REPLACE marker)';
  return 'answer was prose without edit blocks';
}
