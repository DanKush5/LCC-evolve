// sumladder-serve.mjs — ties the ladder together: a section store, a ladder index,
// and the served/update views over the two. Deterministic parts are recomputed from
// disk at serve time; stale prose is never shown for sections; claimed files get
// pointers only. Paths are always derived from the root argument, never cwd.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  sumDir, writeJ, blobSha, readRec, putRec, readIndex, lookup, claimFor,
  DEFAULTS, est, regions, exportsOf,
} from './summaries.mjs';

import {
  LADDER, ladderClass, sectionsOf, skeleton, renderHeader, expandAnchors,
  gistDecision, sectionDecision, churnHeld, staleLabel, sectionSha,
} from './sumladder.mjs';

import {
  genGist, genSection, refineSection, loadFewshot, detL0,
} from './sumladder-gen.mjs';

const norm = s => String(s).replace(/\r\n/g, '\n');
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

const secDir = root => path.join(sumDir(root), 'sec');
const ladderFile = root => path.join(sumDir(root), 'ladder.json');

// ---------- section store: <sumDir>/sec/<sha>.json (atomic writeJ) ----------
export function readSec(root, sha) {
  return readJ(path.join(secDir(root), sha + '.json'), null);
}
export function putSec(root, sha, rec) {
  writeJ(path.join(secDir(root), sha + '.json'), rec);
}

// ---------- ladder index: <sumDir>/ladder.json (own file, never index.json) ----------
export function readLadder(root) {
  return readJ(ladderFile(root), {});
}
export function writeLadder(root, idx) {
  writeJ(ladderFile(root), idx);
}

// ---------- changedLines: multiset of trimmed lines, max(added, removed) ----------
const lineMap = t => {
  const m = new Map();
  for (const l of norm(t).split('\n').map(s => s.trim()).filter(Boolean)) m.set(l, (m.get(l) || 0) + 1);
  return m;
};
export function changedLines(oldText, newText) {
  const old = lineMap(oldText), nw = lineMap(newText);
  let added = 0, removed = 0;
  for (const [l, c] of nw) if ((old.get(l) || 0) < c) added += c - (old.get(l) || 0);
  for (const [l, c] of old) if ((nw.get(l) || 0) < c) removed += c - (nw.get(l) || 0);
  return Math.max(added, removed);
}

function defaultOldTextOf(root, sha) {
  const r = spawnSync('git', ['cat-file', '-p', sha], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 27 });
  return r.status === 0 ? r.stdout : '';
}

// ---------- serveT1: board row (header + gist line) ----------
export function serveT1(root, rel, text, o, { claims = [] } = {}) {
  const sk = skeleton(text, rel);
  const lines = norm(text).split('\n').length;
  const header = renderHeader(sk, { sections: lines >= LADDER.t2MinLines });
  const tier = ladderClass(rel, text).tier;
  if (tier === 'header' || tier === 'none') return [header];

  const cl = claimFor(claims, rel);
  if (cl) return [header, `pointer: claimed by ${cl.agent}`];

  const lk = lookup(root, rel, o, text);
  let gistLine;
  if (lk.state === 'fresh') {
    gistLine = `gist: ${lk.rec.l0}`;
  } else if (lk.state === 'stale') {
    const oldText = (o && o.oldTextOf) ? o.oldTextOf(lk.rec.blobSha) : defaultOldTextOf(root, lk.rec.blobSha);
    const cln = changedLines(oldText, text);
    gistLine = `gist: ${lk.rec.l0} [${staleLabel({ kind: 'gist', sha7: lk.rec.blobSha.slice(0, 7), lines: cln })}]`;
  } else {
    gistLine = 'gist: (none yet)';
  }
  return [header, gistLine];
}

