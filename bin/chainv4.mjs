// lc loop v4 orchestration: K writer candidates -> scratch + checks -> local review -> up to R fix rounds -> judge (pick + optional
// small patch) -> checker verifier only when needed -> PASS / ESCALATE staged exactly like v3 (apply / settle / claims unchanged).
// Reuses the v3 machinery (scratch, tolerantApply, checks, verifier call, qwenFix). Dependencies on lc.mjs internals come in through `D`.
import fs from 'node:fs';
import path from 'node:path';
import * as v3 from './loopv3.mjs';
import * as c3 from './chainv3.mjs';
import * as v4 from './loopv4.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readText = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

// ---------- per-process state ----------
export function makeProcessState(cfg, root, home) {
  const P = c3.makeProcessState(cfg, root, home);
  P.o4 = v4.v4Opts(cfg);
  P.learn = [];
  P.libP = loadLibrary(cfg);
  return P;
}
export const cleanupProcess = c3.cleanupProcess;
// library v2 (built by another agent): used only when memory.version === 2 and the module/exports exist
function loadLibrary(cfg) {
  if (cfg?.memory?.version !== 2 || cfg.memory.enabled === false) return Promise.resolve(null);
  return import('./library.mjs').then(m => m, () => null).catch(() => null);
}
// wait (bounded) for the fire-and-forget learning calls that are still running at the end of `lc run`
export async function drainLearning(P, ms) {
  if (!P?.learn?.length) return;
  await Promise.race([Promise.allSettled(P.learn), sleep(ms ?? P.o4.learnWaitSec * 1000)]);
}

// ---------- configs ----------
export function writerConfigV4(cfg, o3, o4, temp, libMode) {
  const base = c3.writerConfig(cfg, o3);
  const roles = { ...base.roles };
  for (const r of ['coder', 'fixer', 'tester']) if (roles[r]) roles[r] = { ...roles[r], prompt: 'prompts/coder-v4.md', think: o4.writerThink, temperature: temp, max_tokens: o4.writerMaxTokens };
  return { ...base, _v4: true, roles, loopV4: o4, explore: { ...base.explore, maxCalls: o4.writerExploreCalls }, memory: libMode ? { ...(cfg.memory || {}), enabled: false } : cfg.memory };
}
// the citer is a one-shot text call: it runs under the text role `judge` (lc.mjs knows no role named citer) with the citer prompt/limits
function citerConfig(cfg, o3, o4) {
  const base = c3.writerConfig(cfg, o3);
  const cr = (cfg.roles && cfg.roles.citer) || {};
  const roles = { ...base.roles, judge: { temperature: 0.2, top_p: 0.9, top_k: 20, ...(base.roles.judge || {}), ...cr, prompt: cr.prompt || 'prompts/citer.md', think: false, max_tokens: o4.citerMaxTokens || 600 } };
  return { ...base, _v4: true, roles, loopV4: o4, memory: { ...(cfg.memory || {}), enabled: false } };
}
function textRoleConfig(cfg, o3, o4) {
  const base = c3.writerConfig(cfg, o3);
  const roles = { ...base.roles };
  roles.reviewer = { temperature: 0.5, top_p: 0.9, top_k: 20, ...(roles.reviewer || {}), prompt: 'prompts/reviewer-v4.md', think: true, max_tokens: o4.reviewerMaxTokens };
  roles.judge = { temperature: 0.4, top_p: 0.9, top_k: 20, ...(roles.judge || {}), prompt: 'prompts/judge.md', think: true, max_tokens: o4.judgeMaxTokens };
  return { ...base, _v4: true, roles, loopV4: o4, memory: { ...(cfg.memory || {}), enabled: false } };
}

// ---------- candidate task file ----------
// Same front matter and body as the lead's task (relative `continue:` / `@diff` paths made absolute, the file lives in <wave>/.v4/),
// plus the retrieved library rules when library v2 supplied them.
export function candidateTaskText(raw, taskDir, lessons) {
  const m = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)([\s\S]*)$/.exec(raw);
  let head = m ? m[2] : '', body = m ? m[4] : raw;
  head = head.replace(/^(\s*continue\s*:\s*)(.+?)\s*$/gim, (all, k, v) => `${k}${path.resolve(taskDir, v)}`);
  body = body.replace(/^(\s*@diff\s+)(\S+)\s*$/gim, (all, k, v) => `${k}${path.resolve(taskDir, v).replace(/\\/g, '/')}`);
  if (lessons) body = `## Rules from earlier work (numbered; apply the ones that fit this task; end your answer with a last line "RULES USED: <ids>")\n${lessons}\n\n` + body;
  return m ? `---\n${head}\n---\n${body}` : body;
}

// delta of two scratch states as a unified diff (what a fix round changed); work dir must not be the main diff's
export function deltaDiff(D, prevSt, curSt, workDir) {
  const prev = new Map((prevSt?.files || []).map(f => [f.rel, f]));
  const cur = new Map((curSt?.files || []).map(f => [f.rel, f]));
  const files = [];
  for (const f of cur.values()) { const pf = prev.get(f.rel); const orig = pf ? pf.cur : f.orig; if (orig !== f.cur) files.push({ rel: f.rel, exists: pf ? true : f.exists, orig, cur: f.cur }); }
  for (const pf of prev.values()) if (!cur.has(pf.rel)) files.push({ rel: pf.rel, exists: true, orig: pf.cur, cur: pf.orig });
  return files.length ? D.makeDiff(workDir, files) : '';
}

