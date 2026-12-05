// lc loop v5 "lean" orchestration (design: owner 2026-11-25, brief 190). Per task: ONE writer with leeway (native tool loop, large read budget,
// repo knowledge cards) -> scratch + the task's checks (typecheck: new errors only) -> at most `fixRounds` writer fix round on failing checks ->
// staged like any lc result (PASS = checks green, ESCALATE keeps the failing draft). No second candidate, no local judge, no citer, no local review.
// After the pool: `groupPass` runs ONE Haiku pass per group of related diffs: Haiku reviews and EDITS them in a scratch tree, re-runs the
// checks and writes a verdict per task (repair, never reject). The Sonnet lead then handles only what Haiku could not settle.
// Reuses the v3 machinery (scratch, tolerantApply, checks, verifier call). Dependencies on lc.mjs internals come in through `D`.
import fs from 'node:fs';
import path from 'node:path';
import * as v3 from './loopv3.mjs';
import * as c3 from './chainv3.mjs';
import * as v4 from './loopv4.mjs';
import * as v5 from './loopv5.mjs';
import { isParked } from './park.mjs';

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

export function makeProcessState(cfg, root, home) {
  const P = c3.makeProcessState(cfg, root, home);
  P.o5 = v5.v5Opts(cfg);
  P.cards = P.o5.cards !== false ? v5.loadCards(root) : [];
  return P;
}
export const cleanupProcess = c3.cleanupProcess;

export function writerConfigV5(cfg, o3, o5) {
  const base = c3.writerConfig(cfg, o3);
  const roles = { ...base.roles };
  for (const r of ['coder', 'fixer', 'tester']) if (roles[r]) roles[r] = { ...roles[r], prompt: process.env.LC_CODER_PROMPT || 'prompts/coder-v5.md', think: o5.writerThink ?? true, temperature: o5.temperature, max_tokens: o5.writerMaxTokens };
  return { ...base, _v5: true, roles, loopV5: o5, explore: { ...base.explore, maxCalls: o5.writerExploreCalls, graceReads: o5.graceReads, budgetNudge: o5.budgetNudge !== false, budgetNudgeFrac: o5.budgetNudgeFrac } };
}

// ---------- staging (shared by the chain and the group pass) ----------
// info: { files (scratchState files), outside, status ('OK'|'ESCALATE'|...), note, checks, v5 (extra), tokens, seconds, writerSeconds, writer (result of the writer call), log, haiku (usage) }
// Instrumentation only (brief 260): one row per staged result in state/loopv5-log.jsonl, same fields as the v4 log. A task that goes
// through the Haiku group pass has two rows (stage 'writer', then 'haiku'); the last row per task+wave is the final one.
export function logLoopRow(home, res, ctx) {
  if (!home) return;
  try {
    const v5i = res.v5 || {}, h = v5i.haiku;
    const row = {
      t: new Date().toISOString(), task: path.basename(String(res.task || ctx.task || ''), '.md'), wave: ctx.wave, root: ctx.root, agent: ctx.agent || '', role: ctx.role || '',
      stage: h ? 'haiku' : 'writer', status: res.status, rounds: 1 + (v5i.fixRounds || 0), fixRounds: v5i.fixRounds || 0,
      haikuCalls: res.v3?.haiku?.calls || 0, haikuWhy: h ? [h.auto || h.verdict].concat(h.edited ? ['edited'] : []).filter(Boolean) : [],
      ...(h && h.cat !== undefined ? { haikuCat: h.cat || 'unknown', repairAdd: h.repairAdd || 0, repairDel: h.repairDel || 0 } : {}),
      seconds: res.seconds, add: res.add, del: res.del, haikuCost: res.v3?.haiku?.cost || 0, state: v5i.state || '',
    };
    fs.mkdirSync(path.join(home, 'state'), { recursive: true });
    fs.appendFileSync(path.join(home, 'state', 'loopv5-log.jsonl'), JSON.stringify(row) + '\n');
  } catch {}
}

