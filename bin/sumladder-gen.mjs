// Section + T1 gist design-intent notes (brief: T2 ladder notes). Prompt/model layer only.
// Everything here is a model call through the injectable `call`; never a fact source, never a store.
// Anchors ({fn:x},{sym:x},{sec:x}) are kept raw in stored notes and expanded only at serve time (sumladder.expandAnchors).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sectionSha, LADDER, fileType, expandAnchors, skeleton } from './sumladder.mjs';
import { verifyNote, verifyGist, capWords } from './sumladder-verify.mjs';
import { splitSentences } from './sumladder-text.mjs';
import { localChat, blobSha, detL0 } from './summaries.mjs';

export const PROMPT_VERSION_T2 = 'l2-v1';

const TEMPLATES = {
  'ts-module': {
    intro: 'Write concise design-intent notes for this TypeScript module.',
    questions: [
      'What is this module for, and what problem does it solve?',
      'What is the design intent, and what decisions and trade-offs were made?',
      'What invariants must hold, and how are they enforced?',
      'How does it connect to the modules around it?',
      'What are the gotchas a reader should watch for?'
    ]
  },
  'react-component': {
    intro: 'Write concise design-intent notes for this React component.',
    questions: [
      'What is this component for, and what does it render?',
      'What is the design intent, and what decisions and trade-offs were made?',
      'What invariants must hold (props, state, effects)?',
      'How does it connect to its parents and children?',
      'What are the gotchas (effects, keys, conditional rendering)?'
    ]
  },
  'app-region': {
    intro: 'Write concise design-intent notes for this application region.',
    questions: [
      'What is this region for, and what experience does it deliver?',
      'What is the design intent, and what decisions and trade-offs were made?',
      'What invariants must hold across the region?',
      'How does it connect to neighbouring regions and screens?',
      'What are the gotchas (state, navigation, data flow)?'
    ]
  },
  'sim-test': {
    intro: 'Write concise design-intent notes for this simulation or test.',
    questions: [
      'What is this simulation or test for, and what does it assert?',
      'What is the design intent, and what decisions and trade-offs were made?',
      'What invariants must hold during the run?',
      'How does it connect to the system under test?',
      'What are the gotchas (timing, determinism, side effects)?'
    ]
  },
  'markdown': {
    intro: 'Write concise design-intent notes for this markdown document.',
    questions: [
      'What is this document for, and what does it explain?',
      'What is the design intent, and what decisions and trade-offs were made?',
      'What invariants or conventions must hold?',
      'How does it connect to the surrounding docs?',
      'What are the gotchas a reader should watch for?'
    ]
  },
  'script': {
    intro: 'Write concise design-intent notes for this script.',
    questions: [
      'What is this script for, and what does it do end to end?',
      'What is the design intent, and what decisions and trade-offs were made?',
      'What invariants must hold (args, outputs, exit codes)?',
      'How does it connect to the tools and data around it?',
      'What are the gotchas (parsing, paths, failure modes)?'
    ]
  },
  'other': {
    intro: 'Write concise design-intent notes for this code section.',
    questions: [
      'What is this section for, and what problem does it solve?',
      'What is the design intent, and what decisions and trade-offs were made?',
      'What invariants must hold?',
      'How does it connect to the surrounding code?',
      'What are the gotchas a reader should watch for?'
    ]
  }
};

const ID_RE = /\bD\d{2,4}\b|\bbrief \d{2,4}\b|\btask \d{2,4}\b/g;
function idsOf(text) {
  return [...String(text).matchAll(ID_RE)].map(m => m[0]);
}

// Comment-looking lines inside the section (design intent often lives there).
function sectionComments(text, start, end) {
  const lines = String(text).split('\n');
  const out = [];
  for (let i = Math.max(1, start) - 1; i < end && i < lines.length; i++) {
    const l = lines[i].trim();
    if (l && /^(\/\/|\/\*|\*|<!--|#|--|;)/.test(l)) out.push(l);
  }
  return out;
}

// Why-sources for a section: recent commit subjects touching its lines, decision ids cited in it, nearby comments.
// `sec.text` is the section's own text; `sec.start`/`sec.end` are 1-based inclusive file lines.
function whySources(root, rel, sec, { git } = {}) {
  const sectionText = String(sec.text || '');
  const g = git || ((args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 27 }).stdout || '');
  const relSlash = String(rel).replace(/[/\\]/g, '/');
  let commits = [];
  try {
    const out = String(g(['log', '-s', '-n', '5', '--format=%s', `-L${sec.start},${sec.end}:${relSlash}`])).trim();
    commits = out.split('\n').map(s => s.trim()).filter(Boolean);
  } catch { /* fall back to plain log */ }
  if (!commits.length) {
    try {
      const out = String(g(['log', '-n', '5', '--format=%s', '--', relSlash])).trim();
      commits = out.split('\n').map(s => s.trim()).filter(Boolean);
    } catch { /* no git history */ }
  }
  commits = commits.slice(0, 5);
  const rawIds = idsOf(sectionText).concat(idsOf(commits.join('\n')));
  const ids = [...new Set(rawIds)].map(id => {
    let heading = '';
    for (const d of [root, path.join(root, 'dev-notes')]) {
      try {
        const lines = fs.readFileSync(path.join(d, 'DECISIONS.md'), 'utf8').split('\n');
        const hit = lines.find(l => l.includes(id));
        if (hit) heading = hit.trim().replace(/\s+/g, ' ').slice(0, 200);
      } catch { /* not found */ }
      if (heading) break;
    }
    return { id, heading };
  });
  const comments = sectionComments(sectionText, 1, sectionText.split('\n').length).slice(0, 8);
  return { commits, ids, comments };
}

function loadFewshot(dir, ftype, n = 2) {
  if (!dir) return [];
  let names = [];
  try {
    const re = new RegExp('^' + ftype.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-.*\\.json$', 'i');
    names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && re.test(e.name)).map(e => e.name).sort();
  } catch { return []; }
  const out = [];
  for (const name of names.slice(0, n)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      out.push({ header: j.header || name, code: j.code || '', notes: j.notes || '' });
    } catch { /* skip unreadable */ }
  }
  return out;
}

