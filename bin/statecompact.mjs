// State-file compaction (brief 305): `lc state check|archive|shrink|apply <file>`.
//   check   cap lint + list of sections; --candidates lists digest-rule lines per archivable section (no model)
// Protected markers (308): `<!-- keep -->` line suffix / `[keep]` prefix, `<!-- keep -->`..`<!-- /keep -->` block, `{keep}` heading.
//   archive move non-schema dated sections VERBATIM to a log file, leave one pointer line each (deterministic, no model)
//   shrink  optional local rewrite of prose; every load-bearing token must survive (repair once, then re-append the
//           original lines); writes <file>.shrunk + <file>.DROPPED.md, never the live file
//   apply   copy <file>.shrunk over <file> (after Claude reviewed DROPPED.md)
// Never for DECISIONS.md, BATCH-*, FINAL-REVIEW.md, dev-notes/HANDOFF.md (refused). Nothing runs unless called.
import fs from 'node:fs';
import path from 'node:path';

export const CAPS = { 'MANAGER-STATE.md': 6144, 'ARCHITECT-STATE.md': 6144, 'STEERING.md': 2048 };
export const DEFAULT_LOG = { 'MANAGER-STATE.md': 'MANAGER.md' };
const REFUSE = /(^|[\\/])(DECISIONS\.md|FINAL-REVIEW\.md|HANDOFF\.md|BATCH-[^\\/]*\.md)$/i;
// Schema sections (ref/STATE-FILES.md) stay in the file; anything else is archivable.
const SCHEMA = /^(situation|gate\b|claims|batch status|wake|next actions|parked|restart recipe|cold-start|quirks|goal|current design|decision index|wave queue|open questions|successor|where things|tool quirks)/i;
const WARN_UNPROTECTED = /owner decisions|owner-only|handover/i; // 305 auto-keep headings: protection is explicit now (308); check warnsconst DATED =/\b20\d\d-\d\d-\d\d\b/;

export const capOf = f => CAPS[path.basename(f)] ?? null;