export function stage(D, taskFile, root, agent, meta, commands, info) {
  const p = D.paths(taskFile);
  const name = path.basename(taskFile).replace(/\.md$/, '');
  const files = info.files || [];
  const edits = []; let add = 0, del = 0, convErr = '';
  if (files.length) {
    for (const f of files) {
      const bl = v3.diffToBlocks(f.rel, f.orig, f.cur, D);
      if (bl === null) { convErr = `could not express ${f.rel} as edit blocks`; break; }
      for (const b of bl) edits.push(b);
    }
    const dd = D.makeDiff(p.work, files); fs.writeFileSync(p.diff, dd);
    ({ add, del } = D.diffStat(dd));
  } else fs.writeFileSync(p.diff, '');
  let status = info.status || 'ESCALATE', note = info.note || '';
  const chk = info.checks || [];
  const failing = chk.filter(c => c.verdict === 'FAIL');
  if (status === 'OK' && failing.length) { status = 'ESCALATE'; note = 'WRONG: check(s) fail: ' + failing.map(c => c.command).join('; ') + '\nTRIED: writer draft' + (info.v5?.haiku?.verdict ? ' + Haiku group pass' : '') + '; the lc checks fail.\nSUGGEST: fix what the check output below shows; the draft diff is kept (lc apply --force applies it as is).'; }
  if (status === 'OK' && convErr) { status = 'ESCALATE'; note = `WRONG: ${convErr}.\nTRIED: verified, but the final change cannot be staged as edits.\nSUGGEST: apply the diff in ${path.basename(p.diff)} by hand.`; }
  if (status !== 'OK' && failing.length) note += '\nFAILING CHECK OUTPUT (T4):\n' + v5.failingChecksText(chk, 700); // the lead sees WHY a check failed, not only that it did
  const noteFile = status === 'OK' ? '' : p.diff.replace(/\.diff$/, '.v3note.md');
  if (noteFile) fs.writeFileSync(noteFile, `# ${status === 'NOOP' ? 'NOOP' : 'ESCALATE'}: ${name}\n\n${c3.formatNote(note)}\n\nState: current best diff (UNVERIFIED) in ${path.basename(p.diff)} (${files.length} file(s) +${add} -${del}); \`lc apply ${path.basename(taskFile)} --force\` applies it as is.\n`);
  else try { fs.rmSync(p.diff.replace(/\.diff$/, '.v3note.md'), { force: true }); } catch {}
  const w = info.writer || {};
  const hz = info.hz || { calls: 0, cost: 0, turns: 0, usage: {} };
  const res = {
    task: taskFile, root, role: meta.role, allow: meta.allow, agent, status, error: info.error, notes: status === 'OK' ? (note || '').slice(0, 600) : '',
    files: files.map(f => ({ rel: f.rel, existed: f.exists, origSha: v3.sha1(f.origRaw), staged: path.relative(path.dirname(taskFile), path.join(p.work, 'b', f.rel)) })),
    edits, blocks: edits.length, add, del, errors: [], applied: false,
    run: info.run, promptTokens: info.promptTokens || 0, tokens: info.tokens || 0, tps: w.tps, seconds: info.seconds || 0, writerSeconds: info.writerSeconds || 0, toolCalls: w.toolCalls, filesRead: w.filesRead, explore: w.explore, think: w.think, memUsed: w.memUsed,
    ...(status === 'OK' ? {
      checks: { spec: { verdict: 'PASS', findings: [] }, bugs: { verdict: 'PASS', findings: [] } },
      verify: { pass: true, rounds: 1, fixRounds: info.v5?.fixRounds || 0, focus: commands.length ? 'lc checks (typecheck baseline diff + task checks)' : 'none', results: c3.ckBrief(chk) },
      report: { verdict: 'READY', deterministic: true, reason: `loop v5 ${info.v5?.haiku?.verdict ? 'haiku ' + info.v5.haiku.verdict : 'checks'}, ${commands.length} check(s) green`, for: name + '.md' },
    } : { verify: { pass: false, rounds: 1, fixRounds: info.v5?.fixRounds || 0, focus: 'lc checks', results: c3.ckBrief(chk) } }),
    v3: { verdict: status === 'OK' ? 'PASS' : status === 'NOOP' ? 'NOOP' : 'ESCALATE', note: status === 'OK' ? (note || '').slice(0, 800) : c3.formatNote(note).slice(0, 2200), noteFile: noteFile ? path.relative(path.dirname(taskFile), noteFile) : '', writerCalls: info.writerCalls || 0, writerTokens: info.tokens || 0, writerSeconds: info.writerSeconds || 0, fixRounds: info.v5?.fixRounds || 0,
      verifierRounds: hz.calls, form: info.form || 'none', haiku: { calls: hz.calls, turns: hz.turns, cost: +(+hz.cost).toFixed(5), ...(hz.usage || {}) }, checks: c3.ckBrief(chk).map(c => `${c.command} ${c.exit === 0 || c.preexisting ? 'ok' : 'FAIL'}`), log: info.log || [], outside: info.outside || [] },
    v5: { draft: files.length > 0, ...info.v5, ...(info.compact?.n ? { compact: info.compact } : {}) },
  };
  D.save(p, res);
  logLoopRow(info.home, res, { task: taskFile, wave: path.basename(path.dirname(taskFile)), root, agent, role: meta.role });
  return res;
}

