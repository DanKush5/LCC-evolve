// lc loop v3 orchestration: one chain per task, no stage barriers: Qwen writer -> (scratch copy) -> checker verifier/fixer
// -> at most `maxQwenRounds` targeted Qwen fix rounds -> PASS (staged like any lc result, so apply/settle/claims work unchanged) or ESCALATE.
// Dependencies on lc.mjs internals come in through `D` (no circular import).
import fs from 'node:fs';
import path from 'node:path';
import * as v3 from './loopv3.mjs';

export class Sem {
  constructor(n) { this.n = n; this.q = []; }
  async run(fn) { if (this.n > 0) this.n--; else await new Promise(r => this.q.push(r)); try { return await fn(); } finally { const nx = this.q.shift(); if (nx) nx(); else this.n++; } }
}

// Per-process state shared by all chains of one `lc run`.
export function makeProcessState(cfg, root, home) {
  const o = v3.v3Opts(cfg);
  const dir = path.join(home, 'state', 'scratch', `run-${process.pid}-${Date.now().toString(36)}`);
  return { o, dir, root, home, seq: 0, haikuSem: new Sem(o.maxVerifiers), checkSem: new Sem(2), base: null, baseRuns: new Map(), chains: [], cleaned: false };
}
export function cleanupProcess(P) {
  if (P.cleaned) return; P.cleaned = true;
  try { if (P.base) v3.removeScratch(P.base.sc); } catch {}
  try { fs.rmSync(P.dir, { recursive: true, force: true }); } catch {}
}
// Base results (the tree before any change) are computed lazily, once per command, in one pristine scratch copy.
async function baseRun(P, cmd) {
  if (!P.base) { P.base = { sc: null, p: null }; P.base.p = Promise.resolve().then(() => { P.base.sc = v3.makeScratch(P.root, path.join(P.dir, 'base'), P.o); return P.base.sc; }); }
  const sc = await P.base.p;
  if (!P.baseRuns.has(cmd)) P.baseRuns.set(cmd, P.checkSem.run(() => v3.runShell(cmd, sc.dir, P.o.checkTimeoutSec)));
  return P.baseRuns.get(cmd);
}