// [{ title, start, end, text, lines }]; section 0 (title '') is the preamble before the first "## " heading.
export function sections(text) {
  const L = text.split('\n'), out = [];
  let cur = { title: '', start: 0, lines: [] };
  const flush = i => { cur.end = i; cur.text = cur.lines.join('\n'); out.push(cur); };
  L.forEach((l, i) => { if (/^## /.test(l)) { flush(i); cur = { title: l.slice(3).trim(), start: i, lines: [l] }; } else cur.lines.push(l); });
  flush(L.length);
  return out;
}
export const isSchema = title => SCHEMA.test(title);

// ---- PROTECTED markers (308): line `... <!-- keep -->` or `[keep] ...`; block `<!-- keep -->` .. `<!-- /keep -->`;
// section heading ending `{keep}`. The tool never adds or removes them; protected text stays byte-identical in place.
const KEEP_HEAD = /\{keep\}\s*$/i, KEEP_LINE = /<!--\s*keep\s*-->\s*$|^\s*\[keep\]/i, BLOCK_OPEN = /^\s*<!--\s*keep\s*-->\s*$/i, BLOCK_CLOSE = /^\s*<!--\s*\/keep\s*-->\s*$/i;
export function protectedFlags(lines) {
  let inBlock = false;
  return lines.map(l => {
    if (inBlock) { if (BLOCK_CLOSE.test(l)) inBlock = false; return true; }
    if (BLOCK_OPEN.test(l)) { inBlock = true; return true; }
    return KEEP_LINE.test(l);
  });
}
// verbatim units to verify: whole {keep} sections, protected lines, whole blocks
export function protectedUnits(text) {
  const units = [];
  for (const s of sections(text)) {
    if (s.title && KEEP_HEAD.test(s.title)) { units.push(s.text); continue; }
    const f = protectedFlags(s.lines); let blk = [];
    s.lines.forEach((l, i) => { if (f[i]) blk.push(l); if ((!f[i] || i === s.lines.length - 1) && blk.length) { units.push(blk.join('\n')); blk = []; } });
  }
  return units;
}
const isKeptHead = t => KEEP_HEAD.test(t);

// Which sections archive moves: non-schema, non-{keep} ones (minus opts.keep RegExp matches). Protected lines inside a
// moved section stay in the file (see archive).
export function plan(text, opts = {}) {
  const secs = sections(text);
  const move = secs.filter(s => s.title && !isSchema(s.title) && !isKeptHead(s.title) && !(opts.keep && opts.keep.test(s.title)));
  return { secs, move };
}

// Lines the digest rule keeps, tiered (lower = more important): commands, commit shas, hard rules, D-ids, paths, numbers+units.
const TIERS = [
  /\blc [a-z][\w-]*|`(?:lc|npm|node|git) [^`\n]+`/,
  /\bcommit\s+[0-9a-f]{7,40}\b/i,
  /\b(?:NEVER|must|only|pool|reviewer|owner-only)\b/i,
  /\bD\d{1,4}\b/,
  /[\w.-]+(?:[\\/][\w.#-]+)+|\b[\w-]+\.(?:md|ts|tsx|mjs|json|jsonl|sh|py|txt)\b/,
  /\b\d+(?:\.\d+)?\s?(?:%|KB|MB|GB|k|ms|min|s)\b/,
];
export function candidates(text, clip = 240) {
  const lines = text.split('\n'), f = protectedFlags(lines), out = [];
  lines.forEach((l, i) => {
    if (f[i] || !l.trim() || /^#{1,6} /.test(l) || /^\s*\|?[-:| ]+\|?\s*$/.test(l)) return;
    const t = TIERS.findIndex(re => re.test(l));
    if (t >= 0) out.push({ i, tier: t, line: l.trim().replace(/^[-*]\s+/, '').slice(0, clip) });
  });
  return out;
}
export function check(file, { candidates: wantCand = false } = {}) {
  const text = fs.readFileSync(file, 'utf8'), bytes = Buffer.byteLength(text), cap = capOf(file);
  const { secs, move } = plan(text);
  const lines = [`${path.basename(file)}: ${bytes} B${cap ? `, cap ${cap} B (${bytes > cap ? 'OVER by ' + (bytes - cap) + ' B' : 'ok'})` : ', no cap rule'}`];
  const sectionProt = s => { if (isKeptHead(s.title)) return Buffer.byteLength(s.text); const f = protectedFlags(s.lines); return s.lines.filter((_, i) => f[i]).reduce((a, l) => a + Buffer.byteLength(l) + 1, 0); };
  let prot = 0;
  for (const s of secs.filter(x => x.title)) {
    const pb = sectionProt(s); prot += pb;
    lines.push(`  ${isKeptHead(s.title) ? 'protect' : isSchema(s.title) ? 'schema ' : move.includes(s) ? 'archive' : 'keep   '} ${String(Buffer.byteLength(s.text)).padStart(6)} B  ${s.title.slice(0, 80)}${pb && !isKeptHead(s.title) ? `  [${pb} B protected]` : ''}`);
    if (!isKeptHead(s.title) && !isSchema(s.title) && WARN_UNPROTECTED.test(s.title) && !pb) lines.push(`    WARN: "${s.title.slice(0, 50)}" looks like standing policy but is unprotected: it will be archived. Mark the heading {keep} or the lines [keep] (308).`);
    if (wantCand && move.includes(s)) for (const c of candidates(s.text)) lines.push(`    cand t${c.tier}: ${c.line}`);
  }
  const after = bytes - move.reduce((a, s) => a + Buffer.byteLength(s.text) - sectionProt(s), 0);
  const protOver = !!cap && prot > cap;
  if (protOver) lines.push(`WARN: protected text alone is ${prot} B > cap ${cap} B: trim protection (archive still runs on the rest).`);
  lines.push(`archive would move ${move.length} section(s), leaving about ${after} B${cap && after > cap ? ' (still over cap: trim [keep] marks or fold text into schema sections)' : ''}`);
  return { lines, bytes, cap, over: !!cap && bytes > cap, move: move.length, after, protectedBytes: prot, protectedOverCap: protOver };
}
const anchorOf = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Moves sections verbatim: appended to `log` under "## Archived from <file> <stamp>: <title>" (text byte-identical
// below the heading line); the file gets '-> archived "<title>" to <log>#<anchor>'. dryRun writes nothing.
export function archive(file, logFile, opts = {}) {
  if (REFUSE.test(file)) throw new Error(`refusing ${path.basename(file)}: append-only/owner file, never compacted. Use \`lc state\` only on MANAGER-STATE.md, ARCHITECT-STATE.md, STEERING.md.`);
  const text = fs.readFileSync(file, 'utf8'), { secs, move } = plan(text, opts);
  const before = Buffer.byteLength(text), cap = capOf(file);
  if (cap && before <= cap && !opts.force) return { moved: 0, bytesBefore: before, bytesAfter: before, pointers: [], note: `already under the ${cap} B cap; nothing archived (--force to archive anyway)` };
  if (!move.length) return { moved: 0, bytesBefore: before, bytesAfter: before, pointers: [] };
  const base = path.basename(file), stamp = opts.stamp || new Date().toISOString().slice(0, 10), set = new Set(move);
  const ptrs = [];
  let blocks = '';
  const build = dm => { // digest cap dm chars per section; 0 = pointers only
  ptrs.length = 0; blocks = ''; const kept = [];
  for (const s of secs) {
    if (!set.has(s)) { kept.push(s.text); continue; }
    const head = `Archived from ${base} ${stamp}: ${s.title}`, anchor = `${path.basename(logFile)}#${anchorOf(head)}`;
    const ptr = `-> archived "${s.title}" to ${anchor}`;
    ptrs.push(ptr);
    const f = protectedFlags(s.lines), prot = s.lines.filter((_, i) => f[i]);
    kept.push((prot.length ? [s.lines[0], ...prot].join('\n') + '\n' : '') + ptr + (dm ? digestBlock(s.text, anchor, dm) : ''));
    blocks += `\n## ${head}\n${s.lines.slice(1).join('\n').replace(/\s+$/, '')}\n`;
  }
  return kept.join('\n').replace(/\s*$/, '\n'); };
  // default digest cap 600 chars/section; when the result is still over the file cap, halve it (300, 150, then pointers only)
  let dmUsed = opts.digestMax ?? 600, out = build(dmUsed);
  if (opts.digestMax == null && cap) for (const dm of [300, 150, 0]) { if (Buffer.byteLength(out) <= cap) break; dmUsed = dm; out = build(dm); }
  if (opts._mutate) out = opts._mutate(out); // _mutate: test hook for the verbatim check
  const lostUnits = protectedUnits(text).filter(u => !out.includes(u));
  if (lostUnits.length) throw new Error(`aborted, nothing written: ${lostUnits.length} protected unit(s) would not stay verbatim (first: "${lostUnits[0].slice(0, 80)}"). Fix the markers or report a tool bug.`);
  if (!opts.dryRun) {
    const prev = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    fs.appendFileSync(logFile, (prev && !prev.endsWith('\n') ? '\n' : '') + blocks);
    fs.writeFileSync(file, out);
  }
  return { moved: move.length, bytesBefore: before, bytesAfter: Buffer.byteLength(out), pointers: ptrs, digestMax: dmUsed };
}

// ---- load-bearing tokens (DRAFT-AND-COMPACTION 3.2) ----
const PATTERNS = [
  /\bD\d{1,4}\b/g, /\b(?:brief|row|rows|wave|waves|batch|BATCH-)\s?-?\d{1,4}\b/gi, /\blead-[\w-]+|\btooling-[\w-]+/g,
  /\b[0-9a-f]{7,40}\b/g, /`[^`\n]+`/g, /"[^"\n]{3,}"/g,
  /\b20\d\d-\d\d-\d\d(?: \d\d:\d\d)?\b/g, /\$\d[\d.,]*|\b\d+(?:\.\d+)?\s?(?:%|KB|MB|GB|k|ms|min)(?![A-Za-z])/g,
  /[\w.\-]+(?:[\\/][\w.\-#]+)+/g, /\b[\w-]+\.(?:md|ts|tsx|mjs|json|jsonl|sh|py|txt)\b/g,
];
const HARD = /owner-only|\bSTOP\b|DO NOT|\bmust\b|\bnever\b/i;
const HEX_NOISE = /^(?:[a-f]+|\d+)$/; // all letters or all digits are not shas
export function mustKeep(text) {
  const set = new Set(), hardLines = [];
  for (const l of text.split('\n')) {
    if (/^#{1,6} /.test(l) || HARD.test(l) || /^\s*\|/.test(l)) { hardLines.push(l); continue; }
    for (const re of PATTERNS) for (const m of l.matchAll(re)) {
      const t = m[0].replace(/[.,;:)]+$/, '');
      if (t.length < 2 || /^\d{1,2}$/.test(t) || (re.source.startsWith('\\b[0-9a-f]{7,40}') && HEX_NOISE.test(t))) continue;
      set.add(t);
    }
  }
  return { tokens: [...set], hardLines };
}
export const missing = (tokens, text, extra = '') => tokens.filter(t => !text.includes(t) && !extra.includes(t));

const PROMPT = 'Rewrite the notes below shorter. Keep EVERY id (D12, brief 301), agent name, file path, command, sha, number, date and quoted phrase exactly as written. Drop only narration, repetition and rationale that is recorded elsewhere. Keep bullets as bullets, one fact per line. Output only the rewritten notes, no preface.';

// call(messages) -> text (injectable). Per section; headings, tables, owner-only/STOP lines are never sent.
// Writes <file>.shrunk and <file>.DROPPED.md; the live file is untouched.
export async function shrink(file, { call, minChars = 600 } = {}) {
  if (REFUSE.test(file)) throw new Error(`refusing ${path.basename(file)}: never compacted.`);
  const text = fs.readFileSync(file, 'utf8'), secs = sections(text), report = [], dropped = [], outParts = [];
  for (const s of secs) {
    if (!s.title || Buffer.byteLength(s.text) < minChars) { outParts.push(s.text); continue; }
    const pf = protectedFlags(s.lines).slice(1), body = s.lines.slice(1), fixed = body.map((l, i) => pf[i] || /^\s*\|/.test(l) || HARD.test(l) || /^#{1,6} /.test(l) || /^```/.test(l) || /^-> archived/.test(l));
    const prose = body.filter((_, i) => !fixed[i]).join('\n');
    if (prose.length < minChars / 2) { outParts.push(s.text); continue; }
    const { tokens } = mustKeep(prose);
    let out = '';
    try { out = String(await call([{ role: 'system', content: PROMPT }, { role: 'user', content: prose }])).trim(); } catch (e) { report.push(`${s.title}: model call failed (${e.message}); kept verbatim`); outParts.push(s.text); continue; }
    let miss = missing(tokens, out);
    if (miss.length) { // repair, not reject: one call with the list
      try { out = String(await call([{ role: 'system', content: PROMPT }, { role: 'user', content: prose }, { role: 'assistant', content: out }, { role: 'user', content: 'Your rewrite lost these exact items: ' + miss.join(' | ') + '\nOutput the rewrite again with each of them present exactly as written.' }])).trim(); } catch { /* keep first */ }
      miss = missing(tokens, out);
    }
    if (miss.length) { // last resort: re-append the original lines that contain a missing token
      out += '\nKept verbatim:\n' + prose.split('\n').filter(l => miss.some(t => l.includes(t))).join('\n');
      report.push(`${s.title}: ${miss.length} token(s) re-appended verbatim`);
    }
    const kept = new Set(out.split('\n').map(l => l.trim()));
    for (const l of prose.split('\n')) if (l.trim() && !kept.has(l.trim())) dropped.push(`[${s.title}] ${l}`);
    outParts.push([s.lines[0], out, ...body.filter((_, i) => fixed[i])].join('\n'));
    report.push(`${s.title}: ${Buffer.byteLength(prose)} -> ${Buffer.byteLength(out)} B prose`);
  }
  const outText = outParts.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n');
  const lost = missing(mustKeep(text).tokens, outText);
  fs.writeFileSync(file + '.shrunk', outText);
  fs.writeFileSync(file + '.DROPPED.md', `# Dropped by lc state shrink (${path.basename(file)}); review, then \`lc state apply ${file}\`\n\n` + (lost.length ? `## Load-bearing tokens now absent (${lost.length})\n${lost.map(t => '- ' + t).join('\n')}\n\n` : '## No load-bearing token lost\n\n') + '## Removed prose lines\n' + (dropped.join('\n') || '(none)') + '\n');
  return { bytesBefore: Buffer.byteLength(text), bytesAfter: Buffer.byteLength(outText), lost, report };
}