// ---------- the chain (one task) ----------
export async function runChain(D, cfg, taskFile, root, agent, P, opts = {}) {
  const t0 = Date.now();
  const o3 = P.o, o5 = P.o5;
  const p = D.paths(taskFile);
  const name = path.basename(taskFile).replace(/\.md$/, '');
  const rawTask = fs.readFileSync(taskFile, 'utf8');
  const { meta, body } = D.parseTask(rawTask);
  if (!['coder', 'fixer', 'tester'].includes(meta.role)) return D.runWriter(cfg, taskFile, root, agent, {});
  meta._doneWhen = D.doneWhenCommands(body);
  if (!P.absCmds) P.absCmds = new Set();
  for (const c of meta._doneWhen || []) P.absCmds.add(c);
  const commands = D.checkCommands(meta, root);
  const waveDir = path.dirname(taskFile);
  const v5dir = path.join(waveDir, '.v5');
  fs.mkdirSync(v5dir, { recursive: true });
  const log = [], lt = { tokens: 0, promptTokens: 0, seconds: 0, calls: 0, compact: { n: 0, saved: 0, pressure: 0 } };
  const addL = r => { if (r) { lt.tokens += r.tokens || 0; lt.promptTokens += r.promptTokens || 0; lt.seconds += r.seconds || 0; lt.calls++; lt.compact.n += r.compactions || 0; lt.compact.saved += r.compactTokensSaved || 0; lt.compact.pressure += r.pressureCompactions || 0; } };
  const brief = v3.briefSummary(meta, body, { commands });
  const finish = (info) => stage(D, taskFile, root, agent, meta, commands, { home: P.home, run: new Date(t0).toISOString(), promptTokens: lt.promptTokens, tokens: lt.tokens, seconds: (Date.now() - t0) / 1000, writerSeconds: lt.seconds, writerCalls: lt.calls, compact: lt.compact, log, ...info });

  const ab = v4.attemptBudget(meta, opts.history, { ...v4.V4_DEFAULTS, maxAttempts: o5.maxAttempts });
  if (ab.exhausted) return finish({ status: 'ESCALATE', note: v4.budgetNote(ab), v5: { fixRounds: 0, state: 'budget' } });
  if (D.claimTask) { const c = await D.claimTask(taskFile, root, agent); if (c) return finish({ status: c.status || 'CLAIMED', error: c.error, note: `${c.status || 'CLAIMED'}: ${c.error || ''}`, v5: { state: 'claimed' } }); }

  const cards = v5.cardsFor(P.cards, meta.allow, o5.cardsMaxChars);
  if (cards.names.length) log.push('cards: ' + cards.names.join(', '));
  const tf = path.join(v5dir, `${name}.w.md`);
  fs.writeFileSync(tf, v5.candidateTaskText(rawTask, waveDir, cards.text));
  const cfgW = writerConfigV5(cfg, o3, o5);
  let w;
  try { w = await D.runWriter(cfgW, tf, root, agent, { noClaims: true, chain: new Date(t0).toISOString() }); } catch (e) { w = { status: 'ERROR', error: String(e.message || e).slice(0, 300) }; }
  addL(w);
  log.push(`writer ${w.status}: ${w.tokens || 0} tok, ${(w.seconds || 0).toFixed(0)}s, ${w.toolCalls || 0} tool calls`);
  if (['ERROR', 'CLAIMED'].includes(w.status)) return finish({ status: 'ERROR', error: w.error || w.status, note: `writer ${w.status}: ${w.error || ''}`, writer: w, v5: { state: 'error', cards: cards.names } });
  const final = c3.lastAssistant(D.paths(tf).conv);
  let blocks = (w.edits || []).slice(), whole = [], form = blocks.length ? 'search-replace' : 'none';
  if (!blocks.length) { const x = v3.extractEdits(final, D.parseEdits); blocks = x.blocks; whole = x.whole; form = x.form; }
  const base = { writer: w, form, v5: { state: 'no-draft', cards: cards.names, fixRounds: 0, writerTokens: w.tokens || 0, writerToolCalls: w.toolCalls || 0, ...(w.budgetNudged ? { budgetNudged: true } : {}), ...(w.formatRetries ? { formatRetries: w.formatRetries } : {}) } };
  if (!blocks.length && !whole.length) {
    if (w.noop) return finish({ ...base, status: 'NOOP', note: `NOTHING TO CHANGE: the writer says no change is needed: ${String(w.notes).replace(/NO_EDITS reason:[^|]*\|?/i, '').replace(/\s+/g, ' ').trim().slice(0, 400)}\nTRIED: 1 writer run${w.formatRetries ? ', ' + w.formatRetries + ' format retry' : ''}.\nSUGGEST: lead decides: confirm the goal is already met (drop the task) or re-brief what is missing.`, v5: { ...base.v5, state: 'noop' } });
    if (/BLOCKED:/i.test(w.notes || '')) return finish({ ...base, status: 'ESCALATE', note: `WRONG: the writer says the task cannot be done: ${String(w.notes).replace(/\s+/g, ' ').slice(0, 300)}\nTRIED: 1 writer run.\nSUGGEST: fix the missing dependency or contradiction in the brief, then re-run.` });
    return finish({ ...base, status: 'ESCALATE', note: `WRONG: the writer produced no usable edits (${w.status}; ${String(w.notes || '').replace(/\s+/g, ' ').slice(0, 200)}).\nTRIED: 1 writer run with ${w.toolCalls || 0} tool calls; no edit form could be extracted from the answer.\nSUGGEST: name the files/regions with @include, shrink or split the task, or write it directly.` });
  }
  const S = v3.makeScratch(root, path.join(P.dir, `c${++P.seq}-${name.replace(/[^\w.-]/g, '_').slice(0, 30)}`), o3);
  try {
    const ap = v3.tolerantApply(S.dir, blocks, whole, meta.allow, D);
    let unapplied = ap.failed.map(f => ({ file: f.file, error: f.error, text: f.block ? `FILE: ${f.block.file}\n<<<<<<< SEARCH\n${f.block.search.slice(0, 1500)}\n=======\n${f.block.replace.slice(0, 2500)}\n>>>>>>> REPLACE` : '(whole file content not applied)' }));
    log.push(`edits (${form}): ${blocks.length + whole.length} block(s), ${ap.applied.length} file(s) applied, ${unapplied.length} not applied`);
    c3.prepareScratch(D, P, S, commands, name);
    const work = path.join(S.dir, '.lcv', 'work');
    let st = c3.scratchState(D, S, meta.allow, work);
    let checks = await c3.runChecks(D, P, S, commands);
    let fixRounds = 0;
    // quick self-check with at most `fixRounds` writer fix round on FAILING checks (or edits that did not apply); no reviewer, no judge
    while ((!c3.gateOk(checks) || (unapplied.length && !st.files.length)) && fixRounds < o5.fixRounds && st.files.length + unapplied.length > 0 && lt.tokens < o5.maxChainTokens) {
      const req = v4.fixRequest(checks, []);
      const prev = st.sig;
      const fx = await c3.qwenFix(D, cfgW, P, S, taskFile, `${name}.w`, fixRounds + 1, meta, brief, req, st.diff, agent, new Date(t0).toISOString());
      addL(fx.result); fixRounds++;
      log.push(`writer fix ${fixRounds}: ${fx.result?.status || '?'} ${fx.result?.tokens || 0} tok, ${fx.note || ''}`);
      st = c3.scratchState(D, S, meta.allow, work);
      unapplied = fx.applied ? [] : (fx.unapplied || []);
      if (st.sig === prev) break;
      checks = await c3.runChecks(D, P, S, commands);
    }
    const okState = st.files.length && !st.outside.length && c3.gateOk(checks);
    const v5x = { ...base.v5, state: okState ? 'checked' : st.files.length ? 'draft-failing' : 'no-draft', fixRounds };
    if (!st.files.length) return finish({ ...base, status: 'ESCALATE', note: `WRONG: the writer's edits produced no change in the working copy (${unapplied.length} block(s) did not apply).\nTRIED: 1 writer run, ${fixRounds} fix round(s).\nSUGGEST: write it directly or re-brief.`, v5: v5x, checks });
    if (st.outside.length) return finish({ ...base, files: st.files, checks, status: 'ESCALATE', note: `WRONG: the change touches files outside the task's allow list: ${st.outside.join(', ')}.\nTRIED: 1 writer run.\nSUGGEST: widen allow or split the task.`, v5: v5x, outside: st.outside });
    const pw = D.paths(tf);
    try { if (fs.existsSync(pw.conv)) fs.copyFileSync(pw.conv, p.conv); if (fs.existsSync(pw.out)) fs.copyFileSync(pw.out, p.out); } catch {}
    return finish({ ...base, files: st.files, checks, status: okState ? 'OK' : 'ESCALATE', note: okState ? (w.notes || '').slice(0, 600) : `WRONG: the writer's draft fails its check(s) after ${fixRounds} fix round(s).\nTRIED: 1 writer run.\nSUGGEST: the draft diff is kept; the Haiku group pass repairs it, else the lead.`, v5: v5x });
  } finally { if (!o3.keepScratch) v3.removeScratch(S); }
}