// ---------- serveDetail: per-section view, capped at LADDER.fileCapTok tokens ----------
export function serveDetail(root, rel, text, o, { section, claims = [] } = {}) {
  const tier = ladderClass(rel, text).tier;
  if (tier !== 't2') return `detail skipped: ${rel} is tier ${tier}, not t2`;

  const cl = claimFor(claims, rel);
  const ladder = readLadder(root);
  const srcLines = norm(text).split('\n');
  const sk = skeleton(text, rel);
  const live = sectionsOf(text, rel);
  const want = section ? String(section).replace(/^#+\s?/, '') : null;

  let secList = (ladder[rel] && ladder[rel].sections) ? ladder[rel].sections : [];
  if (want) {
    const hit = secList.find(s => s.name === want);
    if (!hit) return `detail skipped: no section '${want}' in ${rel}`;
    secList = [hit];
  }

  const blocks = secList.map(s => {
    const lv = live.find(x => x.name === s.name);
    const anchor = lv ? `${rel}:${lv.start}-${lv.end}` : rel;
    const rec = readSec(root, s.sha);
    const cur = lv ? srcLines.slice(lv.start - 1, lv.end).join('\n') : '';
    const fresh = !!rec && sectionSha(cur) === s.sha;
    let body;
    if (cl) body = `pointer: claimed by ${cl.agent}`;
    else if (fresh) body = expandAnchors(rec.notes, sk).text;
    else body = staleLabel({ kind: 'sec', anchor });
    return { header: `## ${s.name}  ${anchor}  [${fresh ? 'fresh' : 'stale'}]`, body };
  });

  return capDetail(renderHeader(sk, { sections: true }), blocks, LADDER.fileCapTok);
}

// Drops section bodies from the end until the rendered view fits the token cap.
function capDetail(head, blocks, capTok) {
  const render = bs => [head, ...bs.map(b => b.header + (b.body ? '\n' + b.body : ''))].join('\n\n');
  let shown = blocks, dropped = 0;
  for (let i = shown.length - 1; i >= 0 && est(render(shown)) > capTok; i--) {
    if (shown[i].body) {
      shown = shown.map((b, j) => (j === i ? { ...b, body: '' } : b));
      dropped++;
    }
  }
  let out = render(shown);
  if (dropped) out += `\n\n+${dropped} section bodies hidden: use --detail '#name'`;
  return out;
}

// ---------- updateFile: regen/keep gist + reuse/refine/new sections ----------
export async function updateFile(cfg, root, rel, text, o, { call, oldTextOf, fewshotDir, lessonsOf, section } = {}) {
  const t0 = Date.now();
  const tier = ladderClass(rel, text).tier;
  if (tier !== 't2') return { gist: 'skip', sections: [], calls: [], tokens: 0, ms: Date.now() - t0 };

  const ladder = readLadder(root);
  const entry = ladder[rel] || { blobSha: undefined, gistFrom: undefined, sections: [], refines: {} };
  entry.refines = entry.refines || {};
  const blob = blobSha(text);
  const newNames = exportsOf(text, rel).sort();

  // gist: reuse the stored record for this blob, else regen or keep the previous one
  let gistAction = 'skip';
  if (!readRec(root, blob)) {
    const prevBlob = entry.blobSha;
    const prev = prevBlob ? readRec(root, prevBlob) : null;
    const oldText = prevBlob ? (oldTextOf ? oldTextOf(prevBlob) : defaultOldTextOf(root, prevBlob)) : '';
    const namesChanged = !!(entry.gistFrom && entry.gistFrom.names)
      && JSON.stringify(newNames) !== JSON.stringify(entry.gistFrom.names);
    gistAction = prev
      ? gistDecision({ fileLines: norm(text).split('\n').length, changedLines: changedLines(oldText, text), exportsChanged: namesChanged })
      : 'new';
    if (gistAction === 'keep') {
      putRec(root, rel, { ...prev, blobSha: blob, createdAt: Date.now(), src: rel });
    } else {
      let gist;
      try { gist = (await genGist(cfg, root, rel, text, { call })).l0; } catch { gist = detL0(text, rel); }
      putRec(root, rel, { blobSha: blob, createdAt: Date.now(), src: rel, gist, l0: gist, notes: {} });
      entry.refines = {};
    }
    entry.gistFrom = { names: newNames };
  }

  // sections: reuse stored notes by content sha, else refine the previous version or generate
  const all = sectionsOf(text, rel);
  const secList = section
    ? all.filter(s => s.name === String(section).replace(/^#+\s?/, ''))
    : all;
  const sections = [];
  const calls = [];
  let tokens = 0;
  const srcLines = norm(text).split('\n');
  const sk = skeleton(text, rel);
  for (const s of secList) {
    if (readSec(root, s.sha)) {
      sections.push({ name: s.name, action: 'reuse', ok: true });
      continue;
    }
    const secText = srcLines.slice(s.start - 1, s.end).join('\n');
    const old = (entry.sections || []).find(x => x.name === s.name);
    const prevRec = old && old.sha !== s.sha ? readSec(root, old.sha) : null;
    const prevSrc = prevRec && prevRec.text ? prevRec.text : '';
    const refines = old ? (entry.refines[old.sha] || 0) : 0;
    const cl = changedLines(prevSrc, secText);
    // no previous version of this section: always generate (a small section would otherwise "refine" from nothing)
    const d = prevRec
      ? sectionDecision({ secLines: secText.split('\n').length, changedLines: cl, refines, shaSame: !!(old && old.sha === s.sha) })
      : 'regen';
    const ctx = { rel, text, sec: s, sk, oldNotes: prevRec ? prevRec.notes : '', sectionDiff: `${cl} lines changed` };
    let rec = null;
    try {
      rec = d === 'refine' ? await refineSection(cfg, ctx, { call }) : await genSection(cfg, ctx, { call });
    } catch {
      rec = null;
    }
    const body = rec && String(rec.notes || '').trim() ? rec.notes : detL0(secText, rel);
    tokens += rec && rec.tokens ? rec.tokens : 0;
    putSec(root, s.sha, { blobSha: s.sha, createdAt: Date.now(), src: rel, text: secText, notes: body, l0: body });
    entry.refines[s.sha] = d === 'refine' ? refines + 1 : 1;
    sections.push({ name: s.name, action: prevRec ? d : 'new', ok: true });
  }

  entry.blobSha = blob;
  entry.sections = all.map(s => ({ name: s.name, sha: s.sha }));
  ladder[rel] = entry;
  writeLadder(root, ladder);

  // lessons pass: only when few-shot material and a lessons source are both provided
  if (fewshotDir && lessonsOf && call) {
    const few = loadFewshot(fewshotDir, ftypeOf(rel));
    const lessons = few ? lessonsOf(rel) : null;
    if (lessons) {
      const r = await call(cfg, [{ role: 'user', content: lessons }], { timeoutMs: DEFAULTS.callTimeoutS * 1000 });
      tokens = r && r.tokens ? r.tokens : 0;
      calls.push({ kind: 'lessons', tokens });
    }
  }
  return { gist: gistAction, sections, calls, tokens, ms: Date.now() - t0 };
}

function ftypeOf(rel) {
  const m = /\.([a-z0-9]+)$/.exec(path.basename(String(rel)).toLowerCase());
  return m ? m[1] : 'md';
}

// ---------- ladderStats ----------
export function ladderStats(root) {
  const ladder = readLadder(root);
  let files = 0, sections = 0, noteWords = 0, bytes = 0;
  for (const e of Object.values(ladder)) {
    files++;
    for (const s of (e && e.sections) || []) {
      sections++;
      const rec = readSec(root, s.sha);
      if (!rec || !rec.notes) continue;
      noteWords += String(rec.notes).split(/\s+/).filter(Boolean).length;
      try { bytes += fs.statSync(path.join(secDir(root), s.sha + '.json')).size; } catch { /* missing file */ }
    }
  }
  return { files, sections, noteWords, bytes };
}