export function apply(file) {
  if (REFUSE.test(file)) throw new Error(`refusing ${path.basename(file)}.`);
  const s = file + '.shrunk';
  if (!fs.existsSync(s)) throw new Error(`no ${path.basename(s)}: run \`lc state shrink ${file}\` first.`);
  fs.copyFileSync(s, file); fs.unlinkSync(s); try { fs.unlinkSync(file + '.DROPPED.md'); } catch { /* none */ }
  return { bytes: fs.statSync(file).size };
}

async function localCall(cfg, messages) {
  const r = await fetch(cfg.baseUrl + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: 'Bearer ' + (cfg.apiKey.token ?? cfg.apiKey) } : {}) },
    body: JSON.stringify({ model: 'local', messages, temperature: 0.2, max_tokens: 3000, chat_template_kwargs: { enable_thinking: false } }) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return (await r.json()).choices?.[0]?.message?.content || '';
}

export async function main({ cfg, flag, args }) {
  const [sub, fileArg] = args;
  const usage = 'usage: lc state check <file> [--candidates] | archive <file> [--to <log>] [--dry-run] [--keep <regex>] | shrink <file> (opt-in, saves ~1%) | apply <file>';
  if (!sub || !fileArg) { console.log(usage); return 2; }
  const file = path.resolve(fileArg);
  // lc.mjs does not list `to`/`keep` as value flags, so `--to <x>` arrives as boolean true plus a positional: take that positional.
  const val = n => (typeof flag(n) === 'string' ? flag(n) : flag(n) === true ? args[2] : undefined);
  if (!fs.existsSync(file)) { console.log(`no such file: ${file}. ${usage}`); return 2; }
  try {
    if (sub === 'check') { const r = check(file, { candidates: !!flag('candidates') }); console.log(r.lines.join('\n')); return r.over ? 1 : 0; }
    if (sub === 'archive') {
      if (!val('to') && !DEFAULT_LOG[path.basename(file)]) { console.log('give --to <log file> (no default log for this state file)'); return 2; }
      const log = path.resolve(val('to') || path.join(path.dirname(file), DEFAULT_LOG[path.basename(file)]));
      const r = archive(file, log, { dryRun: !!flag('dry-run'), force: !!flag('force'), digestMax: val('digest-max') ? +val('digest-max') : undefined, keep: val('keep') ? new RegExp(val('keep'), 'i') : undefined });
      console.log(`${flag('dry-run') ? 'would move' : 'moved'} ${r.moved} section(s) to ${path.basename(log)}: ${r.bytesBefore} -> ${r.bytesAfter} B${r.digestMax != null ? ` (digest cap ${r.digestMax} chars/section)` : ''}\n${r.note || r.pointers.join('\n')}`); return 0;
    }
    if (sub === 'shrink') { const r = await shrink(file, { call: m => localCall(cfg, m) }); console.log(`${r.bytesBefore} -> ${r.bytesAfter} B; lost tokens ${r.lost.length}; candidate ${file}.shrunk, review ${file}.DROPPED.md\n${r.report.join('\n')}`); return r.lost.length ? 1 : 0; }
    if (sub === 'apply') { const r = apply(file); console.log(`applied; ${r.bytes} B`); return 0; }
  } catch (e) { console.log(e.message); return 2; }
  console.log(usage); return 2;
}

// Digest of an archived section (308): the whole lines candidates() keeps (clip 240), best tiers first, capped at `max`
// chars; overflow -> "+n more lines in <anchor>". '' when nothing qualifies.
export function digestBlock(text, anchor = 'the log', max = 600) {
  const c = candidates(text), pick = new Set(); let used = 0;
  for (const x of [...c].sort((a, b) => a.tier - b.tier || a.i - b.i)) { if (used + x.line.length + 6 > max) continue; pick.add(x); used += x.line.length + 6; }
  const rest = c.length - pick.size, lines = c.filter(x => pick.has(x)).map(x => '   - ' + x.line);
  if (rest) lines.push(`   +${rest} more lines in ${anchor}`);
  return lines.length ? '\n   keeps:\n' + lines.join('\n') : '';
}
export const digest = (text, max = 600) => digestBlock(text, 'the log', max).replace(/^\n\s*keeps:\n\s*- /, '').replace(/\n\s+- /g, ' | ');