// ---------- the Haiku group pass ----------
// results: the chain results of this `lc run`. Each batch (one wave folder, <= groupMax tasks) gets ONE Haiku call. Drafts are applied together in one
// scratch tree; Haiku reviews/edits there; per task the files it owns are re-staged and its checks re-run. Returns the (updated) results.
export function haikuCandidate(D, r, o5) {
  if (!r || !r.v5 || !['OK', 'ESCALATE'].includes(r.status)) return null;
  if (!['coder', 'fixer', 'tester'].includes(r.role)) return null;
  if (!(r.edits || []).length) return null; // a task without any draft has nothing to repair from
  if (r.v5.state === 'budget' || r.v5.state === 'claimed') return null;
  if (isParked(path.dirname(r.task))) { markHaiku(D, r, { verdict: 'SKIP', note: 'parked wave: no checker pass while usage is low; the lead reviews the diff later' }); return null; }
  try { if (v5.haikuSkipped(D.parseTask(fs.readFileSync(r.task, 'utf8')).meta)) { markHaiku(D, r, { verdict: 'SKIP', note: 'front matter haiku: skip (lead settles it)' }); return null; } } catch {}
  let doneItems = 0; try { doneItems = v5.doneWhenItems(D.parseTask(fs.readFileSync(r.task, 'utf8')).body); } catch {}
  const rw = v5.needsRewrite(r, o5, doneItems);
  if (rw) { markHaiku(D, r, { verdict: 'ESCALATE', auto: 'rewrite', note: `REWRITE NEEDED (${rw}); Haiku group pass skipped, the lead takes it. The failing check output follows.` }, true); return null; }
  return { r, dir: path.dirname(r.task), name: path.basename(r.task).replace(/\.md$/, '') };
}
// Streaming group pass (no wave barrier): add(result) is called when a task's writer+checks finish. Finished tasks of the same wave folder are
// batched for at most groupWindowSec after the first one arrives (or until groupMax are waiting), then ONE Haiku call reviews the batch while
// the other tasks keep writing. drain() flushes what is left once the pool is done and waits for every pass.
export function groupStream(D, cfg, P, root, agent, log = console.log) {
  const o5 = P.o5;
  const queues = new Map(); // dir -> { items, timer }
  const running = new Set();
  let gi = 0;
  const launch = batch => {
    const gid = `g${++gi}-${path.basename(batch[0].dir)}`;
    const pr = P.haikuSem.run(() => onePass(D, cfg, P, batch, gid, root, agent, log))
      .catch(e => { for (const b of batch) markHaiku(D, b.r, { verdict: 'ERROR', note: 'group pass failed: ' + String(e.message || e).slice(0, 200), group: gid }); })
      .finally(() => running.delete(pr));
    running.add(pr);
  };
  const flush = dir => {
    const q = queues.get(dir); if (!q) return;
    clearTimeout(q.timer); queues.delete(dir);
    for (const b of v5.groupBatches(q.items, o5.groupMax)) launch(b);
  };
  return {
    add(r) {
      if (o5.haikuGroup === false) return;
      const c = haikuCandidate(D, r, o5); if (!c) return;
      let q = queues.get(c.dir);
      if (!q) { q = { items: [], timer: null }; queues.set(c.dir, q); q.timer = setTimeout(() => flush(c.dir), Math.max(0, (o5.groupWindowSec ?? 60)) * 1000); }
      q.items.push(c);
      if (q.items.length >= o5.groupMax) flush(c.dir);
    },
    async drain() { for (const d of [...queues.keys()]) flush(d); while (running.size) await Promise.all([...running]); },
  };
}
// Barrier version (kept for callers/tests): one stream fed with all results, flushed at once.
export async function groupPass(D, cfg, P, results, root, agent, log = console.log) {
  if (P.o5.haikuGroup === false) return results;
  const g = groupStream(D, cfg, P, root, agent, log);
  for (const r of results) g.add(r);
  await g.drain();
  return results;
}
function markHaiku(D, r, h, prefixNote = false) {
  r.v5 = { ...r.v5, haiku: h };
  const p = D.paths(r.task);
  const pre = n => prefixNote && h.note ? { v3: { ...(n.v3 || {}), note: h.note + '\n' + String(n.v3?.note || '') } } : {};
  if (prefixNote) Object.assign(r, pre(r));
  try { const cur = readJson(p.result) || r; D.save(p, { ...cur, ...pre(cur), v5: { ...(cur.v5 || {}), haiku: h } }); } catch {}
}