// A check whose command names a file that is NEW in the scratch tree (absent on the base tree) cannot be compared with the base
// (it fails there trivially), so it is judged absolutely: non-zero exit = FAIL, never BLIND. A token matches a new file when it is
// the file's rel path, its basename, its basename without extension (e.g. `npm run sim <name>`), or a path suffix.
export function newFileRefs(cmd, newRel) {
  const toks = String(cmd || '').split(/[\s"'=;&|<>()]+/).map(t => t.replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const out = [];
  for (const rel of newRel || []) {
    const r = rel.replace(/\\/g, '/'), base = r.split('/').pop(), stem = base.replace(/\.[^.]+$/, '');
    if (toks.some(t => t === r || t === base || (stem.length >= 4 && t === stem) || r.endsWith('/' + t))) out.push(rel);
  }
  return out;
}
const isNewFileCheck = (cmd, S) => newFileRefs(cmd, S?.newRel).length > 0;
// Done-when commands of the brief (P.absCmds, filled per chain) are acceptance checks: also absolute.
const isAbsoluteCheck = (cmd, S, P) => isNewFileCheck(cmd, S) || !!P?.absCmds?.has(cmd);
// Run the task's checks in scratch tree `S`. -> [{command, verdict: PASS|FAIL|BLIND, exit, detail, seconds, preexisting?, newErrors?}]
export async function runChecks(D, P, S, commands) {
  const res = [];
  for (const c of commands) {
    const r = await P.checkSem.run(() => v3.runShell(c, S.dir, P.o.checkTimeoutSec));
    if (r.exit === 0) { res.push({ command: c, verdict: 'PASS', exit: 0, seconds: r.seconds, detail: '', tailOut: '' }); continue; }
    if (!v3.isTypecheck(c) && isAbsoluteCheck(c, S, P)) {
      res.push({ command: c, verdict: 'FAIL', exit: r.exit, seconds: r.seconds, detail: `exit ${r.exit} (${isNewFileCheck(c, S) ? 'the check runs a NEW file: judged absolutely, not against the base tree' : 'a Done-when command of the brief must exit 0'}):\n` + v3.tail(r.out, 1400) });
      continue;
    }
    const b = await baseRun(P, c);
    if (v3.isTypecheck(c)) {
      const fresh = D.newErrorLines(b.out, r.out).filter(l => /error TS\d+/.test(l));
      res.push(fresh.length ? { command: c, verdict: 'FAIL', exit: r.exit, seconds: r.seconds, detail: `${fresh.length} NEW error(s):\n` + fresh.slice(0, 15).join('\n'), newErrors: fresh.slice(0, 20) }
        : { command: c, verdict: 'PASS', exit: r.exit, seconds: r.seconds, preexisting: true, detail: '', tailOut: '' });
    } else if (b.exit !== 0) {
      const delta = D.outputDelta(b.out, r.out, 10);
      if (!delta.length) { res.push({ command: c, verdict: 'PASS', exit: r.exit, seconds: r.seconds, preexisting: true, detail: '' }); continue; }
      res.push({ command: c, verdict: 'BLIND', exit: r.exit, seconds: r.seconds, preexisting: true, detail: `fails on the base tree too (exit ${b.exit}); output lines not present on the base:\n` + (delta.join('\n') || '(none)') + '\n--- tail:\n' + v3.tail(r.out, 500) });
    } else res.push({ command: c, verdict: 'FAIL', exit: r.exit, seconds: r.seconds, detail: v3.tail(r.out, 1400) });
  }
  return res;
}
export const gateOk = ck => ck.every(c => c.verdict !== 'FAIL'); // BLIND (fails on the base tree too) is judged by the verifier from the output delta
export const ckBrief = ck => ck.map(c => ({ command: c.command, exit: c.exit, preexisting: !!c.preexisting, seconds: c.seconds, tail: v3.tail(c.detail || '', 900), newErrors: c.newErrors || [] }));

export function prepareScratch(D, P, S, commands, tid) {
  fs.writeFileSync(path.join(S.dir, '.lcv', 'check.mjs'), v3.CHECK_SCRIPT);
  fs.writeFileSync(path.join(S.dir, '.lcv', 'plan.json'), JSON.stringify({ commands }));
  const base = P.baseRuns.get(commands.find(v3.isTypecheck) || '');
  if (base) base.then(b => fs.writeFileSync(path.join(S.dir, '.lcv', 'base-typecheck.txt'), b.out)).catch(() => {});
}

// ---------- files / diff of a scratch tree ----------
export function scratchState(D, S, allow, workDir) {
  const ch = v3.changedFiles(S);
  const files = ch.map(c => {
    const origRaw = c.orig ? c.orig.toString('utf8') : '', curRaw = c.cur.toString('utf8');
    return { rel: c.rel, exists: c.exists, origRaw, orig: D.normEol(origRaw).replace(/^﻿/, ''), cur: D.normEol(curRaw).replace(/^﻿/, ''), curRaw };
  });
  S.newRel = files.filter(f => !f.exists).map(f => f.rel);
  const outside = files.filter(f => D.safeRel(S.dir, f.rel, allow).error).map(f => f.rel);
  const inside = files.filter(f => !outside.includes(f.rel));
  const diff = inside.length ? D.makeDiff(workDir, inside) : '';
  return { files: inside, outside, diff, sig: inside.map(f => f.rel + ':' + v3.sha1(f.curRaw)).join('|') };
}

// The final answer text including submit-tool arguments (explore mode answers through submit_edits/submit_review,
// so a trailing "RULES USED" line or edit blocks may live in tool_call arguments rather than in content)
export const lastAnswerText = convFile => {
  try {
    const m = JSON.parse(fs.readFileSync(convFile, 'utf8'));
    for (let i = m.length - 1; i >= 0; i--) {
      const x = m[i]; if (x.role !== 'assistant') continue;
      const parts = [];
      if (x.content) parts.push(String(x.content));
      for (const tc of x.tool_calls || []) { const a = tc?.function?.arguments; if (!a) continue; try { const j = typeof a === 'string' ? JSON.parse(a) : a; for (const k of ['edits', 'review', 'answer']) if (j && typeof j[k] === 'string') parts.push(j[k]); } catch { parts.push(String(a)); } }
      if (parts.length) return parts.join('\n');
    }
  } catch {}
  return '';
};
export const lastAssistant = convFile => { try { const m = JSON.parse(fs.readFileSync(convFile, 'utf8')); for (let i = m.length - 1; i >= 0; i--) if (m[i].role === 'assistant' && m[i].content) return String(m[i].content); } catch {} return ''; };
export const sumUsage = (a, u) => { for (const k of ['input', 'cacheRead', 'cacheWrite', 'output']) a[k] = (a[k] || 0) + (u?.[k] || 0); };

// ---------- the chain ----------
export async function runChain(D, cfg, taskFile, root, agent, P) {
  const t0 = Date.now();
  const o = P.o;
  const p = D.paths(taskFile);
  const name = path.basename(taskFile).replace(/\.md$/, '');
  const { meta, body } = D.parseTask(fs.readFileSync(taskFile, 'utf8'));
  const chainStart = new Date().toISOString();
  if (!['coder', 'fixer', 'tester'].includes(meta.role)) return D.runWriter(cfg, taskFile, root, agent, {});
  meta._doneWhen = D.doneWhenCommands(body);
  if (!P.absCmds) P.absCmds = new Set();
  for (const c of meta._doneWhen || []) P.absCmds.add(c); // Done-when commands are judged absolutely (never BLIND)
  const commands = D.checkCommands(meta, root);
  const cfgW = writerConfig(cfg, o);
  const log = [];
  const hz = { calls: 0, cost: 0, turns: 0, usage: {} };
  let writerTokens = 0, writerSeconds = 0, writerCalls = 0, fixRounds = 0;
  const addW = r => { if (r) { writerTokens += r.tokens || 0; writerSeconds += r.seconds || 0; writerCalls++; } };

  // 1. writer (loose harness, lenient edit forms; the live repo is read, never written)
  const w = await D.runWriter(cfgW, taskFile, root, agent, { chain: chainStart });
  addW(w);
  log.push(`writer ${w.status}: ${w.tokens || 0} tok, ${(w.seconds || 0).toFixed(0)}s, ${w.toolCalls || 0} tool calls`);
  if (['ERROR', 'CLAIMED'].includes(w.status)) return finish({ status: w.status, error: w.error, note: `writer ${w.status}: ${w.error || ''}` });
  const final = lastAssistant(p.conv);
  let blocks = (w.edits || []).slice(), whole = [], form = blocks.length ? 'search-replace' : 'none';
  if (!blocks.length) { const x = v3.extractEdits(final, D.parseEdits); blocks = x.blocks; whole = x.whole; form = x.form; }
  if (/BLOCKED:/i.test(w.notes || '') && !blocks.length && !whole.length) return finish({ status: 'ESCALATE', note: `WRONG: the writer says the task cannot be done: ${String(w.notes).replace(/\s+/g, ' ').slice(0, 300)}\nTRIED: 1 writer run (${log[0]}).\nSUGGEST: fix the missing dependency or contradiction in the brief, then re-run.` });
  if (!blocks.length && !whole.length) return finish({ status: 'ESCALATE', note: `WRONG: the writer produced no usable edits (${w.status}; ${String(w.notes || '').replace(/\s+/g, ' ').slice(0, 200)}).\nTRIED: 1 writer run (${log[0]}); no edit form could be extracted from its answer.\nSUGGEST: shrink or split the task, name the files/regions with @include, or write it directly.` });

  // 2. scratch copy + the writer's edits (what does not apply is handed to the verifier)
  const S = v3.makeScratch(root, path.join(P.dir, `c${++P.seq}-${name.replace(/[^\w.-]/g, '_').slice(0, 30)}`), o);
  try {
    const ap = v3.tolerantApply(S.dir, blocks, whole, meta.allow, D);
    let unapplied = ap.failed.map(f => ({ file: f.file, error: f.error, text: f.block ? `FILE: ${f.block.file}\n<<<<<<< SEARCH\n${f.block.search.slice(0, 1500)}\n=======\n${f.block.replace.slice(0, 2500)}\n>>>>>>> REPLACE` : '(whole file content not applied)' }));
    log.push(`edits (${form}): ${blocks.length + whole.length} block(s), ${ap.applied.length} file(s) applied in scratch, ${unapplied.length} not applied`);
    prepareScratch(D, P, S, commands, name);
    const skill = D.loadSkill();
    const brief = v3.briefSummary(meta, body, { commands });
    const work = path.join(S.dir, '.lcv', 'work');
    const prior = [];
    let st = scratchState(D, S, meta.allow, work);
    let checks = await runChecks(D, P, S, commands);
    const maxHaiku = o.maxQwenRounds + 2;
    let verdict = null;
    for (let hr = 1; hr <= maxHaiku; hr++) {
      const prompt = v3.verifierPrompt({ skill, brief, round: hr, maxRounds: o.maxQwenRounds, fixRounds, patchLimit: o.patchMaxLines, notes: w.notes, unapplied, diff: st.diff, maxDiffChars: o.maxDiffChars,
        checks: checks.map(c => ({ command: c.command, verdict: c.verdict, detail: c.detail })), prior });
      const sigBefore = st.sig;
      let h = await P.haikuSem.run(() => v3.callVerifier(prompt, { cwd: S.dir, model: o.model, timeoutSec: o.timeoutSec, commands, name }));
      if (!h.ok) h = await P.haikuSem.run(() => v3.callVerifier(prompt, { cwd: S.dir, model: o.model, timeoutSec: o.timeoutSec, commands, name }));
      hz.calls++; hz.cost += h.cost || 0; hz.turns += h.turns || 0; sumUsage(hz.usage, h.usage);
      if (!h.ok) { verdict = { result: 'ESCALATE', note: `WRONG: the Haiku verifier failed twice (${String(h.error).slice(0, 160)}).\nTRIED: writer + ${hr} verifier attempt(s).\nSUGGEST: re-run the wave later or check the writer's diff by hand (kept in ${path.basename(p.diff)}).` }; break; }
      const ans = v3.parseVerifierAnswer(h.text);
      log.push(`verifier r${hr}: ${ans.result}${h.usage ? `, ${h.usage.input + h.usage.cacheRead + h.usage.cacheWrite} in / ${h.usage.output} out, $${(h.cost || 0).toFixed(4)}` : ''}`);
      st = scratchState(D, S, meta.allow, work);
      unapplied = []; // the verifier saw them; whatever it did not apply is now its own judgement
      if (st.sig !== sigBefore || ans.result !== 'FIX') checks = await runChecks(D, P, S, commands);
      if (ans.result === 'NONE') { verdict = { result: 'ESCALATE', note: `WRONG: the verifier gave no RESULT line. Its last words: ${ans.note.replace(/\s+/g, ' ').slice(0, 300)}\nTRIED: writer + ${hr} verifier round(s).\nSUGGEST: read ${path.basename(p.diff)} (the current best diff) and decide.` }; break; }
      if (ans.result === 'ESCALATE') { verdict = { result: 'ESCALATE', note: ans.note || 'verifier escalated without a note' }; break; }
      if (ans.result === 'PASS') {
        if (st.outside.length) { verdict = { result: 'ESCALATE', note: `WRONG: the verifier changed files outside the task's allow list: ${st.outside.join(', ')}.\nTRIED: writer + ${hr} verifier round(s).\nSUGGEST: widen allow or move that change into its own task.` }; break; }
        if (!st.files.length) { verdict = { result: 'ESCALATE', note: `WRONG: the verifier said PASS but nothing changed in the working copy (${ans.note.replace(/\s+/g, ' ').slice(0, 200)}).\nTRIED: writer + ${hr} verifier round(s).\nSUGGEST: the task may already be done; check by hand.` }; break; }
        if (gateOk(checks)) { verdict = { result: 'PASS', note: ans.note }; break; }
        prior.push(`round ${hr}: you said PASS but lc's checks fail: ${checks.filter(c => c.verdict !== 'PASS').map(c => c.command + ' ' + c.verdict).join(', ')}`);
        continue;
      }
      // FIX: one concrete request back to Qwen (fresh compact prompt), then re-verify
      if (fixRounds >= o.maxQwenRounds) { verdict = { result: 'ESCALATE', note: `WRONG: ${ans.fix?.text || ans.note}\nTRIED: writer, ${fixRounds} writer fix round(s), ${hr} verifier round(s); the fix limit (${o.maxQwenRounds}) is reached.\nSUGGEST: fix it by hand from the diff in ${path.basename(p.diff)}.` }; break; }
      fixRounds++;
      prior.push(`round ${hr}: you asked the writer to fix: ${(ans.fix?.text || ans.note).replace(/\s+/g, ' ').slice(0, 240)}`);
      const fx = await qwenFix(D, cfgW, P, S, taskFile, name, fixRounds, meta, brief, ans.fix || { text: ans.note, regions: [] }, st.diff, agent, chainStart);
      addW(fx.result);
      log.push(`writer fix ${fixRounds}: ${fx.result?.status || '?'} ${fx.result?.tokens || 0} tok`);
      if (fx.note) prior.push(`round ${hr}: writer fix result: ${fx.note}`);
      st = scratchState(D, S, meta.allow, work);
      if (!fx.applied) unapplied = fx.unapplied || [];
      checks = await runChecks(D, P, S, commands);
    }
    if (!verdict) verdict = { result: 'ESCALATE', note: `WRONG: still failing after ${maxHaiku} verifier round(s): ${checks.filter(c => c.verdict !== 'PASS').map(c => c.command + ' ' + c.verdict).join(', ') || 'see notes'}.\nTRIED: writer, ${fixRounds} fix round(s).\nSUGGEST: read ${path.basename(p.diff)}.` };
    return finish({ ...verdict, state: st, checks, unapplied });
  } finally { if (!o.keepScratch) v3.removeScratch(S); }

  // ----- result -----
  function finish(r) {
    const st = r.state;
    const pass = r.result === 'PASS' || (r.status === 'OK');
    const files = st ? st.files : [];
    let edits = [], add = 0, del = 0, convErr = '';
    if (files.length) {
      for (const f of files) {
        const bl = v3.diffToBlocks(f.rel, f.orig, f.cur, D);
        if (bl === null) { convErr = `could not express ${f.rel} as edit blocks`; break; }
        for (const b of bl) edits.push(b);
      }
      const dd = D.makeDiff(p.work, files); fs.writeFileSync(p.diff, dd);
      ({ add, del } = D.diffStat(dd));
    } else fs.writeFileSync(p.diff, '');
    let status = r.status || (r.result === 'PASS' ? 'OK' : 'ESCALATE');
    let note = r.note || '';
    if (status === 'OK' && convErr) { status = 'ESCALATE'; note = `WRONG: ${convErr}.\nTRIED: verified, but the final change cannot be staged as edits.\nSUGGEST: apply the diff in ${path.basename(p.diff)} by hand.`; }
    const noteFile = status === 'OK' ? '' : p.diff.replace(/\.diff$/, '.v3note.md');
    if (noteFile) fs.writeFileSync(noteFile, `# ESCALATE: ${name}\n\n${formatNote(note)}\n\nState: current best diff (UNVERIFIED) in ${path.basename(p.diff)} (${files.length} file(s) +${add} -${del}); \`lc apply ${path.basename(taskFile)} --force\` applies it as is.\n`);
    const chk = r.checks || [];
    const res = {
      task: taskFile, root, role: meta.role, allow: meta.allow, agent, status, notes: status === 'OK' ? (note || '').slice(0, 600) : '',
      files: files.map(f => ({ rel: f.rel, existed: f.exists, origSha: v3.sha1(f.origRaw), staged: path.relative(path.dirname(taskFile), path.join(p.work, 'b', f.rel)) })),
      edits, blocks: edits.length, add, del, errors: [], applied: false,
      tokens: writerTokens, tps: w.tps, seconds: (Date.now() - t0) / 1000, writerSeconds, toolCalls: w.toolCalls, filesRead: w.filesRead, explore: w.explore, think: w.think, memUsed: w.memUsed,
      ...(status === 'OK' ? {
        checks: { spec: { verdict: 'PASS', findings: [] }, bugs: { verdict: 'PASS', findings: [] } },
        verify: { pass: true, rounds: 1, fixRounds, focus: commands.length ? 'lc checks (typecheck baseline diff + task checks)' : 'none', results: ckBrief(chk) },
        report: { verdict: 'READY', deterministic: true, reason: `haiku PASS, ${commands.length} check(s) green`, for: name + '.md' },
      } : {}),
      v3: { verdict: status === 'OK' ? 'PASS' : 'ESCALATE', note: status === 'OK' ? (note || '').slice(0, 800) : formatNote(note).slice(0, 1500), noteFile: noteFile ? path.relative(path.dirname(taskFile), noteFile) : '', writerCalls, writerTokens, writerSeconds, fixRounds,
        verifierRounds: hz.calls, form, haiku: { calls: hz.calls, turns: hz.turns, cost: +hz.cost.toFixed(5), ...hz.usage }, checks: ckBrief(chk).map(c => `${c.command} ${c.exit === 0 || c.preexisting ? 'ok' : 'FAIL'}`), log, outside: st?.outside || [] },
    };
    D.save(p, res);
    try { fs.appendFileSync(path.join(P.home, 'state', 'loopv3-log.jsonl'), JSON.stringify({ t: new Date().toISOString(), task: name, root, status, seconds: res.seconds, add, del, fixRounds, ...res.v3, log: undefined, note: undefined }) + '\n'); } catch {}
    return res;
  }
}

// ---------- writer config: loose harness ----------
export function writerConfig(cfg, o) {
  const roles = { ...cfg.roles };
  for (const r of ['coder', 'fixer', 'tester']) if (roles[r]) roles[r] = { ...roles[r], prompt: 'prompts/coder-v3.md' };
  return { ...cfg, _v3: true, roles, explore: { ...cfg.explore, maxCalls: o.writerExploreCalls, finalizeExtra: 0 }, compact: { ...(cfg.compact || {}), enabled: true } };
}

export function formatNote(n) {
  const t = String(n || '').trim();
  if (/^WRONG:/im.test(t)) return t;
  return `WRONG: ${t.split('\n')[0] || 'see below'}\n${t.split('\n').slice(1).join('\n')}`.trim();
}

// Qwen fix round: a fresh compact task whose root is the scratch tree (it sees the verifier's current state).
export async function qwenFix(D, cfgW, P, S, taskFile, name, n, meta, brief, fix, diff, agent, chain) {
  const dir = path.join(path.dirname(taskFile), '.v3');
  fs.mkdirSync(dir, { recursive: true });
  const tf = path.join(dir, `${name}.fix${n}.md`);
  const inc = (fix.regions || []).filter(r => !D.safeRel(S.dir, r.file, meta.allow).error).map(r => `@include ${r.file}:${Math.max(1, r.from - 5)}-${r.to + 5}`).join('\n');
  const text = `---\nrole: coder\nallow: ${meta.allow.join(', ')}\nexplore: ${inc ? 'off' : 'on'}\ncheck: off\n---\n# Fix request ${n} (the working copy already contains the change below)\n\n${brief}\n\n## What is wrong\n${fix.text}\n\n${inc ? `## Current code of the region(s)\n${inc}\n\n` : ''}## Current change (diff of the working copy)\n\`\`\`diff\n${String(diff).slice(0, 16000)}\n\`\`\`\n\nReply with SEARCH/REPLACE edit blocks against the CURRENT files (as shown), fixing only what is described. Keep it small.\n`;
  fs.writeFileSync(tf, text);
  let r;
  try { r = await D.runWriter(cfgW, tf, S.dir, agent, { noClaims: true, chain, boardRoot: P.root }); } catch (e) { return { result: null, applied: false, note: 'writer fix failed: ' + String(e.message).slice(0, 120) }; }
  let blocks = (r.edits || []).slice(), whole = [];
  if (!blocks.length) { const x = v3.extractEdits(lastAssistant(D.paths(tf).conv), D.parseEdits); blocks = x.blocks; whole = x.whole; }
  if (!blocks.length && !whole.length) return { result: r, applied: false, note: `writer fix produced no edits (${r.status})` };
  const ap = v3.tolerantApply(S.dir, blocks, whole, meta.allow, D);
  const unapplied = ap.failed.map(f => ({ file: f.file, error: f.error, text: f.block ? `FILE: ${f.block.file}\n<<<<<<< SEARCH\n${f.block.search.slice(0, 1200)}\n=======\n${f.block.replace.slice(0, 2000)}\n>>>>>>> REPLACE` : '(whole file)' }));
  return { result: r, applied: !unapplied.length, unapplied, note: unapplied.length ? `${unapplied.length} fix block(s) did not apply` : `${ap.applied.length} file(s) updated` };
}