// Section lines, 1-based inclusive. Input text may be CRLF.
const sliceLines = (text, sec) => norm(text).split('\n').slice(Math.max(1, sec.start) - 1, sec.end).join('\n');
const norm = s => String(s).replace(/\r\n/g, '\n');

function buildSectionPrompt({ ftype, sec, sectionText, why, fewshot, lessons, useWhy }) {
  const sys = 'You write design-intent notes for a coding agent. Describe WHAT and WHY, never which function. Refer to code ONLY as {fn:name}, {sym:name} or {sec:name} using names from the skeleton. No paths, no other identifiers, no numbers. State only what the code or its comments show; leave out anything you cannot see in this section (no guesses about callers, other files or runtime behaviour); skip a question rather than invent an answer. Say what the section is for and why it exists, in one or two plain sentences, at most 35 words. Skip mechanism details.';
  const tpl = TEMPLATES[ftype] || TEMPLATES.other;
  const user = [tpl.intro, ...tpl.questions.slice(0, 2)];
  if (sec.name) user.push(`Section: ${sec.name}`);
  for (const s of sec.symbols || []) user.push(`${s.exported ? 'export ' : ''}${s.name}`);
  for (const imp of sec.imports || []) user.push(`import ${imp}`);
  for (const ex of fewshot || []) {
    const code = String(ex.code || '').split('\n').slice(0, 60).join('\n');
    user.push(`# ${ex.header || ''}\n${code}\nNotes: ${String(ex.notes || '').slice(0, 400)}`);
  }
  if (lessons) user.push(`Guidance: ${lessons}`);
  const whyText = why && useWhy !== false ? (typeof why === 'string' ? why : JSON.stringify(why)) : '';
  if (whyText) user.push(whyText);
  const capped = String(sectionText).slice(0, 30000);
  user.push('--- section code ---\n' + capped);
  if (String(sectionText).length > 30000) user.push('(section code was truncated to 9000 chars)');
  return [{ role: 'system', content: sys }, { role: 'user', content: user.join('\n\n') }];
}