async function onePass(D, cfg, P, batch, gid, root, agent, log) {
  const o3 = P.o, o5 = P.o5;
  const S = v3.makeScratch(root, path.join(P.dir, `grp-${gid.replace(/[^\w.-]/g, '_')}`), o3);
  try {
    const items = [], owned = new Map(), metas = new Map(), cmdsOf = new Map();
    const allCmds = [];
    for (const b of batch) {
      const raw = fs.readFileSync(b.r.task, 'utf8');
      const { meta, body } = D.parseTask(raw);
      meta._doneWhen = D.doneWhenCommands(body);
      for (const c of meta._doneWhen || []) P.absCmds?.add(c);
      const commands = D.checkCommands(meta, root);
      metas.set(b.name, meta); cmdsOf.set(b.name, commands);
      for (const c of commands) if (!allCmds.includes(c)) allCmds.push(c);
      const ap = v3.tolerantApply(S.dir, b.r.edits, [], meta.allow, D);
      owned.set(b.name, new Set((b.r.files || []).map(f => f.rel)));
      items.push({ name: b.name, brief: v3.briefSummary(meta, body, { commands }), notes: b.r.notes || b.r.v3?.note, status: b.r.status === 'OK' ? 'checks green' : 'checks FAIL / draft', checks: (b.r.verify?.results || []).map(c => ({ command: c.command, verdict: c.exit === 0 || c.preexisting ? 'PASS' : 'FAIL', detail: c.tail })), why: v5.taskWhy(body), diff: readText(D.paths(b.r.task).diff), noDraft: false, applyFailed: ap.failed.length });
    }
    c3.prepareScratch(D, P, S, allCmds, gid);
    const shared = v5.sharedFiles(owned);
    const skill = loadGroupSkill(D);
    const prompt = v5.groupPromptText(skill, items, { maxDiffChars: o5.groupMaxDiffChars, intent: readText(path.join(batch[0].dir, 'INTENT.md')) });
    const work = path.join(S.dir, '.lcv', 'work');
    const before = c3.scratchState(D, S, [], work);
    const beforeBy = new Map(before.files.map(f => [f.rel, f.curRaw]));
    const callOpts = { cwd: S.dir, model: o3.model, timeoutSec: o5.groupTimeoutSec, commands: allCmds, name: gid, maxTurns: o5.groupMaxTurns, maxBudgetUsd: o5.groupMaxBudgetUsd };
    const startedAt = new Date().toISOString();
    let h = await v3.callVerifier(prompt, callOpts);
    if (!h.ok && !h.capped) h = await v3.callVerifier(prompt, callOpts);
    const endedAt = new Date().toISOString();
    const hz = { calls: 1, cost: h.cost || 0, turns: h.turns || 0, usage: {} }; c3.sumUsage(hz.usage, h.usage);
    if (!h.ok) { for (const b of batch) markHaiku(D, b.r, { verdict: 'ERROR', note: `Haiku group pass failed twice (${String(h.error).slice(0, 120)}); chain result kept`, group: gid }); return; }
    const verdicts = v5.parseGroupVerdicts(h.text, batch.map(b => b.name));
    log(`  haiku group ${gid}: ${batch.length} task(s), ${[...verdicts].map(([n, v]) => n + '=' + v.result).join(' ')}, $${(h.cost || 0).toFixed(4)}`);
    const after = c3.scratchState(D, S, [], work);
    const byRel = new Map(after.files.map(f => [f.rel, f]));
    const ownedAll = new Set([...owned.values()].flatMap(s => [...s]));
    const stray = after.files.filter(f => !ownedAll.has(f.rel)).map(f => f.rel);
    for (const b of batch) {
      const name = b.name, meta = metas.get(name), commands = cmdsOf.get(name), v = verdicts.get(name);
      const rels = [...owned.get(name)];
      const files = rels.map(rel => byRel.get(rel)).filter(Boolean);
      const sharedHit = rels.filter(rel => shared.has(rel));
      // edited = Haiku changed any of this task's files after the drafts were applied
      const edited = rels.some(rel => (byRel.get(rel)?.curRaw ?? null) !== (beforeBy.get(rel) ?? null));
      let checks = null;
      if (edited || v.result !== 'PASS' || b.r.status !== 'OK') checks = await c3.runChecks(D, P, S, commands);
      const ck = checks || (b.r.verify?.results || []).map(c => ({ command: c.command, verdict: c.exit === 0 || c.preexisting ? 'PASS' : 'FAIL', detail: c.tail, exit: c.exit, preexisting: c.preexisting }));
      const gate = c3.gateOk(ck);
      let status, note;
      if (v.result === 'ESCALATE') { status = 'ESCALATE'; note = v.note || 'Haiku escalated without a note'; }
      else if (!files.length) { status = 'ESCALATE'; note = 'WRONG: Haiku left no change for this task.\nTRIED: group pass.\nSUGGEST: lead reads the draft diff.'; }
      else if (sharedHit.length && edited) { status = 'ESCALATE'; note = `WRONG: Haiku edited file(s) shared with another task of the group (${sharedHit.join(', ')}); the edit cannot be attributed to one task.\nTRIED: group pass.\nSUGGEST: the lead integrates (the combined group result is in the working copies of the drafts).`; }
      else if (v.result === 'NONE') { status = b.r.status; note = b.r.v3?.note || ''; }
      else if (!gate) { status = 'ESCALATE'; note = `WRONG: checks still fail after the Haiku group pass (${v.note || v.result}).\nTRIED: writer draft + Haiku group pass.\nSUGGEST: the lead edits from the diff.`; }
      else { status = 'OK'; note = v.note || 'Haiku group pass: ok'; }
      const share = 1 / batch.length;
      const hshare = { calls: +share.toFixed(3), turns: +(hz.turns * share).toFixed(2), cost: +(hz.cost * share).toFixed(5), ...Object.fromEntries(Object.entries(hz.usage).map(([k, x]) => [k, Math.round(x * share)])) };
      const prevV5 = b.r.v5 || {};
      let rAdd = 0, rDel = 0; for (const rel of rels) { const d = v5.lineDelta(beforeBy.get(rel), byRel.get(rel)?.curRaw); rAdd += d.add; rDel += d.del; }
      const upd = stage(D, b.r.task, root, agent, meta, commands, {
        home: P.home, run: b.r.run, promptTokens: b.r.promptTokens, files, status, note, checks: ck, tokens: b.r.tokens, seconds: b.r.seconds, writerSeconds: b.r.writerSeconds, writerCalls: b.r.v3?.writerCalls, log: [...(b.r.v3?.log || []), `haiku group ${gid}: ${v.result}${edited ? ' (edited)' : ''}`],
        writer: { tps: b.r.tps, toolCalls: b.r.toolCalls, filesRead: b.r.filesRead, explore: b.r.explore, think: b.r.think }, form: b.r.v3?.form, hz: { calls: hshare.calls, turns: hshare.turns, cost: hshare.cost, usage: Object.fromEntries(Object.entries(hshare).filter(([k]) => ['input', 'cacheRead', 'cacheWrite', 'output'].includes(k))) },
        v5: { ...prevV5, haiku: { verdict: v.result, note: v.note, cat: v.cat || 'unknown', repairAdd: rAdd, repairDel: rDel, group: gid, edited, startedAt, endedAt, turns: hz.turns, ...(h.capped ? { capped: h.capped } : {}), stray: stray.length ? stray.slice(0, 5) : undefined }, state: status === 'OK' ? 'settled' : 'unsettled' },
      });
      Object.assign(b.r, upd);
    }
  } finally { if (!o3.keepScratch) v3.removeScratch(S); }
}
const readText = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const loadGroupSkill = D => (D.loadGroupSkill ? D.loadGroupSkill() : D.loadSkill ? D.loadSkill() : '');

// Machine-wide writer cap of a v5 run: coordination.maxActiveTasks (the caller's base cap) unless loopV5.maxWriters is set. v5 cfgs inherit _v3, whose cap (4) must not apply.
export const writerCap = (cfg, baseCap) => (cfg?.loopV5?.maxWriters > 0 ? cfg.loopV5.maxWriters : baseCap);