// ---------- the chain ----------
// opts.history (brief 181 / CONTRACT.md): earlier attempts of this task [{result, note, checks}], built by lc.mjs; drives attemptBudget.
export async function runChain(D, cfg, taskFile, root, agent, P, opts = {}) {
  const t0 = Date.now();
  const o3 = P.o, o4 = P.o4;
  let citer = { ran: false, ok: false, followed: [], violated: [] }, pathKind = 'full';
  const p = D.paths(taskFile);
  const name = path.basename(taskFile).replace(/\.md$/, '');
  const rawTask = fs.readFileSync(taskFile, 'utf8');
  const { meta, body } = D.parseTask(rawTask);
  const chainStart = new Date().toISOString();
  if (!['coder', 'fixer', 'tester'].includes(meta.role)) return D.runWriter(cfg, taskFile, root, agent, {});
  meta._doneWhen = D.doneWhenCommands(body);
  if (!P.absCmds) P.absCmds = new Set();
  for (const c of meta._doneWhen || []) P.absCmds.add(c); // Done-when commands are judged absolutely (never BLIND)
  const commands = D.checkCommands(meta, root);
  const waveDir = path.dirname(taskFile);
  const v4dir = path.join(waveDir, '.v4');
  fs.mkdirSync(v4dir, { recursive: true });
  const log = [];
  const lt = { tokens: 0, seconds: 0, calls: 0 };
  const addL = r => { if (r) { lt.tokens += r.tokens || 0; lt.seconds += r.seconds || 0; lt.calls++; } };
  const over = () => lt.tokens >= o4.maxChainTokens;
  const hz = { calls: 0, cost: 0, turns: 0, usage: {} };
  const exchanges = [];
  let K = 0, retrieved = [], lessons = '', libMode = false, cands = [], alive = [];
  const kind = v4.guessKind(meta, body, rel => fs.existsSync(path.join(root, rel)));
  const brief = v3.briefSummary(meta, body, { commands });
  const guide = v4.reviewGuide(meta, body); // the lead's 2-3 sentence pass criteria for reviewer and judge

  // attempt budget: no further writers once the task failed too often
  const ab = v4.attemptBudget(meta, opts.history, o4);
  if (ab.exhausted) { pathKind = 'budget'; return finish({ status: 'ESCALATE', note: v4.budgetNote(ab), noEpisode: true }); }

  // claims once for the whole chain (candidates run with noClaims)
  if (D.claimTask) { const c = await D.claimTask(taskFile, root, agent); if (c) return finish({ status: c.status || 'CLAIMED', error: c.error, note: `${c.status || 'CLAIMED'}: ${c.error || ''}` }); }

  // retrieval (library v2) or the old memory path (runTaskInner does it itself)
  const lib = await P.libP;
  if (lib && typeof lib.retrieveForTask === 'function' && !meta.continue) {
    try { const m = await lib.retrieveForTask(root, { allow: meta.allow, brief: body, kind, home: P.home, cfg }); if (m && typeof m.text === 'string' && !m.error) { libMode = true; lessons = m.text; retrieved = (m.ids || []).slice(); } } catch (e) { log.push('library retrieval failed: ' + String(e.message).slice(0, 100)); }
  }
  const prior = readJson(p.result);
  const retry = !!(prior && prior.status && prior.status !== 'OK');
  let load = null; try { load = D.load ? D.load() : null; } catch {}
  let tiny = !retry && v4.isTiny(meta, body, o4);
  K = tiny ? 1 : v4.chooseK(meta, o4, { retry, load });
  if (tiny) pathKind = 'tiny';
  log.push(`K=${K}${tiny ? ' (tiny path)' : ''}${retry ? ' (retry)' : ''}${load && load.queued ? ` (queue ${load.queued})` : ''}`);
  const candText = candidateTaskText(rawTask, waveDir, libMode ? lessons : '');
  const cfgR = textRoleConfig(cfg, o3, o4);

  // ----- candidates (parallel) -----
  // Shared scout (explore v2): candidate 1 explores normally; when it reaches its closing call, candidates 2..K start from its exact
  // message history (byte-identical prefix: the server restores it from its prompt cache) with at most o4.topUpCalls private tool calls.
  let scoutCtl = null;
  const launch = async () => {
    scoutCtl = K >= 2 && o4.sharedScout !== false ? { done: false, resolve: null, p: null } : null;
    if (scoutCtl) scoutCtl.p = new Promise(r => { scoutCtl.resolve = r; });
    cands = await Promise.all(Array.from({ length: K }, (_, i) => runCandidate(i + 1)));
    alive = cands.filter(c => c.st && c.st.files.length);
  };
  await launch();
  if (tiny && !alive.some(c => c3.gateOk(c.checks))) { // tiny path failed its checks (or wrote nothing): the full loop takes over
    log.push('tiny path failed: falling back to the full loop');
    if (!o3.keepScratch) for (const c of cands) if (c.S) v3.removeScratch(c.S);
    tiny = false; pathKind = 'tiny-fallback'; K = v4.chooseK(meta, o4, { retry, load });
    await launch();
  }
  try {
    if (!alive.length) {
      const errs = cands.filter(c => c.error);
      if (errs.length === cands.length) return finish({ status: 'ERROR', error: errs[0].error, note: `writer ${errs[0].status}: ${errs[0].error || ''}` });
      const blocked = cands.filter(c => c.blocked);
      if (blocked.length === cands.length) return finish({ status: 'ESCALATE', note: `WRONG: the writer says the task cannot be done: ${String(blocked[0].notes).replace(/\s+/g, ' ').slice(0, 300)}\nTRIED: ${K} writer run(s).\nSUGGEST: fix the missing dependency or contradiction in the brief, then re-run.` });
      return finish({ status: 'ESCALATE', note: `WRONG: the writer produced no usable edits (${cands.map(c => c.status).join(', ')}; ${String(cands[0].notes || '').replace(/\s+/g, ' ').slice(0, 200)}).\nTRIED: ${K} writer run(s); no edit form could be extracted from the answer.\nSUGGEST: shrink or split the task, name the files/regions with @include, or write it directly.` });
    }

    // ----- judge -----
    const passing = alive.filter(c => c3.gateOk(c.checks));
    const pool = passing.length ? passing : alive;
    const info = c => ({ n: c.n, failChecks: c.checks.filter(x => x.verdict === 'FAIL').length, findings: c.findings, diffLen: c.st.diff.length });
    const ranked = v4.rankCandidates(pool.map(info));
    let pickN = ranked[0].n, confidence = pool.length === 1 && passing.length === 1 && !v4.actionable(pool[0].findings).length ? 'high' : 'low';
    let reasons = '', judged = false, judgeTf = '', judgeOut = null;
    if (over()) { reasons = `chain token cap reached (${lt.tokens}); best-ranked candidate taken without a judge`; confidence = 'low'; }
    else {
      const blind = alive.filter(c => c.checks.some(x => x.verdict === 'BLIND'));
      const blindNote = blind.length ? `BLIND checks fail on the untouched tree too (candidate(s) ${blind.map(c => c.n).join(', ')}): judge them by the output lines listed; if a BLIND check shows new output you cannot explain, set CONFIDENCE: low.\n\n` : '';
      judgeTf = path.join(v4dir, `${name}.judge.md`);
      fs.writeFileSync(judgeTf, v4.judgeTaskText({ brief, guide, patchLimit: o4.judgePatchMaxLines, maxDiffChars: o4.maxDiffChars, blindNote,
        cands: pool.map(c => ({ n: c.n, checkLine: v4.stateLine(c.checks, []).replace(/ \/ review.*$/, ''), findings: c.findings, notes: c.notes, diff: c.st.diff })) }));
      let jr = null;
      try { jr = await D.runWriter(cfgR, judgeTf, root, agent, { noClaims: true, chain: chainStart, boardRoot: P.root }); } catch (e) { log.push('judge failed: ' + String(e.message).slice(0, 120)); }
      addL(jr);
      const jt = jr && jr.status !== 'ERROR' ? readText(D.paths(judgeTf).out) : '';
      const pj = v4.parseJudge(jt, pool.map(c => c.n));
      if (pj.pick) { pickN = pj.pick; confidence = pj.confidence; reasons = pj.reasons; judged = true; }
      else if (pool.length === 1 && jt) { confidence = pj.rawConfidence === 'high' ? 'high' : 'low'; reasons = pj.reasons; judged = true; }
      else { confidence = 'low'; reasons = `judge gave no usable PICK; best-ranked candidate ${pickN} taken`; }
      log.push(`judge: pick ${pickN} ${confidence}${judged ? '' : ' (fallback)'}`);
      judgeOut = pj;
    }
    const pick = alive.find(c => c.n === pickN);
    let patched = false;
    if (judged && judgeOut.patchText) {
      const pb = D.parseEdits(judgeOut.patchText);
      const nLines = v3.blockLines(pb.blocks, D.lineDelta);
      if (!pb.blocks.length) reasons += ' [patch unreadable, dropped]';
      else if (nLines > o4.judgePatchMaxLines) reasons += ` [patch dropped: ${nLines} lines > ${o4.judgePatchMaxLines}]`;
      else {
        const files = [...new Set(pb.blocks.map(b => b.file))];
        const snap = new Map(files.map(f => { const ab = path.join(pick.S.dir, f); return [f, fs.existsSync(ab) ? fs.readFileSync(ab) : null]; }));
        const beforeSt = pick.st, beforeChecks = pick.checks;
        const ap = v3.tolerantApply(pick.S.dir, pb.blocks, [], meta.allow, D);
        if (!ap.applied.length) reasons += ' [patch did not apply, dropped]';
        else {
          const nst = c3.scratchState(D, pick.S, meta.allow, path.join(pick.S.dir, '.lcv', 'work'));
          const nck = await c3.runChecks(D, P, pick.S, commands);
          if (v4.checksWorse(beforeChecks, nck)) {
            for (const [f, buf] of snap) { const ab = path.join(pick.S.dir, f); if (buf === null) { try { fs.unlinkSync(ab); } catch {} } else fs.writeFileSync(ab, buf); }
            reasons += ' [patch dropped: checks got worse]';
          } else {
            patched = true;
            exchanges.push({ cand: pick.n, round: pick.rounds + 1, source: 'judge', flagged: v4.clip(reasons || 'judge patch', 800), fixDiff: v4.clip(deltaDiff(D, beforeSt, nst, path.join(pick.S.dir, '.lcv', 'work-delta')), 2000),
              before: v4.stateLine(beforeChecks, pick.findings), after: v4.stateLine(nck, pick.findings) });
            pick.st = nst; pick.checks = nck;
          }
        }
      }
    }
    log.push(`judge patch: ${patched ? 'applied' : 'none'}`);

    // ----- Haiku verifier: only on its three triggers -----
    const why = [];
    if (!c3.gateOk(pick.checks)) why.push('no candidate passes the checks');
    if (confidence === 'low') why.push('judge confidence low');
    if (v4.isCareful(meta)) why.push('careful: true');
    const haiku = { called: false, verdict: null, notes: '', rules: [] };
    let verdict = null, st = pick.st, checks = pick.checks, hrounds = 0;
    if (!why.length) {
      verdict = st.files.length && !st.outside.length && c3.gateOk(checks) ? { result: 'PASS', note: `local loop: judge ${confidence}${reasons ? ': ' + v4.clip(reasons, 200) : ''}` } : { result: 'ESCALATE', note: 'WRONG: the picked candidate has no usable change.\nTRIED: local loop.\nSUGGEST: read the diff.' };
    } else {
      haiku.called = true;
      log.push('haiku because: ' + why.join('; '));
      const S = pick.S, work = path.join(S.dir, '.lcv', 'work');
      const skill = D.loadSkill();
      const vprior = [`local loop: ${cands.length} candidate(s), picked ${pick.n}; judge confidence ${confidence}${reasons ? ' (' + v4.clip(reasons, 200) + ')' : ''}`];
      for (const f of v4.actionable(pick.findings).slice(0, 5)) vprior.push(`unresolved local review finding: ${v4.findingText(f)}`);
      let unapplied = pick.unapplied || [];
      let fixRounds = 0;
      const maxHaiku = o3.maxQwenRounds + 2;
      for (let hr = 1; hr <= maxHaiku; hr++) {
        const prompt = v3.verifierPrompt({ skill, brief, round: hr, maxRounds: o3.maxQwenRounds, fixRounds, patchLimit: o3.patchMaxLines, notes: pick.notes, unapplied, diff: st.diff, maxDiffChars: o3.maxDiffChars,
          checks: checks.map(c => ({ command: c.command, verdict: c.verdict, detail: c.detail })), prior: vprior });
        const sigBefore = st.sig, stBefore = st, checksBefore = checks;
        let h = await P.haikuSem.run(() => v3.callVerifier(prompt, { cwd: S.dir, model: o3.model, timeoutSec: o3.timeoutSec, commands, name }));
        if (!h.ok) h = await P.haikuSem.run(() => v3.callVerifier(prompt, { cwd: S.dir, model: o3.model, timeoutSec: o3.timeoutSec, commands, name }));
        hz.calls++; hz.cost += h.cost || 0; hz.turns += h.turns || 0; c3.sumUsage(hz.usage, h.usage); hrounds = hr;
        if (!h.ok) { verdict = { result: 'ESCALATE', note: `WRONG: the Haiku verifier failed twice (${String(h.error).slice(0, 160)}).\nTRIED: ${cands.length} writer candidate(s), local review/judge, ${hr} verifier attempt(s).\nSUGGEST: re-run the wave later or check the picked diff by hand (kept in ${path.basename(p.diff)}).` }; break; }
        const ans = v3.parseVerifierAnswer(h.text);
        haiku.verdict = ans.result; haiku.notes = String(ans.note || '').slice(0, 600);
        for (const r of v4.parseRuleLines(h.text)) if (!haiku.rules.includes(r)) haiku.rules.push(r);
        for (const x of v4.parseHarnessLines(h.text)) import('./improve-ledger.mjs').then(L => L.addSuggestion(path.resolve(import.meta.dirname, '..'), { from: 'checker', agent: 'verifier', target: x.target, kind: x.kind, text: x.text, evidence: 'wave verdict', repo: process.cwd() })).catch(() => {});
        log.push(`verifier r${hr}: ${ans.result}${h.usage ? `, ${h.usage.input + h.usage.cacheRead + h.usage.cacheWrite} in / ${h.usage.output} out, $${(h.cost || 0).toFixed(4)}` : ''}`);
        st = c3.scratchState(D, S, meta.allow, work);
        unapplied = [];
        if (st.sig !== sigBefore || ans.result !== 'FIX') checks = await c3.runChecks(D, P, S, commands);
        const record = (flagged, after) => { if (st.sig !== sigBefore || ans.result === 'FIX') exchanges.push({ cand: pick.n, round: pick.rounds + hr + (patched ? 1 : 0), source: 'haiku', flagged: v4.clip(flagged, 800), fixDiff: v4.clip(deltaDiff(D, stBefore, st, path.join(S.dir, '.lcv', 'work-delta')), 2000), before: v4.stateLine(checksBefore, []), after: v4.stateLine(after, []) }); };
        if (ans.result === 'NONE') { record(ans.note, checks); verdict = { result: 'ESCALATE', note: `WRONG: the verifier gave no RESULT line. Its last words: ${ans.note.replace(/\s+/g, ' ').slice(0, 300)}\nTRIED: ${cands.length} candidate(s), ${hr} verifier round(s).\nSUGGEST: read ${path.basename(p.diff)} (the current best diff) and decide.` }; break; }
        if (ans.result === 'ESCALATE') { record(ans.note, checks); verdict = { result: 'ESCALATE', note: ans.note || 'verifier escalated without a note' }; break; }
        if (ans.result === 'PASS') {
          record(ans.note, checks);
          if (st.outside.length) { verdict = { result: 'ESCALATE', note: `WRONG: the verifier changed files outside the task's allow list: ${st.outside.join(', ')}.\nTRIED: ${cands.length} candidate(s), ${hr} verifier round(s).\nSUGGEST: widen allow or move that change into its own task.` }; break; }
          if (!st.files.length) { verdict = { result: 'ESCALATE', note: `WRONG: the verifier said PASS but nothing changed in the working copy (${ans.note.replace(/\s+/g, ' ').slice(0, 200)}).\nTRIED: ${cands.length} candidate(s), ${hr} verifier round(s).\nSUGGEST: the task may already be done; check by hand.` }; break; }
          if (c3.gateOk(checks)) { verdict = { result: 'PASS', note: ans.note }; break; }
          vprior.push(`round ${hr}: you said PASS but lc's checks fail: ${checks.filter(c => c.verdict !== 'PASS').map(c => c.command + ' ' + c.verdict).join(', ')}`);
          continue;
        }
        if (fixRounds >= o3.maxQwenRounds) { record(ans.fix?.text || ans.note, checks); verdict = { result: 'ESCALATE', note: `WRONG: ${ans.fix?.text || ans.note}\nTRIED: ${cands.length} candidate(s), local review/judge, ${fixRounds} verifier-requested fix round(s); the fix limit (${o3.maxQwenRounds}) is reached.\nSUGGEST: fix it by hand from the diff in ${path.basename(p.diff)}.` }; break; }
        fixRounds++;
        vprior.push(`round ${hr}: you asked the writer to fix: ${(ans.fix?.text || ans.note).replace(/\s+/g, ' ').slice(0, 240)}`);
        const cfgC = candCfg(pick.n);
        const fx = await c3.qwenFix(D, cfgC, P, S, taskFile, `${name}.h${pick.n}`, fixRounds, meta, brief, ans.fix || { text: ans.note, regions: [] }, st.diff, agent, chainStart);
        addL(fx.result);
        log.push(`writer fix (haiku request) ${fixRounds}: ${fx.result?.status || '?'} ${fx.result?.tokens || 0} tok`);
        if (fx.note) vprior.push(`round ${hr}: writer fix result: ${fx.note}`);
        st = c3.scratchState(D, S, meta.allow, work);
        if (!fx.applied) unapplied = fx.unapplied || [];
        checks = await c3.runChecks(D, P, S, commands);
        record(ans.fix?.text || ans.note, checks);
      }
      if (!verdict) verdict = { result: 'ESCALATE', note: `WRONG: still failing after ${maxHaiku} verifier round(s): ${checks.filter(c => c.verdict !== 'PASS').map(c => c.command + ' ' + c.verdict).join(', ') || 'see notes'}.\nTRIED: ${cands.length} candidate(s), local review/judge, ${fixRounds} fix round(s).\nSUGGEST: read ${path.basename(p.diff)}.` };
    }
    // ----- citer: one short local call that records which shown rules the final change followed / violated -----
    if (o4.citer !== false && libMode && retrieved.length && st && st.files.length && !over()) {
      try {
        const ctf = path.join(v4dir, `${name}.citer.md`);
        fs.writeFileSync(ctf, v4.citerTaskText({ brief, diff: st.diff, rules: lessons, maxDiffChars: 16000 }));
        const cr = await D.runWriter(citerConfig(cfg, o3, o4), ctf, root, agent, { noClaims: true, chain: chainStart, boardRoot: P.root });
        addL(cr);
        const pc = cr && cr.status !== 'ERROR' ? v4.parseCiter(readText(D.paths(ctf).out), retrieved) : { ok: false, followed: [], violated: [] };
        citer = { ran: true, ...pc };
        log.push(`citer: ${pc.ok ? `${pc.followed.length} followed, ${pc.violated.length} violated` : 'unusable answer'}`);
      } catch (e) { log.push('citer failed: ' + String(e.message).slice(0, 100)); }
    }
    return finish({ ...verdict, state: st, checks, pick, judge: { pick: pick.n, confidence, reasons: v4.clip(reasons, 600), patched }, haiku, hrounds, why });
  } finally {
    if (!o3.keepScratch) for (const c of cands) if (c.S) v3.removeScratch(c.S);
  }

  // ===== one candidate: writer -> scratch -> checks -> (review -> fix)* =====
  function candCfg(n) { return writerConfigV4(cfg, o3, o4, o4.temperatures[(n - 1) % o4.temperatures.length], libMode); }
  async function runCandidate(n) {
    const c = { n, S: null, st: null, checks: [], findings: [], rounds: 0, notes: '', status: '', error: '', blocked: false, form: 'none', tf: path.join(v4dir, `${name}.c${n}.md`), w: null, unapplied: [], scoutShared: false, promptTokens: 0, cachedTokens: 0 };
    const cfgC = candCfg(n);
    fs.writeFileSync(c.tf, candText);
    let w;
    const ropts = { noClaims: true, chain: chainStart };
    let cfgW = cfgC;
    if (scoutCtl && n === 1) ropts.scout = scoutCtl;
    else if (scoutCtl) {
      const snap = await scoutCtl.p;
      if (snap) { ropts.fork = { messages: snap }; c.scoutShared = true; cfgW = { ...cfgC, explore: { ...cfgC.explore, maxCalls: o4.topUpCalls } }; }
    }
    try { w = await D.runWriter(cfgW, c.tf, root, agent, ropts); } catch (e) { w = { status: 'ERROR', error: String(e.message || e).slice(0, 300) }; }
    if (scoutCtl && n === 1) scoutCtl.resolve(null); // scout ended without a closing call (error): the others run normally
    c.promptTokens = w.promptTokens || 0; c.cachedTokens = w.cachedTokens || 0;
    c.w = w; addL(w); c.status = w.status; c.notes = v4.stripRulesUsed(w.notes || '');
    log.push(`cand ${n} writer ${w.status}: ${w.tokens || 0} tok, ${(w.seconds || 0).toFixed(0)}s, ${w.toolCalls || 0} tool calls, prompt ${c.promptTokens} (cached ${c.cachedTokens})${c.scoutShared ? ', forked from scout' : n === 1 && scoutCtl ? ', scout' : ''}`);
    if (['ERROR', 'CLAIMED'].includes(w.status)) { c.error = w.error || w.status; return c; }
    const final = c3.lastAssistant(D.paths(c.tf).conv);
    let blocks = (w.edits || []).slice(), whole = [], form = blocks.length ? 'search-replace' : 'none';
    if (!blocks.length) { const x = v3.extractEdits(final, D.parseEdits); blocks = x.blocks; whole = x.whole; form = x.form; }
    c.form = form;
    if (!blocks.length && !whole.length) { c.blocked = /BLOCKED:/i.test(w.notes || ''); return c; }
    c.S = v3.makeScratch(root, path.join(P.dir, `c${++P.seq}-${name.replace(/[^\w.-]/g, '_').slice(0, 30)}-k${n}`), o3);
    const ap = v3.tolerantApply(c.S.dir, blocks, whole, meta.allow, D);
    c.unapplied = ap.failed.map(f => ({ file: f.file, error: f.error, text: f.block ? `FILE: ${f.block.file}\n<<<<<<< SEARCH\n${f.block.search.slice(0, 1500)}\n=======\n${f.block.replace.slice(0, 2500)}\n>>>>>>> REPLACE` : '(whole file content not applied)' }));
    log.push(`cand ${n} edits (${form}): ${blocks.length + whole.length} block(s), ${ap.applied.length} file(s) applied, ${c.unapplied.length} not applied`);
    c3.prepareScratch(D, P, c.S, commands, name);
    const work = path.join(c.S.dir, '.lcv', 'work');
    c.st = c3.scratchState(D, c.S, meta.allow, work);
    c.checks = await c3.runChecks(D, P, c.S, commands);
    let pending = null;
    for (let round = 0; ; round++) {
      c.findings = await reviewOf(c, round);
      if (pending) { pending.after = v4.stateLine(c.checks, c.findings); pending = null; }
      const need = !c3.gateOk(c.checks) || v4.actionable(c.findings).length > 0;
      if (!need || tiny || round >= o4.maxRounds || over() || !c.st.files.length) break;
      const req = v4.fixRequest(c.checks, c.findings);
      const source = !c3.gateOk(c.checks) ? 'check' : 'review';
      const before = v4.stateLine(c.checks, c.findings);
      const flagged = [...c.checks.filter(x => x.verdict === 'FAIL').map(x => `check failed: ${x.command}${x.newErrors?.length ? ' (' + x.newErrors[0].slice(0, 120) + ')' : ''}`), ...v4.actionable(c.findings).slice(0, 3).map(v4.findingText)].join('\n');
      const prevSt = c.st;
      const fx = await c3.qwenFix(D, cfgC, P, c.S, taskFile, `${name}.c${n}`, round + 1, meta, brief, req, c.st.diff, agent, chainStart);
      addL(fx.result);
      c.rounds = round + 1;
      log.push(`cand ${n} fix ${round + 1} (${source}): ${fx.result?.status || '?'} ${fx.result?.tokens || 0} tok, ${fx.note || ''}`);
      c.st = c3.scratchState(D, c.S, meta.allow, work);
      c.unapplied = fx.applied ? [] : (fx.unapplied || []);
      const ex = { cand: n, round: round + 1, source, flagged: v4.clip(flagged, 800), fixDiff: v4.clip(deltaDiff(D, prevSt, c.st, path.join(c.S.dir, '.lcv', 'work-delta')), 2000), before, after: before };
      exchanges.push(ex);
      if (c.st.sig === prevSt.sig) break; // the fix changed nothing: nothing new to check or review
      c.checks = await c3.runChecks(D, P, c.S, commands);
      pending = ex;
    }
    return c;
  }
  async function reviewOf(c, round) {
    if (!o4.review || tiny || over() || !c.st.files.length) return [];
    const tf = path.join(v4dir, `${name}.c${c.n}.review${round}.md`);
    fs.writeFileSync(tf, v4.reviewTaskText({ brief, guide, diff: c.st.diff, checks: c.checks, maxDiffChars: o4.maxDiffChars }));
    let r;
    try { r = await D.runWriter(cfgR, tf, c.S.dir, agent, { noClaims: true, chain: chainStart, boardRoot: P.root }); } catch (e) { log.push(`cand ${c.n} review failed: ${String(e.message).slice(0, 100)}`); return []; }
    addL(r);
    if (!r || r.status === 'ERROR') return [];
    const pr = v4.parseFindings(readText(D.paths(tf).out));
    log.push(`cand ${c.n} review ${round}: ${pr.verdict}, ${pr.findings.length} finding(s) (${v4.sevCount(pr.findings, 'high')} high)`);
    return pr.findings;
  }

  // ===== result =====
  async function finish(r) {
    const st = r.state;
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
    { // never PASS over a failing check (Done-when included), whatever judge or verifier said
      const failing = (r.checks || []).filter(c => c.verdict === 'FAIL');
      if (status === 'OK' && failing.length) {
        status = 'ESCALATE';
        note = 'WRONG: check(s) fail: ' + failing.map(c => c.command).join('; ') + '\n' + failing.map(c => c.command + ' ->\n' + String(c.detail || '').slice(-600)).join('\n') + '\nTRIED: ' + cands.length + ' candidate(s); judge/verifier said PASS but the lc checks fail.\nSUGGEST: fix what the check output shows; the diff is kept (lc apply --force applies it as is).';
      }
    }
    if (status === 'OK' && convErr) { status = 'ESCALATE'; note = `WRONG: ${convErr}.\nTRIED: verified, but the final change cannot be staged as edits.\nSUGGEST: apply the diff in ${path.basename(p.diff)} by hand.`; }
    const noteFile = status === 'OK' ? '' : p.diff.replace(/\.diff$/, '.v3note.md');
    if (noteFile) fs.writeFileSync(noteFile, `# ESCALATE: ${name}\n\n${c3.formatNote(note)}\n\nState: current best diff (UNVERIFIED) in ${path.basename(p.diff)} (${files.length} file(s) +${add} -${del}); \`lc apply ${path.basename(taskFile)} --force\` applies it as is.\n`);
    const pick = r.pick || null;
    const w = pick?.w || cands.find(c => c.w)?.w || {};
    if (pick) { // the winner's conversation sits where `lc reply` and the chat archive expect it
      const pw = D.paths(pick.tf);
      try { if (fs.existsSync(pw.conv)) fs.copyFileSync(pw.conv, p.conv); if (fs.existsSync(pw.out)) fs.copyFileSync(pw.out, p.out); } catch {}
    }
    const chk = r.checks || [];
    const roundsTotal = cands.reduce((s, c) => s + c.rounds, 0);
    const hrounds = r.hrounds || 0;
    const res = {
      task: taskFile, root, role: meta.role, allow: meta.allow, agent, status, error: r.error, notes: status === 'OK' ? (note || '').slice(0, 600) : '',
      files: files.map(f => ({ rel: f.rel, existed: f.exists, origSha: v3.sha1(f.origRaw), staged: path.relative(path.dirname(taskFile), path.join(p.work, 'b', f.rel)) })),
      edits, blocks: edits.length, add, del, errors: [], applied: false,
      tokens: lt.tokens, tps: w.tps, seconds: (Date.now() - t0) / 1000, writerSeconds: lt.seconds, toolCalls: w.toolCalls, filesRead: w.filesRead, explore: w.explore, think: w.think, memUsed: w.memUsed,
      ...(status === 'OK' ? {
        checks: { spec: { verdict: 'PASS', findings: [] }, bugs: { verdict: 'PASS', findings: [] } },
        verify: { pass: true, rounds: 1, fixRounds: roundsTotal, focus: commands.length ? 'lc checks (typecheck baseline diff + task checks)' : 'none', results: c3.ckBrief(chk) },
        report: { verdict: 'READY', deterministic: true, reason: `loop v4 ${r.haiku?.called ? 'haiku PASS' : 'judge pick'}, ${commands.length} check(s) green`, for: name + '.md' },
      } : {}),
      v3: { verdict: status === 'OK' ? 'PASS' : 'ESCALATE', note: status === 'OK' ? (note || '').slice(0, 800) : c3.formatNote(note).slice(0, 1500), noteFile: noteFile ? path.relative(path.dirname(taskFile), noteFile) : '', writerCalls: cands.filter(c => c.w).length, writerTokens: lt.tokens, writerSeconds: lt.seconds, fixRounds: roundsTotal,
        verifierRounds: hz.calls, form: pick?.form || 'none', haiku: { calls: hz.calls, turns: hz.turns, cost: +hz.cost.toFixed(5), ...hz.usage }, checks: c3.ckBrief(chk).map(c => `${c.command} ${c.exit === 0 || c.preexisting ? 'ok' : 'FAIL'}`), log, outside: st?.outside || [] },
      v4: { path: pathKind, citer: citer.ran ? { ok: citer.ok, followed: citer.followed.length, violated: citer.violated.length } : null, candidates: cands.length, alive: alive.length, rounds: roundsTotal, judgePicked: r.judge?.pick || 0, judgeConfidence: r.judge?.confidence || '', judgePatched: !!r.judge?.patched, haikuCalls: hz.calls, haikuWhy: r.why || [], localCalls: lt.calls, localTokens: lt.tokens, retrieved, k: K, scoutShared: cands.filter(c => c.scoutShared).length, writerPromptTokens: cands.map(c => c.promptTokens), writerCachedTokens: cands.map(c => c.cachedTokens) },
    };
    D.save(p, res);
    try {
      if (cfg?.improve?.enabled !== false) {
        const L = await import('./improve-ledger.mjs');
        const pc = pick || cands.find(c => c.w); // pick is a candidate (has rounds); cands carry .w
        if (pc && (pc.rounds >= 2 || r.judge?.patched)) {
          const text = pc.rounds >= 2 ? `task ${name}: needed ${pc.rounds} fix rounds` : `task ${name}: judge patched`;
          L.addSuggestion(P.home, { from: 'local', agent: 'local', target: 'prompt:coder', kind: 'accuracy', text, evidence: 'loop v4 finish', repo: root });
        }
        if (status === 'ESCALATE') L.addSuggestion(P.home, { from: 'local', agent: 'local', target: 'prompt:coder', kind: 'friction', text: `task ${name}: ${String(note || 'ESCALATE').split('\n')[0].slice(0, 200)}`, evidence: 'loop v4 finish', repo: root });
      }
    } catch {}
    // episode (DESIGN-V4 section 3) + log row + learning
    let ep = null;
    try {
      if (r.noEpisode) throw new Error('no episode for this outcome');
      const picked = pick ? pick.n : 0;
      const answerText = pick ? c3.lastAnswerText(D.paths(pick.tf).conv) : "";
      const own = pick ? v4.parseRulesUsed(answerText, retrieved) : [];
      const violated = citer.violated.slice();
      const cited = [...new Set([...own, ...citer.followed])].filter(id => !violated.includes(id));
      const citeLine = /RULES USED\s*:/i.test(answerText) || citer.ok; // false: neither the writer nor the citer gave any citation (not "cited nothing")
      const ids = libMode ? retrieved : (Array.isArray(w.memUsed) ? w.memUsed : []);
      const { session, wave } = v4.sessionWave(taskFile, root);
      ep = {
        v: 1, task: name, session, wave, repo: root, t: new Date().toISOString(), brief: v4.clip(body.trim(), 3000), allow: meta.allow, role: meta.role, kind,
        retrieved: ids, cited, violated, citeLine, path: pathKind, candidates: cands.map(c => ({ scoutShared: c.scoutShared, promptTokens: c.promptTokens, cachedTokens: c.cachedTokens, n: c.n, checks: c.st ? v4.checksLabel(pick && c.n === picked ? chk : c.checks) : 'fail', findings: v4.actionable(c.findings).length, rounds: c.rounds, picked: c.n === picked })),
        exchanges, judge: r.judge ? { pick: r.judge.pick, confidence: r.judge.confidence, reasons: r.judge.reasons, patched: r.judge.patched } : { pick: 0, confidence: 'low', reasons: '', patched: false },
        haiku: r.haiku || { called: false, verdict: null, notes: '', rules: [] }, outcome: status === 'OK' ? 'PASS' : 'ESCALATE', finalDiffStat: { add, del, files: files.length }, harm: [],
      };
      const bad = v4.validateEpisode(ep);
      if (bad.length) log.push('episode problems: ' + bad.join('; '));
      const epFile = p.result.replace(/\.result\.json$/, '.episode.json');
      v4.writeAtomic(epFile, ep);
      const lib2 = await P.libP;
      if (lib2 && typeof lib2.learnFromEpisode === 'function') {
        P.learn.push(Promise.resolve().then(() => lib2.learnFromEpisode(root, epFile, cfg)).catch(e => { try { fs.appendFileSync(path.join(P.home, 'state', 'loopv4-log.jsonl'), JSON.stringify({ t: new Date().toISOString(), task: name, learnError: String(e && e.message || e).slice(0, 300) }) + '\n'); } catch {} }));
      }
    } catch (e) { log.push('episode failed: ' + String(e.message).slice(0, 120)); }
    try { fs.appendFileSync(path.join(P.home, 'state', 'loopv4-log.jsonl'), JSON.stringify({ t: new Date().toISOString(), task: name, root, status, seconds: res.seconds, add, del, ...res.v4, hrounds, haikuCost: res.v3.haiku.cost, episode: !!ep }) + '\n'); } catch {}
    return res;
  }
}