// ---------- model flow ----------
// One line / one paragraph of model text, whitespace flattened, wrapping quotes and bullets removed; markdown headings and bare label lines dropped.
const flat = t => String(t).replace(/^\s*#{1,6}\s.*$/gm, ' ').replace(/^\s*(?:purpose|design intent|decisions?|invariants?|gotchas?)[^.\n]{0,40}:\s*$/gim, ' ').replace(/\s+/g, ' ').replace(/^["'\s>*-]+|["'\s]+$/g, '').trim();

// Calls the model (await), verifies per sentence, repairs once if sentences are off-target, then drops
// any sentence still dropped or flagged (drop sentence, not whole note). Transport failure throws with .partial.
async function modelPass(call, cfg, msgs, rel, { timeoutS, signal, maxTokens, cap, verifier, unchangedOk = false, what = 'notes' }) {
  const acc = { calls: 0, tokens: 0, ms: 0 };
  const ask = async (m) => {
    const r = await call(cfg, m, { timeoutMs: timeoutS * 1000, maxTokens, signal });
    acc.calls++; acc.tokens += r.tokens || 0; acc.ms += r.ms || 0;
    return flat(r.text);
  };
  try {
    let text = await ask(msgs);
    if (unchangedOk && text === 'UNCHANGED') return { unchanged: true, text: '', acc };
    let v = verifier(text, rel);
    let repaired = false;
    if (v.flagged.length) {
      repaired = true;
      text = await ask([...msgs, { role: 'assistant', content: text || '(empty)' }, { role: 'user', content: `These sentences are off-target and must be rewritten or removed: ${v.flagged.join('; ')}. Keep the rest. Reply with the corrected ${what} only.` }]);
      v = verifier(text, rel);
    }
    const kept = v.sentences.filter(s => !v.dropped.includes(s) && !v.flagged.includes(s));
    return { unchanged: false, text: capWords(kept.join(' '), cap).trim(), dropped: v.dropped.length, flagged: v.flagged.length, repaired, acc };
  } catch (e) {
    const err = new Error('model call failed: ' + (e.message || e));
    err.partial = { calls: acc.calls, tokens: acc.tokens, ms: acc.ms };
    throw err;
  }
}

// Adapt the verify module's contract (object lists, (prose, {sectionText, sk})) to modelPass's (string lists).
const noteVerifier = (sk, sectionText) => (prose) => {
  const v = verifyNote(prose, { sectionText, sk });
  return { sentences: splitSentences(prose), dropped: v.dropped.map(d => d.sentence), flagged: v.flagged.map(f => f.sentence) };
};
const gistVerifier = (code) => (line, rel) => {
  const v = verifyGist(line, code, rel);
  return { sentences: splitSentences(line), dropped: v.dropped, flagged: [] };
};

function sectionRecord(rel, text, sec, r, extra = {}) {
  return {
    path: rel, blobSha: blobSha(text), sha: sec.sha, name: sec.name, level: 1, promptVersion: PROMPT_VERSION_T2, createdAt: new Date().toISOString(),
    notes: r.text, src: r.text ? 'model' : 'det', failed: !r.text,
    verify: { dropped: r.dropped || 0, flagged: r.flagged || 0, repaired: !!r.repaired },
    calls: r.acc.calls, tokens: r.acc.tokens, ms: r.acc.ms, ...extra
  };
}

function whyOf(ctx) {
  if (!ctx.useWhy) return '';
  try { return JSON.stringify(whySources(ctx.root, ctx.rel, { ...ctx.sec, text: sliceLines(ctx.text, ctx.sec) })); } catch { return ''; }
}

async function genSection(cfg, ctx, { call = localChat, timeoutS = 90, signal } = {}) {
  const { rel, text, sec } = ctx;
  const msgs = buildSectionPrompt({ ftype: fileType(rel, text), sec, sectionText: sliceLines(text, sec), why: whyOf(ctx), fewshot: ctx.fewshot, lessons: ctx.lessons, useWhy: ctx.useWhy });
  const r = await modelPass(call, cfg, msgs, rel, { timeoutS, signal, maxTokens: 260, cap: LADDER.noteWords, verifier: noteVerifier(ctx.sk || skeleton(text, rel), sliceLines(text, sec)), what: 'notes' });
  return sectionRecord(rel, text, sec, r);
}

async function refineSection(cfg, ctx, { call = localChat, timeoutS = 90, signal } = {}) {
  const { rel, text, sec, oldNotes = '', sectionDiff = '' } = ctx;
  const msgs = buildSectionPrompt({ ftype: fileType(rel, text), sec, sectionText: sliceLines(text, sec), why: whyOf(ctx), fewshot: ctx.fewshot, lessons: ctx.lessons, useWhy: ctx.useWhy });
  const old = String(oldNotes || '');
  if (old) msgs.push({ role: 'assistant', content: old });
  msgs.push({ role: 'user', content: `Amend the notes below. The section changed as follows:\n${sectionDiff}\nReply with the amended notes only, or the single word UNCHANGED if nothing needs changing.${old ? `\nCurrent notes:\n${old}` : ''}` });
  const r = await modelPass(call, cfg, msgs, rel, { timeoutS, signal, maxTokens: 260, cap: LADDER.noteWords, verifier: noteVerifier(ctx.sk || skeleton(text, rel), sliceLines(text, sec)), unchangedOk: true, what: 'notes' });
  if (r.unchanged) return sectionRecord(rel, text, sec, { text: old, dropped: 0, flagged: 0, repaired: false, acc: r.acc }, { unchanged: true });
  return sectionRecord(rel, text, sec, r);
}

async function genGist(cfg, root, rel, text, { call = localChat, timeoutS = 90, signal } = {}) {
  const sk = skeleton(text, rel);
  const base = { path: rel, blobSha: blobSha(text), level: 0, promptVersion: PROMPT_VERSION_T2, createdAt: new Date().toISOString() };
  const sys = 'You write a one-line design-intent gist for a coding agent. At most 40 words, no names, no paths, no numbers. Plain sentence.';
  const input = `File: ${rel} (${sk.lines} lines, ${sk.ftype})${sk.exports.length ? `\nExports: ${sk.exports.join(', ')}` : ''}\n--- code ---\n${norm(text).slice(0, 9000)}`;
  const msgs = [{ role: 'system', content: sys }, { role: 'user', content: input }];
  const r = await modelPass(call, cfg, msgs, rel, { timeoutS, signal, maxTokens: 40, cap: LADDER.gistWords, verifier: gistVerifier(norm(text)), what: 'gist' });
  const ok = r.text;
  return { ...base, l0: ok || detL0(text, rel), src: ok ? 'model' : 'det', verify: { dropped: r.dropped, flagged: r.flagged, repaired: r.repaired }, calls: r.acc.calls, tokens: r.acc.tokens, ms: r.acc.ms };
}

export { TEMPLATES, loadFewshot, whySources, buildSectionPrompt, genSection, refineSection, genGist };
export { sectionSha, LADDER, fileType, expandAnchors, skeleton };
export { verifyNote, verifyGist, capWords };
export { localChat, blobSha, detL0 };
