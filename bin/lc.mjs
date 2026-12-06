#!/usr/bin/env node
// lc: local-coder worker CLI. Zero dependencies (Node >= 18).
// The local model never touches the repo: it only returns SEARCH/REPLACE blocks.
// `lc run` stages them as a diff, `lc apply` writes them after the orchestrator verified the diff.
import { serverActivity } from './model-activity.mjs';
import './nowindow.mjs'; // first: hide every child console window on Windows (they stole focus)
import os from 'node:os';
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
const SLOT_CTX = new AsyncLocalStorage(); // { slot, home, opts } of the lc task running in this async chain (KV admission control)
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as coord from './coord.mjs';
import * as park from './park.mjs';
import * as mem from './memory.mjs';
import * as lib from './library.mjs';
import * as libt from './libtools.mjs';
import * as kit from './testkit.mjs';
import * as vmm from '../vm/vm.mjs';
import * as vmb from '../vm/broker-client.mjs';
import * as vmpool from './vmpool.mjs';
import * as lcstats from './stats.mjs';
import * as dledger from './draftledger.mjs';
import * as bt from './browsertools.mjs';
import * as sq from './sumqueue.mjs'; // background summaries (summaries.enabled=false by default)
import * as rt from './redteam.mjs';
import * as qa from './qa.mjs'; // QA cards, findings ledger, lc qa
import * as sg from './suggest.mjs'; // did-you-mean for error messages (read-only lookups)
import * as pw from './power.mjs';
import * as usg from './usage.mjs';
import * as arch from './chatarchive.mjs';
import * as lv2 from './loopv2.mjs';
import * as ws from './waitstate.mjs';
import * as ctx from './ctxkit.mjs';
import * as cmp from './compact.mjs';
import * as v3 from './loopv3.mjs';
import * as c3 from './chainv3.mjs';
import * as c4 from './chainv4.mjs';
import * as c5 from './chainv5.mjs';
import * as v5 from './loopv5.mjs';
import * as v4 from './loopv4.mjs';
import * as x2 from './explore2.mjs';
import * as fleet from './fleet.mjs'; // fleet-hooks: several PCs share model + CPU work (FLEET.md)
import * as fcli from './fleetcli.mjs';
import * as cfgm from './config.mjs'; // layered config (defaults/models/profile/calibration/user.json)
import { lockedMsg } from './configcmd.mjs';

import { calibrationActive } from './calibration-state.mjs';
import { beginWork, localPolicy, savedSettings, serviceStatus, withWork } from './availability.mjs';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- config ----------
export function loadConfig() {
  const cfg = cfgm.resolveConfig({ home: HOME });
  const keyFile = path.resolve(HOME, cfg.apiKeyFile);
  cfg.apiKey = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '';
  cfg.thinkPolicy = String(cfgm.readCatalog(HOME)[cfg.server?.modelId]?.thinkPolicy || ''); // 'off' = this model never thinks (owner rule: the time cost is not worth it); loops and roles cannot turn it on
  cfg.baseUrl = process.env.LC_BASE_URL || `http://${cfg.server.host}:${cfg.server.port}`;
  // LC_CFG='{"cleanFinal":false,"explore":{"dedupe":false}}': per-process overrides (A/B runs of loop knobs); objects merge one level deep
  if (process.env.LC_CFG) { try { for (const [k, v] of Object.entries(JSON.parse(process.env.LC_CFG))) cfg[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(cfg[k] || {}), ...v } : v; } catch {} }
  return cfg;
}

// Vision projector file: server.mmproj (user setting) or the catalogue entry's `mmproj` file in models/.
function visionProjector(cfg) {
  if (cfg.server.mmproj) return path.resolve(HOME, cfg.server.mmproj);
  const e = cfgm.readCatalog(HOME)[cfg.server.modelId];
  return e?.mmproj ? path.join(HOME, 'models', e.mmproj) : '';
}
const vmIsoDir = cfg => path.join(cfg.vm?.vmRoot || '<vm.vmRoot>', 'iso').replace(/\//g, '\\');
// `lc server drain-restart --save`: persist env/parallel/ctx into user.json overrides; refuses locked keys (why + fix).
function saveServerSettings(cfg, c2) {
  const want = { 'server.env': c2.server.env, 'server.parallel': c2.server.parallel, 'server.ctx': c2.server.ctx };
  const same = k => JSON.stringify(cfgm.getKey(cfg, k)) === JSON.stringify(want[k]);
  const locked = Object.keys(want).filter(k => cfg.locked.includes(k) && !same(k));
  if (locked.length) { console.log(locked.map(lockedMsg).join('\n') + '\nNothing was saved.'); return false; }
  const u = cfgm.readUser(HOME);
  for (const [k, v] of Object.entries(want)) if (!same(k)) cfgm.setKey(u, k, v);
  cfgm.writeUser(u, HOME);
  console.log(`settings saved to ${cfgm.paths(HOME).user}`);
  return true;
}
// One non-blocking line when the server settings were never tuned for this GPU/model.
function calibrationHint(cfg) {
  if (cfg.calibrationStatus === 'none' || cfg.calibrationStatus === 'stale') console.log(`not calibrated for this GPU/model (${cfg.calibrationStatus}): run \`lc calibrate\` (10-20 min) or \`lc gui\``);
}
async function lazyModule(name, what) {
  try { return await import(`./${name}.mjs`); }
  catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes(name + '.mjs')) { console.log(`${what} is not installed yet (bin/${name}.mjs is missing); update lc-kit or re-run setup`); return null; } throw e; }
}

// ---------- task files ----------
// A task is markdown with an optional front matter block:
// ---
// role: coder | fixer | tester | reviewer
// allow: src/a.ts, test/**          (files the worker may edit; strongly recommended)
// think: on | off                    (optional override)
// max_tokens: 6000                   (optional override)
// ---
// Body lines `@include path[:start-end]` inline file excerpts, `@diff other-task.md` inlines another task's diff.
export function parseTask(text) {
  const meta = {};
  let body = text.replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(line);
      if (kv) meta[kv[1].toLowerCase()] = kv[2];
    }
    body = body.slice(m[0].length);
  }
  meta.role = (meta.role || 'coder').toLowerCase();
  meta.allow = meta.allow ? meta.allow.split(',').map(s => s.trim()).filter(Boolean) : [];
  return { meta, body };
}

const LANG = { ts: 'ts', tsx: 'tsx', js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', py: 'python', rs: 'rust', go: 'go', java: 'java', cs: 'csharp', cpp: 'cpp', c: 'c', h: 'c', json: 'json', md: 'markdown', css: 'css', html: 'html', sh: 'bash', ps1: 'powershell' };

export function expandBody(body, root, taskDir) {
  const out = [];
  const errors = [];
  for (const line of body.split(/\r?\n/)) {
    const inc = /^@include\s+(\S+?)(?:#(.+?))?(?::(\d+)-(\d+))?\s*$/.exec(line.trim()); // path[#section label][:a-b]
    const dif = /^@diff\s+(\S+)\s*$/.exec(line.trim());
    if (inc) {
      const rel = inc[1].replace(/\\/g, '/');
      const abs = path.resolve(root, rel);
      if (!fs.existsSync(abs)) { let sug = []; try { sug = sg.pathSuggest(buildFileIndex(root), rel); } catch {} errors.push(`@include not found: ${rel}${sug.length ? ` (did you mean ${sug.map(x => '`' + x + '`').join(', ')}?)` : ' (no similar file in the repo; paths are repo-root relative, check with lc ask or rg)'}`); continue; }
      const all = normEol(fs.readFileSync(abs, 'utf8')).split('\n');
      let a = 1, b = all.length;
      if (inc[2]) { // labeled section (// #region <label>: ...), markers included
        const reg = regionsOf(all.join('\n')).find(r => r.name.toLowerCase() === inc[2].trim().toLowerCase());
        if (!reg) { errors.push(`@include: no section '${inc[2].trim()}' in ${rel} (lc sections show ${rel})`); continue; }
        a = reg.start; b = reg.end;
      } else if (inc[3]) { a = Math.max(1, +inc[3]); b = Math.min(all.length, +inc[4]); }
      const lang = LANG[path.extname(rel).slice(1)] || '';
      const range = inc[2] || inc[3] ? ` (lines ${a}-${b} of ${all.length}; excerpt)` : ' (whole file)';
      out.push(`### ${rel}${range}`, '```' + lang, ...all.slice(a - 1, b), '```');
    } else if (dif) {
      const cand = [path.resolve(taskDir, dif[1]), path.resolve(root, dif[1])];
      const t = cand.find(p => fs.existsSync(p.replace(/\.md$/, '') + '.diff'));
      if (!t) { errors.push(`@diff: no diff for ${dif[1]} (run it first)`); continue; }
      out.push('```diff', fs.readFileSync(t.replace(/\.md$/, '') + '.diff', 'utf8').trimEnd(), '```');
    } else out.push(line);
  }
  return { text: out.join('\n'), errors };
}

// ---------- edit blocks ----------
// Models sometimes wrap the edit blocks in JSON instead of the SEARCH/REPLACE text: [{"edits":[{"file","search","replace"}]}],
// {"edits":"FILE: ..."} or a quoted string (jobs w9: 01-irrigation, 04-cancel-partial ended NO_EDITS although the edits
// anchored fine). Convert those to the block format before parsing.
function jsonPrefix(t) {
  const stack = [];
  let inStr = false, esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') { inStr = false; if (!stack.length) return t.slice(0, i + 1); } continue; }
    if (c === '"') inStr = true;
    else if (c === '[') stack.push(']');
    else if (c === '{') stack.push('}');
    else if (c === ']' || c === '}') { stack.pop(); if (!stack.length) return t.slice(0, i + 1); }
  }
  return stack.length && !inStr ? t + stack.reverse().join('') : null; // unbalanced: close the open brackets
}
export function coerceEditAnswer(text) {
  const s = String(text ?? '');
  const t = s.trim();
  if (!/^[\[{"]/.test(t) || /^<{5,9}\s*SEARCH/m.test(s)) return s;
  const head = jsonPrefix(t);
  let j;
  try { j = JSON.parse(head ?? t); } catch { return s; }
  const rest = head && t.startsWith(head) ? t.slice(head.length).trim() : '';
  const out = [];
  const cut = x => String(x).replace(/\r?\n$/, '');
  const walk = (o, file) => {
    if (typeof o === 'string') { if (/<{5,9}\s*SEARCH/.test(o)) out.push(o); return; }
    if (Array.isArray(o)) { o.forEach(x => walk(x, file)); return; }
    if (!o || typeof o !== 'object') return;
    const f = [o.file, o.path, o.filename].find(x => typeof x === 'string') || file;
    if (typeof o.search === 'string' && typeof o.replace === 'string' && f) { out.push(`FILE: ${f}\n<<<<<<< SEARCH\n${cut(o.search)}\n=======\n${cut(o.replace)}\n>>>>>>> REPLACE`); return; }
    for (const [k, v] of Object.entries(o)) if (k !== 'notes') walk(v, f);
    if (typeof o.notes === 'string') out.push('NOTES: ' + o.notes);
  };
  walk(j, null);
  if (!out.length) return s;
  return out.join('\n') + (rest ? '\n' + rest : '');
}

export function parseEdits(text) {
  const lines = normEol(coerceEditAnswer(text)).split('\n');
  const blocks = [];
  const notes = [];
  const errors = [];
  let state = 'out', file = null, sbuf = [], rbuf = [], lastPlain = '';
  for (const line of lines) {
    const t = line.trim();
    if (state === 'out') {
      const fm = /^(?:FILE|File|Path|PATH)\s*:\s*`?([^`]+?)`?$/.exec(t.replace(/^#+\s*/, '').replace(/\*/g, '').trim());
      if (fm) { file = fm[1].trim(); continue; }
      if (/^<{5,9}\s*SEARCH\s*$/.test(t)) {
        if (!file && /^[\w./\\-]+\.\w+$/.test(lastPlain)) file = lastPlain;
        state = 'search'; sbuf = []; continue;
      }
      if (t && !t.startsWith('```')) { lastPlain = t.replace(/^`|`$/g, ''); notes.push(line); }
    } else if (state === 'search') {
      if (/^={5,9}\s*$/.test(t)) { state = 'replace'; rbuf = []; } else sbuf.push(line);
    } else {
      if (/^>{5,9}\s*REPLACE\s*$/.test(t)) {
        if (!file) errors.push(`block ${blocks.length + 1} has no FILE line`);
        else blocks.push({ file, search: sbuf.join('\n'), replace: rbuf.join('\n') });
        state = 'out';
      } else rbuf.push(line);
    }
  }
  if (state !== 'out') errors.push('output ended inside an unterminated edit block (truncated?)');
  const all = notes.join('\n');
  const ni = all.search(/NOTES:/i);
  const noteText = (ni >= 0 ? all.slice(ni + 6) : all).trim();
  return { blocks, notes: noteText.slice(0, 1500), errors };
}

export function normEol(s) { return s.replace(/\r\n/g, '\n'); }
const indentOf = s => /^[ \t]*/.exec(s)[0];

// Apply one SEARCH/REPLACE to content (both \n-normalised). Exact first, then whitespace-tolerant.
export function applyBlock(content, search, replace) {
  if (search.trim() === '') return { ok: false, error: 'empty SEARCH on an existing file' };
  // An exact hit must start at a line start, unless it is a one-line fragment edit (otherwise a
  // less-indented SEARCH could match inside a deeper line and the REPLACE would lose indentation).
  let i = content.indexOf(search);
  const oneLine = !search.includes('\n') && !replace.includes('\n');
  if (i >= 0 && !oneLine && i > 0 && content[i - 1] !== '\n') i = -1;
  if (i >= 0) {
    if (content.indexOf(search, i + 1) >= 0) return { ok: false, error: 'SEARCH matches more than once (add more lines)' };
    return { ok: true, content: content.slice(0, i) + replace + content.slice(i + search.length), method: 'exact' };
  }
  const cl = content.split('\n');
  let sl = search.split('\n');
  let rl = replace.split('\n');
  // Blank lines trimmed from the ends of SEARCH are trimmed from REPLACE too, so the pair stays aligned.
  while (sl.length && sl[0].trim() === '') { sl.shift(); if (rl.length && rl[0].trim() === '') rl.shift(); }
  while (sl.length && sl[sl.length - 1].trim() === '') { sl.pop(); if (rl.length && rl[rl.length - 1].trim() === '') rl.pop(); }
  for (const [cmp, method] of [[s => s.trimEnd(), 'trailing-ws'], [s => s.trim(), 'indent']]) {
    const hits = [];
    for (let k = 0; k + sl.length <= cl.length; k++) {
      let ok = true;
      for (let j = 0; j < sl.length; j++) if (cmp(cl[k + j]) !== cmp(sl[j])) { ok = false; break; }
      if (ok) hits.push(k);
    }
    if (hits.length > 1) return { ok: false, error: 'SEARCH matches more than once (add more lines)' };
    if (hits.length === 1) {
      const k = hits[0];
      let repl = rl;
      if (method === 'indent') {
        const j = sl.findIndex(s => s.trim());
        const from = indentOf(sl[j]), to = indentOf(cl[k + j]);
        repl = rl.map(r => (r.startsWith(from) ? to + r.slice(from.length) : r));
      }
      const next = [...cl.slice(0, k), ...repl, ...cl.slice(k + sl.length)];
      return { ok: true, content: next.join('\n'), method };
    }
  }
  const first = sl.find(s => s.trim());
  const near = first ? cl.map((c, n) => (c.trim() === first.trim() ? n + 1 : 0)).filter(Boolean).slice(0, 5) : [];
  const hint = near.length
    ? ` (its first line occurs at line ${near.join(', ')}; later lines differ). The file actually has there:\n` + cl.slice(near[0] - 1, near[0] - 1 + Math.min(sl.length + 2, 12)).join('\n')
    : ' (first line not in file either)';
  return { ok: false, error: 'SEARCH not found' + hint };
}

function globToRe(g) {
  const s = g.replace(/\\/g, '/').replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*');
  return new RegExp('^' + s + '$', 'i');
}

export function safeRel(root, p, allow) {
  const clean = p.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return { error: `absolute path refused: ${p}` };
  const abs = path.resolve(root, clean);
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..')) return { error: `path escapes the project: ${p}` };
  const top = rel.split('/')[0];
  if (['.git', '.lc', '.lcmem', 'node_modules'].includes(top)) return { error: `protected path refused: ${p}` };
  // "App.tsx#government" allows edits to App.tsx (the region is a coordination name, not part of the path)
  if (allow.length && !allow.some(g => globToRe(String(g).replace(/#[^/]*$/, '')).test(rel))) return { error: `not in allow list: ${rel} (allow: ${allow.join(', ')})` };
  return { rel, abs };
}

const sha = s => crypto.createHash('sha1').update(s).digest('hex');

// Compute new contents for every touched file. Returns per-file state plus per-block errors.
export function planEdits(root, blocks, allow, readFile = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)) {
  const files = new Map();
  const errors = [];
  blocks.forEach((b, n) => {
    const r = safeRel(root, b.file, allow);
    if (r.error) { errors.push({ block: n + 1, file: b.file, error: r.error }); return; }
    if (!files.has(r.rel)) {
      const raw = readFile(r.abs);
      files.set(r.rel, { rel: r.rel, abs: r.abs, exists: raw !== null, origRaw: raw ?? '', orig: normEol(raw ?? '').replace(/^﻿/, ''), cur: null });
    }
    const f = files.get(r.rel);
    const base = f.cur ?? f.orig;
    if (b.search.trim() === '') {
      if (f.exists && f.orig.trim() !== '' && f.cur === null) { errors.push({ block: n + 1, file: r.rel, error: 'empty SEARCH but the file already exists (use a SEARCH anchor)' }); return; }
      f.cur = (f.cur ? f.cur + '\n' : '') + b.replace.replace(/\n?$/, '\n');
      return;
    }
    const res = applyBlock(base, b.search, b.replace);
    if (!res.ok) errors.push({ block: n + 1, file: r.rel, error: res.error });
    else f.cur = res.content;
  });
  // Section scopes: with `allow: App.tsx#tax handlers`, everything outside the named sections must stay identical.
  const scopes = regionScopes(allow), warnings = [];
  for (const f of files.values()) {
    const names = f.cur !== null && scopes[f.rel.toLowerCase()];
    if (!names) continue;
    const before = outsideOf(f.orig, names);
    if (!before.found.length) { warnings.push(`${f.rel}: no section named ${names.join(', ')}; whole-file edits allowed`); continue; }
    const after = outsideOf(f.cur, before.found);
    if (after.found.length !== before.found.length || after.text !== before.text) {
      const a = before.text.split('\n'), b = after.text.split('\n');
      let k = 0; while (k < a.length && a[k] === b[k]) k++;
      errors.push({ block: 0, file: f.rel, error: `edit outside your sections (${before.found.join(', ')}): you may only change lines between those sections' #region and #endregion markers, and must keep the markers. First change outside, near: "${String(b[k] ?? a[k] ?? '').trim().slice(0, 100)}"` });
    }
  }
  return { files: [...files.values()].filter(f => f.cur !== null), errors, warnings };
}

// A corrected answer may be written against the ORIGINAL files (a complete new set) or, as models often do, as a
// delta on top of the worker's previous answer. Use the first form when it applies cleanly, else layer the new
// blocks after the previous ones. Returns { blocks, plan, layered }.
export function planRevision(root, prevBlocks, newBlocks, allow, readFile) {
  const direct = planEdits(root, newBlocks, allow, readFile);
  if (!direct.errors.length || !prevBlocks?.length) return { blocks: newBlocks, plan: direct, layered: false };
  const all = [...prevBlocks, ...newBlocks];
  const layered = planEdits(root, all, allow, readFile);
  if (!layered.errors.length) return { blocks: all, plan: layered, layered: true };
  return { blocks: newBlocks, plan: direct, layered: false };
}

function restoreEol(f, text) {
  const crlf = /\r\n/.test(f.origRaw);
  const bom = f.origRaw.startsWith('﻿');
  return (bom ? '﻿' : '') + (crlf ? text.replace(/\n/g, '\r\n') : text);
}

// ---------- read-only explore tools (scoped to ONE repo) ----------
// Readable universe = files git would list for the repo (tracked + untracked-not-ignored), minus secrets.
// Every path is checked against that index AND resolved with realpath, so junctions/symlinks cannot escape.
const DENY = [/^\.git(\/|$)/, /(^|\/)\.lc(\/|$)/, /(^|\/)\.lcmem(\/|$)/, /(^|\/)node_modules(\/|$)/, /(^|\/)\.env(\.[^/]*)?$/i,
  /(^|\/)(secrets?|credentials?|\.ssh|\.aws|\.gnupg)(\/|$)/i, /\.(pem|key|pfx|p12|crt|cer|keystore|jks|kdbx)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)/i, /(^|\/)\.(npmrc|pypirc|netrc|git-credentials)$/i, /api[-_]?key/i];
export const isDenied = rel => DENY.some(re => re.test(rel));

export function repoRoot(start) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: start, encoding: 'utf8' });
  const top = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : start;
  return fs.realpathSync(path.resolve(top));
}

export function buildFileIndex(root) {
  const files = new Set();
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status === 0) {
    for (const f of r.stdout.split('\0')) if (f) files.add(f.replace(/\\/g, '/'));
  } else {
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (isDenied(p) || files.size > 50000) continue;
        if (e.isDirectory()) walk(path.join(dir, e.name), p);
        else if (e.isFile()) files.add(p);
      }
    };
    walk(root, '');
  }
  // Drop secrets and anything that resolves outside the repo (junctions/symlinks), so not even names leak.
  for (const f of [...files]) {
    let real = '';
    try { real = fs.realpathSync(path.join(root, f)); } catch {}
    if (isDenied(f) || !real.startsWith(root + path.sep)) files.delete(f);
  }
  return files;
}

export function guardRead(root, index, p) {
  const clean = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split('/').includes('..')) return { error: 'refused: only paths inside this repo, relative to its root' };
  if (!index.has(clean)) return { error: `not readable: ${clean} (missing, git-ignored, secret, or outside the repo)` };
  let real;
  try { real = fs.realpathSync(path.join(root, clean)); } catch { return { error: `not readable: ${clean}` }; }
  if (real !== root && !real.startsWith(root + path.sep)) return { error: `refused: ${clean} resolves outside the repo` };
  return { rel: clean, abs: real };
}

// Regex outline for JS/TS/Python-like code: functions, classes, methods, types, exported consts, section comments.
const OUTLINE_RES = [
  /^\s*(export\s+)?(default\s+)?(async\s+)?function\*?\s+[\w$]+/,
  /^\s*(export\s+)?(default\s+)?(abstract\s+)?class\s+[\w$]+/,
  /^\s*(export\s+)?(declare\s+)?(interface|type|enum)\s+[\w$]+/,
  /^\s*(export\s+)?(const|let|var)\s+[\w$]+\s*(:[^=]+)?=\s*(async\s*)?(\([^)]*\)|[\w$]+)\s*(:\s*[^=]+)?=>/,
  /^\s*(export\s+)?(const|let|var)\s+[\w$]+\s*(:[^=]+)?=\s*(async\s+)?function/,
  /^export\s+(const|let|var)\s+[\w$]+/,
  /^\s{2,8}(public\s+|private\s+|protected\s+|static\s+|async\s+|get\s+|set\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b|function\b)[\w$]+\s*\([^)]*\)\s*(:\s*[^{]+)?\{\s*$/,
  /^\s*(async\s+)?def\s+\w+|^\s*class\s+\w+[:(]/,
  /^\s*\/\/\s*(={3,}|-{3,}|#region|region\b|[A-Z][A-Z0-9 &/-]{6,}$)/,
];
// Labeled sections: `// #region name` ... `// #endregion` (also `{/* #region name */}` in JSX), nestable; the
// editor-folding convention, and the names match claim regions (App.tsx#government).
const REGION_RE = x2.REGION_RE; // markers in //, /* */, {/* */}, #, --, <!-- --> comment styles (explore2.mjs)
const ENDREGION_RE = x2.ENDREGION_RE;
export function regionsOf(text) {
  const lines = String(text).split('\n'), out = [], stack = [];
  lines.forEach((l, i) => {
    const m = REGION_RE.exec(l);
    if (m) {
      // `// #region <label>: <short description>` (label = text before the first ':')
      const full = m[1].trim(), k = full.indexOf(':');
      const name = (k > 0 ? full.slice(0, k) : full).trim() || `region@${i + 1}`;
      stack.push({ name, desc: k > 0 ? full.slice(k + 1).trim() : '', start: i + 1, depth: stack.length }); return;
    }
    if (ENDREGION_RE.test(l) && stack.length) { const r = stack.pop(); out.push({ ...r, end: i + 1, lines: i + 2 - r.start }); }
  });
  for (const r of stack) out.push({ ...r, end: lines.length, lines: lines.length + 1 - r.start, unclosed: true });
  return out.sort((a, b) => a.start - b.start);
}
export function findRegion(text, name) {
  const rs = regionsOf(text), n = String(name).trim().toLowerCase();
  return rs.find(r => r.name.toLowerCase() === n) || rs.find(r => r.name.toLowerCase().startsWith(n)) || rs.find(r => r.name.toLowerCase().includes(n)) || null;
}
// What the sectioner should do for a file: none, 'label' (big file without sections), 'split' (oversized sections:
// at least minOversized sections over maxSectionLines, or any one over hugeSectionLines).
export function sectionNeeds(text, o = {}) {
  const maxFile = o.maxFileLines || 1500, maxSec = o.maxSectionLines || 500, huge = o.hugeSectionLines || 1000, minBatch = o.minOversized || 3;
  const n = String(text).split('\n').length;
  if (n <= maxFile) return { need: '', lines: n, oversized: [] };
  const rs = regionsOf(text);
  const covered = rs.filter(r => r.depth === 0).reduce((s, r) => s + r.lines, 0);
  // a section is oversized when it is long and has no sub-sections that break it up
  const oversized = rs.filter(r => r.lines > maxSec && !rs.some(c => c.depth === r.depth + 1 && c.start > r.start && c.end <= r.end && c.lines > 40));
  if (covered < n * 0.6) return { need: 'label', lines: n, covered, oversized };
  if (oversized.length >= minBatch || oversized.some(r => r.lines > huge)) return { need: 'split', lines: n, covered, oversized };
  const undescribed = rs.filter(r => !r.desc).length;
  if (undescribed >= Math.max(3, rs.length * 0.2)) return { need: 'describe', lines: n, covered, oversized, undescribed };
  return { need: '', lines: n, covered, oversized };
}
// Claims on sections resolve to line ranges (cached per file mtime), so nested section claims conflict.
const regionCache = new Map();
coord.setRegionResolver((root, file, name) => {
  const abs = path.join(root, file);
  const st = fs.statSync(abs);
  let c = regionCache.get(abs);
  if (!c || c.mtime !== st.mtimeMs) { c = { mtime: st.mtimeMs, text: normEol(fs.readFileSync(abs, 'utf8')) }; regionCache.set(abs, c); }
  return regionExact(c.text, name);
});
export const sectionList = text => regionsOf(text).map(r => `${'  '.repeat(r.depth + 1)}${r.name}  (lines ${r.start}-${r.end}, ${r.lines} lines)${r.desc ? ': ' + r.desc : ''}`).join('\n');
// Exact (case-insensitive) section lookup, for claims and edit scopes; reading uses the fuzzy findRegion.
export const regionExact = (text, name) => regionsOf(text).find(r => r.name.toLowerCase() === String(name).trim().toLowerCase()) || null;
// The file with the INSIDE of the named sections blanked out (marker lines kept). An edit stays inside its
// sections exactly when this is identical before and after it.
export function outsideOf(text, names) {
  const lines = normEol(text).split('\n');
  const rs = names.map(n => regionExact(text, n)).filter(Boolean).sort((a, b) => a.start - b.start);
  const out = []; let i = 1;
  for (const r of rs) {
    if (r.start < i) continue; // nested inside an earlier one
    while (i <= r.start) out.push(lines[i - 1]), i++;
    out.push(`<<section ${r.name.toLowerCase()}>>`);
    i = r.end; // the #endregion line is kept
  }
  while (i <= lines.length) out.push(lines[i - 1]), i++;
  return { text: out.join('\n'), found: rs.map(r => r.name) };
}
// Region-scoped allow entries per file: { 'app.tsx': ['tax handlers', ...] } (files also allowed whole are left out).
export function regionScopes(allow) {
  const whole = new Set(), scoped = {};
  for (const a of allow || []) {
    const [f, reg] = String(a).replace(/\\/g, '/').split('#');
    if (reg && reg.trim()) (scoped[f.toLowerCase()] ||= []).push(reg.trim()); else whole.add(f.toLowerCase());
  }
  for (const f of whole) delete scoped[f];
  return scoped;
}
export function outlineOf(text, max = 500) {
  const out = [];
  text.split('\n').forEach((l, i) => {
    if (out.length < max && OUTLINE_RES.some(re => re.test(l))) out.push(`${String(i + 1).padStart(6)}: ${l.trim().slice(0, 150)}`);
  });
  if (out.length >= max) out.push(`... (outline capped at ${max} entries)`);
  return out;
}

// The model is trained to make changes by CALLING a tool; with read-only tools only, it loops on read_file.
// A submit tool gives it that path: its argument is the whole answer, and calling it ends the task.
export const SUBMIT_TOOLS = {
  edits: { type: 'function', function: { name: 'submit_edits', description: 'Submit your finished work: ALL your edit blocks (FILE / SEARCH / REPLACE format from the instructions) followed by the NOTES section. This is how you make changes; calling it ends the task.', parameters: { type: 'object', properties: { edits: { type: 'string', description: 'all edit blocks, then NOTES' } }, required: ['edits'] } } },
  review: { type: 'function', function: { name: 'submit_review', description: 'Submit your finished review in the required format (VERDICT, FINDINGS, SUMMARY). Calling it ends the task.', parameters: { type: 'object', properties: { review: { type: 'string', description: 'the complete review text' } }, required: ['review'] } } },
};
export function submittedAnswer(toolCalls) {
  for (const tc of toolCalls || []) {
    const n = tc.function?.name;
    if (n !== 'submit_edits' && n !== 'submit_review') continue;
    let a = {};
    try { a = JSON.parse(tc.function.arguments || '{}'); } catch { a = { edits: String(tc.function.arguments || '') }; }
    const v = a.edits ?? a.review ?? Object.values(a)[0] ?? '';
    return typeof v === 'string' ? v : JSON.stringify(v); // structured edits: parseEdits converts them
  }
  return null;
}

// Searchable section documents of one file (cached by mtime): label, description, top identifiers inside.
const sectionDocCache = new Map();
function sectionDocs(abs, rel, text) {
  let mt = 0; try { mt = fs.statSync(abs).mtimeMs; } catch {}
  const c = sectionDocCache.get(abs);
  if (c && c.mt === mt) return c.docs;
  const lines = text.split('\n');
  const docs = regionsOf(text).map(r => ({ rel, name: r.name, desc: r.desc, start: r.start, end: r.end, ids: x2.topIdentifiers(lines.slice(r.start, r.end - 1).join('\n')) }));
  if (sectionDocCache.size > 3000) sectionDocCache.clear();
  sectionDocCache.set(abs, { mt, docs });
  return docs;
}
export function makeExploreTools(root, index, lim) {
  const st = { calls: 0, chars: 0, read: new Set(), log: [], cov: new ctx.Coverage(), dupes: 0 };
  const defs = [
    { type: 'function', function: { name: 'list_dir', description: 'List files and subfolders of a folder in the repo (path relative to the repo root, "" for the root).', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
    { type: 'function', function: { name: 'read_file', description: `Read lines of a repo file (at most ${lim.maxReadLines} lines per call). Big files are split into labeled sections (see outline): pass section="<name>" to read one section, or start_line/end_line. Use grep first to find the right lines.`, parameters: { type: 'object', properties: { path: { type: 'string' }, section: { type: 'string', description: 'name of a labeled section (// #region name) to read' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'grep', description: 'Search repo files with a regular expression. Returns path:line: text hits.', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path_glob: { type: 'string', description: 'optional, e.g. src/**/*.ts' }, ignore_case: { type: 'boolean' } }, required: ['pattern'] } } },
    { type: 'function', function: { name: 'outline', description: 'Structure of a repo file: line ranges and one-line signatures of its functions, classes, methods, types, exported constants and section comments. Use it before reading big files, then read only the ranges you need.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'find_symbol', description: 'Find where a function, class, method, type or constant is DEFINED (all files): path:lines, kind and signature. Accepts Class.method. Cheaper than grep for definitions.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } },
    { type: 'function', function: { name: 'read_symbol', description: `Read just one function/class/type body of a file (at most ${lim.maxSymbolLines || 200} lines). Accepts Class.method. Cheaper than read_file for code you will change or call.`, parameters: { type: 'object', properties: { path: { type: 'string' }, name: { type: 'string' } }, required: ['path', 'name'] } } },
    { type: 'function', function: { name: 'find_section', description: 'Search the labeled sections of big files (section label + description + identifiers inside) with a plain-words query; returns path#label, line range and description. Then read one with read_file(path, section="<label>").', parameters: { type: 'object', properties: { query: { type: 'string' }, path_glob: { type: 'string', description: 'optional, e.g. src/**/*.ts' } }, required: ['query'] } } },
  ];
  const textOf = abs => { const b = fs.readFileSync(abs); return b.length > 2e6 || b.includes(0) ? null : normEol(b.toString('utf8')); };
  function run(name, a) {
    if (name === 'list_dir') {
      const dir = String(a.path || '').replace(/\\/g, '/').replace(/^\.(\/|$)/, '').replace(/\/+$/, '');
      if (dir.split('/').includes('..') || path.isAbsolute(dir)) return 'refused: only folders inside this repo';
      const pre = dir ? dir + '/' : '';
      const dirs = new Map(), files = [];
      for (const f of index) {
        if (!f.startsWith(pre)) continue;
        const rest = f.slice(pre.length), i = rest.indexOf('/');
        if (i < 0) files.push(rest); else dirs.set(rest.slice(0, i), (dirs.get(rest.slice(0, i)) || 0) + 1);
      }
      if (!dirs.size && !files.length) return `no readable entries under "${dir}"`;
      const out = [...[...dirs].sort().map(([d, n]) => `${d}/  (${n} files)`), ...files.sort()];
      return out.slice(0, 200).join('\n') + (out.length > 200 ? `\n... ${out.length - 200} more` : '');
    }
    if (name === 'read_file') {
      const g = guardRead(root, index, a.path);
      if (g.error) return g.error;
      const text = textOf(g.abs);
      if (text === null) return 'refused: binary or very large file';
      const lines = text.split('\n');
      const big = lim.bigFileLines || 600;
      let secHead = '';
      if (a.section && !(+a.start_line > 0)) {
        const r = findRegion(text, a.section);
        if (!r) return `${g.rel} has no section matching "${a.section}". Sections:\n` + (sectionList(text) || '(none; use outline and line ranges)');
        a.start_line = r.start; if (!(+a.end_line > 0)) a.end_line = r.end;
        const subs = regionsOf(text).filter(c => c.depth === r.depth + 1 && c.start > r.start && c.end <= r.end);
        const subList = subs.map(c => `  ${c.name}  (lines ${c.start}-${c.end}, ${c.lines} lines)${c.desc ? ': ' + c.desc : ''}`).join('\n');
        if (subs.length && r.end - r.start + 1 > Math.min(lim.maxReadLines, lim.bigReadLines || 200)) return `Section "${r.name}" (lines ${r.start}-${r.end})${r.desc ? ': ' + r.desc : ''}\nIt is big; read one of its sub-sections:\n${subList}`;
        secHead = `Section "${r.name}"${r.desc ? ': ' + r.desc : ''}${subs.length ? '\nSub-sections:\n' + subList : ''}\n`;
      }
      // Big file without a range: reading it from line 1 burns the budget (and every later round re-sends it).
      // Return its sections/outline instead, so the next call reads only the part that matters.
      if (lines.length > big && !(+a.start_line > 0)) {
        st.read.add(g.rel);
        const secs = sectionList(text);
        return `${g.rel} has ${lines.length} lines: too big to read from the top. ${secs ? 'This is its SECTION INDEX (label: what the section does). Pick the section(s) your task needs from the descriptions, then read ONE section at a time with read_file(path, section="<label>"). Sections:\n' + secs + '\n\nOutline (for line ranges):\n' : 'Its outline is below; call read_file again with start_line/end_line (at most ' + (lim.bigReadLines || 200) + ' lines) for the part you need, or grep for a name first.\n'}` + outlineOf(text, secs ? 120 : 250).join('\n');
      }
      let s = Math.max(1, +a.start_line || 1);
      const maxN = lines.length > big ? Math.min(lim.maxReadLines, lim.bigReadLines || 200) : lim.maxReadLines;
      let e = Math.min(lines.length, +a.end_line || s + maxN - 1, s + maxN - 1);
      // No range on a file longer than the default window: first N lines + a structure hint (v2: smaller default reads)
      const dw = lim.defaultReadLines ?? 120;
      const windowed = dw > 0 && lines.length > dw && !(+a.start_line > 0) && !(+a.end_line > 0) && !a.section;
      if (windowed) e = Math.min(e, dw);
      st.read.add(g.rel);
      // Overlap-aware repeat refusal (loop tuner 2026-11-10: the same range was read 2-3 times per task and every copy stays in the context)
      let note = '';
      if (lim.dedupe !== false && !st.bypass) {
        const gap = st.cov.firstGap(g.rel, s, e);
        if (!gap) { st.dedup = true; return `${g.rel} lines ${s}-${e} were already read earlier in this conversation: use that text (it is above). Do not re-read it; write your answer when you have what you need.`; }
        if (gap[0] !== s || gap[1] !== e) { note = `(part of your requested range was already read above; only the new lines ${gap[0]}-${gap[1]} follow)\n`; s = gap[0]; e = gap[1]; }
        st.cov.add(g.rel, s, e);
      }
      let hint = '';
      if (windowed && e < lines.length) {
        const ol = (x2.outlineSigs(text, g.rel, 60) || outlineOf(text, 60)).filter(x => !/^\.\.\./.test(x)).slice(0, 40).map(x => x.trim().slice(0, 110)).join('\n');
        hint = `\n[showing the first ${e} of ${lines.length} lines. Structure:\n${ol}\nRead more with read_symbol, find_section or read_file(path, start_line, end_line).]`;
      }
      return secHead + note + `${g.rel} lines ${s}-${e} of ${lines.length}:\n` + lines.slice(s - 1, e).join('\n') + hint;
    }
    if (name === 'grep') {
      let re;
      try { re = new RegExp(String(a.pattern), a.ignore_case ? 'i' : ''); } catch { re = new RegExp(String(a.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), a.ignore_case ? 'i' : ''); }
      const gl = a.path_glob ? globToRe(String(a.path_glob)) : null;
      const hits = [];
      for (const f of [...index].sort()) {
        if (gl && !gl.test(f)) continue;
        if (!gl && /\.before-|\.bak|\.orig$/.test(f)) continue; // stale backup copies only produce duplicate hits that send the worker down dead ends
        const g = guardRead(root, index, f);
        if (g.error) continue;
        const text = textOf(g.abs);
        if (text === null) continue;
        text.split('\n').forEach((l, n) => { if (hits.length < lim.maxGrepHits && re.test(l)) hits.push(`${f}:${n + 1}: ${l.trim().slice(0, 200)}`); });
        if (hits.length >= lim.maxGrepHits) break;
      }
      return hits.length ? hits.join('\n') + (hits.length >= lim.maxGrepHits ? '\n(more hits not shown; narrow the pattern or path_glob)' : '') : 'no matches';
    }
    if (name === 'outline') {
      const g = guardRead(root, index, a.path);
      if (g.error) return g.error;
      const text = textOf(g.abs);
      if (text === null) return 'refused: binary or very large file';
      const secs = sectionList(text);
      const sigs = x2.outlineSigs(text, g.rel);
      return `${g.rel} (${text.split('\n').length} lines)\n` + (secs ? `Sections (read one with read_file(path, section="<name>")):\n${secs}\n\nOutline:\n` : '') + (sigs || outlineOf(text)).join('\n');
    }
    if (name === 'find_symbol') {
      const nm = String(a.name || '').trim();
      if (!nm) return 'give a symbol name';
      const files = [...index].sort().map(f => ({ rel: f, abs: path.join(root, f), text: () => { const g = guardRead(root, index, f); return g.error ? null : textOf(g.abs); } }));
      const r = x2.findSymbol(files, nm, { max: lim.maxSymbolHits || 30 });
      return r.hits.length ? r.hits.map(x2.formatSymbolHit).join('\n') + (r.total > r.hits.length ? `\n(${r.total - r.hits.length} more; qualify the name)` : '') : `no definition named "${nm}" found (try grep for usages, or a shorter name)`;
    }
    if (name === 'read_symbol') {
      const g = guardRead(root, index, a.path);
      if (g.error) return g.error;
      const text = textOf(g.abs);
      if (text === null) return 'refused: binary or very large file';
      const syms = x2.symbolsCached(g.abs, g.rel, text);
      if (!syms.length) return `no symbols could be parsed in ${g.rel} (unknown language or no declarations); use read_file with a line range or grep`;
      const ms = x2.matchSymbols(syms, a.name);
      if (!ms.length) return `no symbol "${a.name}" in ${g.rel}. Symbols: ` + syms.filter(x => x.kind !== 'section').slice(0, 60).map(x => x.name).join(', ');
      const m = ms[0], lines = text.split('\n'), cap = lim.maxSymbolLines || 200;
      const e = Math.min(m.end, m.line + cap - 1);
      st.read.add(g.rel); st.cov.add(g.rel, m.line, e);
      const more = ms.length > 1 ? `\n[also matches: ${ms.slice(1, 6).map(x => `${x.parent ? x.parent + '.' : ''}${x.name} (line ${x.line})`).join(', ')}; qualify as Class.name to choose]` : '';
      const cut = e < m.end ? `\n[symbol continues to line ${m.end}: read_file(path, start_line=${e + 1}, end_line=${Math.min(m.end, e + cap)})]` : '';
      return `${g.rel} lines ${m.line}-${e} of ${lines.length}:\n` + lines.slice(m.line - 1, e).join('\n') + cut + more;
    }
    if (name === 'find_section') {
      const gl = a.path_glob ? globToRe(String(a.path_glob)) : null;
      const secs = [];
      for (const f of [...index].sort()) {
        if (gl && !gl.test(f)) continue;
        const g = guardRead(root, index, f);
        if (g.error) continue;
        const text = textOf(g.abs);
        if (text === null || !text.includes('#region')) continue;
        secs.push(...sectionDocs(g.abs, f, text));
      }
      if (!secs.length) return 'no labeled sections in the repo' + (gl ? ' matching that glob' : '') + ' (files get sections once they are big); use find_symbol or grep';
      const r = x2.rankSections(secs, a.query, { top: lim.maxSectionHits || 8 });
      return r.length ? r.map(x2.formatSectionHit).join('\n') + '\n(open one with read_file(path, section="<label>"))' : `no section matches "${a.query}"; try other words, find_symbol, or grep`;
    }
    return `unknown tool ${name}`;
  }
  return {
    defs, state: st,
    // Compaction removed these files' read results from the history: allow reading them again (repeat/overlap refusals off).
    forget(rels, greps) {
      for (const r of rels) { st.cov.forget(r); for (const k of [...(st.seen || [])]) if (k.startsWith('read_file') && (k.includes(JSON.stringify(r)) || k.toLowerCase().includes(JSON.stringify(r.toLowerCase())))) st.seen.delete(k); }
      if (greps) for (const k of [...(st.seen || [])]) if (k.startsWith('grep')) st.seen.delete(k);
    },
    // Out-of-budget read for the final answer: read_file/grep/outline only, at most 120 lines / 8000 chars.
    grace(name, rawArgs) {
      if (!['read_file', 'read_symbol', 'grep', 'outline'].includes(name)) return null;
      let a = {};
      try { a = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {}); } catch { return null; }
      if (name === 'read_file' && +a.start_line > 0) a.end_line = Math.min(+a.end_line || +a.start_line + 119, +a.start_line + 119);
      let out;
      st.bypass = true;
      try { out = run(name, a); } catch (e) { return null; } finally { st.bypass = false; }
      out = out.slice(0, 8000);
      st.log.push({ tool: name, args: a, result: '(grace) ' + out.split('\n')[0].slice(0, 150), chars: out.length });
      return out;
    },
    call(name, rawArgs) {
      st.calls++;
      if (st.calls > lim.maxCalls || st.chars > lim.maxChars) return 'EXPLORE BUDGET EXHAUSTED. Stop calling tools and write your answer now from what you have read.';
      let a = {};
      try { a = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {}); } catch { return 'invalid JSON arguments'; }
      const key = name + JSON.stringify(a);
      st.seen = st.seen || new Set();
      if (st.seen.has(key)) {
        st.log.push({ tool: name, args: a, result: '(repeat refused)', chars: 0 });
        return 'You already made this exact call; the result has not changed. Use what you have and write your final answer now.';
      }
      st.seen.add(key);
      let out;
      st.dedup = false;
      try { out = run(name, a); } catch (e) { out = `tool error: ${e.message}`; }
      if (st.dedup) { if (++st.dupes <= 6) st.calls--; st.log.push({ tool: name, args: a, result: '(overlap refused)', chars: 0 }); return out; }
      out = out.slice(0, lim.maxChars - st.chars);
      st.chars += out.length;
      st.log.push({ tool: name, args: a, result: out.split('\n')[0].slice(0, 160), chars: out.length });
      // Budget note on every result: a small model plans its reads when it sees the count (loop tuner 2026-11-10)
      if (lim.budgetNote !== false) {
        const left = lim.maxCalls - st.calls;
        out += left > 0 ? `\n[explore: ${st.calls}/${lim.maxCalls} calls used${left <= Math.ceil(lim.maxCalls * 0.4) ? `; ${left} left. Stop reading soon and write your edit blocks` : ''}]` : '\n[explore: budget used up; write your edit blocks now]';
      }
      return out;
    },
  };
}

// Thinking: explicit `think: on|off` in the task wins; `auto` (role default) decides from the brief.
const HARD_WORDS = /\b(algorithm|edge cases?|race|concurren\w*|async|recursi\w*|pars(e|er|ing)|state machine|performance|optimi[sz]\w*|refactor\w*|bug|fix\w*|invariant|probabilit\w*|balanc\w*|geometr\w*|matrix|cache|migrat\w*|security|validat\w*)\b/i;
export function decideThink(meta, roleCfg, brief) {
  if (meta.think === 'on' || meta.think === 'off') return { think: meta.think === 'on', why: 'set by task' };
  if (roleCfg.think !== 'auto') return { think: !!roleCfg.think, why: 'role default' };
  if (meta.explore === 'on') return { think: true, why: 'auto: explore task' };
  const plain = brief.replace(/^@\w+.*$/gm, '');
  if (plain.length > 2200) return { think: true, why: 'auto: long brief' };
  const m = HARD_WORDS.exec(plain);
  if (m) return { think: true, why: `auto: "${m[0]}"` };
  return { think: false, why: 'auto: simple task' };
}

// Tool calls the model wrote as TEXT instead of structured calls (XML style or JSON), so they still run.
export function textToolCalls(content) {
  const out = [];
  const s = String(content || '');
  for (const m of s.matchAll(/<tool_call>\s*<function=([\w-]+)>([\s\S]*?)<\/function>\s*<\/tool_call>/g)) {
    const args = {};
    for (const p of m[2].matchAll(/<parameter=([\w-]+)>\s*([\s\S]*?)\s*<\/parameter>/g)) args[p[1]] = /^-?\d+$/.test(p[2]) ? +p[2] : p[2];
    out.push({ id: 'txt' + out.length, type: 'function', function: { name: m[1], arguments: JSON.stringify(args) } });
  }
  for (const m of s.matchAll(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g)) {
    try { const j = JSON.parse(m[1]); if (j.name) out.push({ id: 'txt' + out.length, type: 'function', function: { name: j.name, arguments: JSON.stringify(j.arguments || {}) } }); } catch {}
  }
  return out;
}

// ---------- model call ----------
// Plain node:http POST. Node's fetch (undici) aborts any response whose headers take > 300 s, and a long
// non-streamed generation sends its headers only at the end, so fetch silently dropped long tasks.
// Here the only limit is requestTimeoutSec.
// Connection-level failures (server restarting for a memory recycle, transient socket errors) and 503 (loading)
// are retried with backoff for up to ~3 min; real errors (HTTP 4xx/500, timeouts) are not.
const TRANSIENT_NET = /ECONNREFUSED|ECONNRESET|EACCES|EPIPE|EADDRINUSE|ENOBUFS|socket hang up|HTTP 503/;
export const CTX_OVERFLOW = /context size has been exceeded|exceeds the available context|failed to find (a )?free space in the KV cache/i;
async function postJson(cfg, route, body) {
  // fleet-hooks: route to the least-loaded model PC; a dropped request is re-sent to another one
  if (fleet.enabled(cfg)) return fleet.post(cfg, HOME, body, c => postJsonOnce(c, route, body), { slot: SLOT_CTX.getStore()?.slot });
  const request = () => postLocal(cfg, route, body);
  if (SLOT_CTX.getStore()?.usageLease) return request();
  return withWork(HOME, localPolicy(cfg, HOME), request);
}
async function postLocal(cfg, route, body) {
  const maint = path.join(HOME, 'state', 'maintenance.json');
  for (let i = 0, waited = 0; ; i++) {
    try { return await postJsonOnce(cfg, route, body); } catch (e) {
      const msg = String(e?.code || '') + ' ' + String(e?.message || e);
      if (!TRANSIENT_NET.test(msg) || waited > (fs.existsSync(maint) ? 1200e3 : 180e3)) throw e;
      const ms = fs.existsSync(maint) ? 10e3 : Math.min(30e3, 2000 * 2 ** Math.min(i, 4));
      await new Promise(r => setTimeout(r, ms)); waited += ms;
    }
  }
}
async function postJsonOnce(cfg, route, body) {
  const u = new URL(cfg.baseUrl + route);
  const http = await import(u.protocol === 'https:' ? 'node:https' : 'node:http');
  const tls = cfg.apiKey?.ca ? { ca:cfg.apiKey.ca, servername:'lc-fleet' } : {};
  const token = cfg.apiKey?.token ?? cfg.apiKey;
  const data = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ ...tls, hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': data.length, ...(cfg.fleetMinuteLimit ? { 'x-lc-active-minutes': cfg.fleetMinuteLimit } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('bad JSON from server: ' + text.slice(0, 200))); }
      });
      res.on('error', reject);
    });
    req.setTimeout(cfg.requestTimeoutSec * 1000, () => req.destroy(new Error(`no answer within ${cfg.requestTimeoutSec}s`)));
    req.on('error', reject);
    req.end(data);
  });
}

async function chat(cfg, messages, roleCfg, meta, tools) {
  const body = {
    model: 'local', messages,
    temperature: roleCfg.temperature, top_p: roleCfg.top_p, top_k: roleCfg.top_k,
    max_tokens: +(meta.max_tokens || roleCfg.max_tokens),
    chat_template_kwargs: { enable_thinking: !!meta._think },
    ...(tools ? { tools, tool_choice: 'auto' } : {}),
  };
  let lastErr, overflowWait = 0;
  const sc = SLOT_CTX.getStore();
  // KV admission control: hold this request while the shared pool is nearly full (never the longest-running task).
  if (sc?.opts?.admit) { try { await coord.poolGate(HOME, sc.slot, Math.round(JSON.stringify(messages).length / 3.2) + 3000, sc.opts.admit, { maxAgeMs: sc.opts.maxAgeMs, onWait: w => console.log(`  KV pool nearly full (~${Math.round(w.used / 1000)}k of ${Math.round(sc.opts.admit.hard / 1000)}k tokens): waiting for room before the next request`) }); } catch {} }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let j;
      // "Context size has been exceeded" with a shared (--kv-unified) KV pool usually means OTHER tasks filled the
      // pool, not that this prompt is too big: wait for room and resend (2026-11-09: waves of 8-9 explore tasks
      // failed together and leads re-ran them unchanged). A prompt that is itself too big fails with a split hint.
      for (;;) {
        try { j = await postJson(cfg, '/v1/chat/completions', body); break; } catch (e) {
          if (!CTX_OVERFLOW.test(String(e?.message || e))) throw e;
          const est = Math.round(JSON.stringify(messages).length / 3.2) + body.max_tokens;
          const own = est > (cfg.ctxPerTaskMax || 120000);
          if (own || overflowWait >= (cfg.ctxOverflowWaitSec || 900) * 1000)
            throw new Error(`CONTEXT-OVERFLOW (~${Math.round(est / 1000)}k tokens in this request${own ? ', too big on its own' : `, still no room after ${Math.round(overflowWait / 60000)} min`}): split the task or shrink its @includes / explore scope; do not re-run it unchanged. Server: ${String(e.message).slice(0, 120)}`);
          await new Promise(r => setTimeout(r, 30e3)); overflowWait += 30e3;
        }
      }
      const ch = j.choices[0];
      if (sc?.slot) coord.setSlotCtx(HOME, sc.slot, (j.usage?.prompt_tokens ?? 0) + (j.usage?.completion_tokens ?? 0)).catch(() => {});
      return {
        content: ch.message.content || '', reasoning: ch.message.reasoning_content || '', toolCalls: ch.message.tool_calls || [],
        finish: ch.finish_reason, tokens: j.usage?.completion_tokens ?? 0, promptTokens: j.usage?.prompt_tokens ?? 0,
        tps: j.timings?.predicted_per_second ?? 0, cachedTokens: j.timings?.cache_n ?? 0,
      };
    } catch (e) { lastErr = e; if (/^CONTEXT-OVERFLOW/.test(e.message)) break; }
  }
  throw lastErr;
}

// ---------- run ----------
function paths(taskFile) {
  const base = taskFile.replace(/\.md$/i, '');
  return { out: base + '.out.md', result: base + '.result.json', diff: base + '.diff', work: base + '.work', conv: base + '.conv.json' };
}

function makeDiff(work, files) {
  fs.rmSync(work, { recursive: true, force: true });
  let all = '';
  for (const f of files) {
    const a = path.join(work, 'a', f.rel), b = path.join(work, 'b', f.rel);
    fs.mkdirSync(path.dirname(a), { recursive: true }); fs.mkdirSync(path.dirname(b), { recursive: true });
    fs.writeFileSync(a, f.orig); fs.writeFileSync(b, f.cur);
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-prefix', '-U3', `a/${f.rel}`, `b/${f.rel}`], { cwd: work, encoding: 'utf8' });
    let d = r.stdout || '';
    if (!d && r.error) d = `--- a/${f.rel}\n+++ b/${f.rel}\n(git not available: ${f.orig.split('\n').length} -> ${f.cur.split('\n').length} lines)\n`;
    if (!f.exists) d = d.replace(`--- a/${f.rel}`, '--- /dev/null');
    all += d;
  }
  return all;
}

function diffStat(diff) {
  let add = 0, del = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) add++;
    else if (l.startsWith('-') && !l.startsWith('---')) del++;
  }
  return { add, del };
}

const kvAdmit = cfg => { const k = cfg.coordination?.kvAdmission || {}; if (k.enabled === false || !cfg.server?.ctx) return undefined; const pool = +cfg.server.ctx; return { budget: Math.round(pool * (k.poolPct ?? 0.85)), hard: Math.round(pool * (k.hardPct ?? 0.95)), reserve: k.reserveTokens ?? 20000 }; };
const availability = cfg => serviceStatus(HOME, localPolicy(cfg, HOME));
const coordOpts = cfg => fleet.wrapOpts(cfg, HOME, { admissionHold: () => {
  if (fleet.enabled(cfg)) return null;
  const a = availability(cfg);
  return a.phase === 'open' ? null : a;
}, admit: kvAdmit(cfg), cap: cfg.coordination?.maxActiveTasks ?? 10, share: cfg.coordination?.maxPerAgentWhenBusy ?? 4, noTaskWarnMin: cfg.coordination?.noTaskWarnMin ?? 5, claimTtlMin: cfg.coordination?.claimTtlMin ?? 45, maxAgeMs: 12 * 3600 * 1000 },
  () => ({ queued: coord.queueState(HOME, 12 * 3600 * 1000).entries.filter(e => e.state === 'queued').length,
    startLocal: cfg.autoStart === false || coord.readDrain(HOME) ? null : () => startServer(cfg, true) })); // fleet-hooks: cap/KV budget = sum over PCs that are up

// ---------- adaptive VM pool (bin/vmpool.mjs): browser cards say "vm: pool" ----------
const isPoolReq = meta => String(meta?.vm || '').toLowerCase() === 'pool';
function poolDeps(cfg) {
  const o = () => coordOpts(cfg);
  return { withLock: coord.withLock, cfg, broker: { status: () => vmb.status(), op: x => vmb.op(x, 1200e3) },
    entries: () => coord.queueState(HOME, o().maxAgeMs).entries,
    llmFree: () => o().cap - coord.queueState(HOME, o().maxAgeMs).entries.filter(e => e.state === 'running').length,
    waitReady: n => vmReady(n),
    // create -> browser-prep for the waiting ticket's repo (a child lc process: prep takes minutes and must not block this one)
    prep: (name, key, ticket) => new Promise(resolve => {
      if (!ticket?.root) return resolve({ ok: false, err: 'no repo known for the waiting ticket' });
      const l = vmm.readLeases(HOME); l[name] = { agent: 'pool', since: new Date().toISOString() }; vmm.writeLeases(HOME, l);
      const c = spawn(process.execPath, [fileURLToPath(import.meta.url), 'vm', 'browser-prep', name.replace(/^lc-/, ''), '--repo', ticket.root], { windowsHide: true, env: { ...process.env, LC_AGENT: 'pool' } });
      let out = ''; c.stdout.on('data', d => { out = (out + d).slice(-600); }); c.stderr.on('data', d => { out = (out + d).slice(-600); });
      c.on('close', code => resolve({ ok: code === 0, err: out.trim().split(/\r?\n/).slice(-2).join(' ') }));
      c.on('error', e => resolve({ ok: false, err: e.message }));
    }) };
}
let POOL_TICKING = false;
// Fire-and-forget: never blocks the caller (the open step can take minutes) and never overlaps itself in this process.
function poolKick(cfg) {
  if (POOL_TICKING || cfg.vmPool?.enabled === false || !vmb.installed()) return;
  POOL_TICKING = true;
  vmpool.tick(HOME, poolDeps(cfg)).catch(() => {}).finally(() => { POOL_TICKING = false; });
}

// allow globs -> claim paths: `test/**` and `src/*.ts` claim their folder, plain paths claim the file.
export function allowToClaims(allow) {
  return allow.map(a => {
    const g = a.replace(/\\/g, '/');
    const i = g.search(/[*?[]/);
    if (i < 0) return g;
    const dir = g.slice(0, i).replace(/[^/]*$/, '');
    if (!dir) throw new Error(`allow pattern too broad to claim safely: ${a} (start it with a folder)`);
    return dir;
  });
}

// Claim paths for APPLY: each edited file keeps the #region(s) the task was allowed to touch (allow: App.tsx#x), so two
// agents can apply to different regions of one file. Files without a region in allow claim the whole file.
export function applyClaims(rels, allow) {
  const out = [];
  const norm = a => String(a).replace(/\\/g, '/');
  for (const rel of rels) {
    const regs = (allow || []).map(norm).filter(a => a.includes('#') && a.split('#')[0].trim().toLowerCase() === rel.toLowerCase());
    const whole = (allow || []).some(a => !norm(a).includes('#') && norm(a).toLowerCase() === rel.toLowerCase());
    if (regs.length && !whole) out.push(...regs); else out.push(rel);
  }
  return [...new Set(out)];
}

// Baseline snapshots for the delegation audit: files (and every repo file under a claimed folder) as they were
// when the agent first claimed them.
function snapshotClaims(root, agent, claimPaths) {
  let index = null;
  const rels = [];
  for (const c of claimPaths) {
    const file = String(c).replace(/\\/g, '/').replace(/^\.\//, '').split('#')[0];
    if (file.endsWith('/')) { index = index || buildFileIndex(root); for (const f of index) if (f.toLowerCase().startsWith(file.toLowerCase())) rels.push(f); }
    else rels.push(file);
  }
  coord.snapshot(root, agent, rels.slice(0, 2000));
}

export const stripSectionMarkers = t => String(t).split('\n').filter(l => !/^\s*(\/\/|\{\/\*|\/\*|#)\s*#?(end)?region\b/.test(l)).join('\n');
// Delegation audit: per agent, lines changed by lc-applied tasks vs. changed by hand since the claim.
export function auditAgent(root, board, agent) {
  const led = board.ledger?.[agent] || { run: 0, applied: 0, lc: {} };
  const files = new Set([...coord.baselineFiles(root, agent), ...Object.keys(led.lc || {}), ...Object.keys(led.claudePatch || {})]);
  const rows = [];
  let lcTotal = 0, handTotal = 0, claudeTotal = 0;
  for (const rel of [...files].sort()) {
    const bFile = path.join(coord.baselineDir(root, agent), rel);
    const base = fs.existsSync(bFile) ? fs.readFileSync(bFile, 'utf8') : '';
    const cur = fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), 'utf8') : '';
    // Section markers come from the sectioner, not from this agent (2026-11-09: 330 marker lines in App.tsx showed up
    // as lead-gov's "hand-written" lines).
    let total = coord.lineDelta(stripSectionMarkers(base), stripSectionMarkers(cur)).total;
    // Lines other agents applied through lc to this file after this agent's baseline are not this agent's hand work.
    // board.applyLog survives their `release --all` (which deletes their ledger); root cause of the 2026-11-22
    // lead-factions "hand-written App.tsx lines" (other leads' lc applies counted as hand once their claims were gone).
    let baseT = 0; try { baseT = fs.statSync(fs.existsSync(bFile) ? bFile : bFile + '.absent').mtimeMs; } catch {}
    const others = (board.applyLog || []).filter(e => e.agent !== agent && String(e.rel).toLowerCase() === rel.toLowerCase() && Date.parse(e.t) >= baseT - 1000).reduce((a, e) => a + e.n, 0);
    total = Math.max(0, total - others);
    const lcN = led.lc?.[rel] || 0, cpN = led.claudePatch?.[rel] || 0;
    // Shared file: other agents also hold claims (regions) on it, so changes since this agent's snapshot are
    // not all this agent's. Subtract every agent's lc-applied lines and report the rest as unattributed.
    const holders = new Set((board.claims || []).filter(c => coord.overlaps(coord.normClaim(rel), c)).map(c => c.agent));
    const shared = holders.size > 1 || [...holders].some(h => h !== agent);
    if (shared) {
      const allLc = Object.values(board.ledger || {}).reduce((sum, l) => sum + (l.lc?.[rel] || 0), 0);
      const unattributed = Math.max(0, total - (board.applyLog?.length ? lcN + cpN : allLc));
      if (!total && !lcN) continue;
      lcTotal += Math.min(lcN, total); claudeTotal += cpN;
      rows.push({ rel, total, lc: lcN, claudePatch: cpN, hand: 0, shared: true, unattributed });
      continue;
    }
    const hand = Math.max(0, total - lcN - cpN);
    if (!total && !lcN && !cpN) continue;
    lcTotal += Math.min(lcN, total); handTotal += hand; claudeTotal += cpN;
    rows.push({ rel, total, lc: lcN, claudePatch: cpN, hand });
  }
  const claims = (board.claims || []).filter(c => c.agent === agent);
  const since = claims.length ? Math.min(...claims.map(c => Date.parse(c.since))) : null;
  const minutes = since ? Math.round((Date.now() - since) / 60000) : 0;
  const share = lcTotal + handTotal ? handTotal / (lcTotal + handTotal) : 0;
  const warnings = (led.applied || 0) > (led.run || 0) ? [`APPLIED ${led.applied} > RUN ${led.run || 0} (ledger inconsistent: applied must be <= run)`] : [];
  return { agent, warnings, run: led.run || 0, applied: led.applied || 0, lcLines: lcTotal, claudePatchLines: claudeTotal, handLines: handTotal, handShare: share, minutesSinceClaim: minutes, rows };
}

// ---------- automatic local review ----------
// Two fresh reviewers per staged diff, different lenses, both with read-only repo access. Results are attached
// to the coder task (`checks`) so `lc digest` can tell the orchestrator which diffs need its full attention.
function stripFront(text) { return text.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, ''); }
export function parseReview(text) {
  const v = /VERDICT:\s*(PASS|FAIL)/i.exec(text);
  const findings = (text.match(/^\s*-\s*\[(high|medium|low)\][^\n]*/gim) || []).map(s => s.trim().replace(/^-\s*/, ''));
  return { verdict: v ? v[1].toUpperCase() : 'UNCLEAR', findings };
}
// repo memory lessons for reviewer/triage prompts (same budget as the worker's)
function lessonsSection(cfg, root, allow, text) {
  const mc = { ...mem.MEM_DEFAULTS, ...(cfg.memory || {}) };
  if (!mc.enabled) return '';
  if (lib.memoryVersion(cfg) === 2) { try { const m = lib.retrieveForTask(root, { allow: allow || [], brief: text, cfg, home: HOME }); return m.text ? '\n\n## Rules from earlier work in this repo (known past mistakes: check the change against them)\n' + m.text + '\n' : ''; } catch { return ''; } }
  try { const m = mem.retrieve(root, { allow: allow || [], text }, mc.maxPromptChars); return m.text ? '\n\n## Lessons from earlier work in this repo (known past mistakes: check the change against them)\n' + m.text + '\n' : ''; } catch { return ''; }
}
// ONE reviewer call per staged diff covers both lenses (spec + bugs; checklist from the brief's Fixed / Done when
// sections), read-only repo access. The answer fills r.checks.spec and r.checks.bugs so digest, settle and the apply
// guards (specFailBlock, checkFailBlock) behave as before (loop v2, 2026-11-10: 2 reviewer calls -> 1).
async function reviewResults(cfg, results, root, agentFlag, jobs) {
  const review = [];
  for (const r of results) {
    if (!r || !['coder', 'fixer', 'tester'].includes(r.role) || !['OK', 'PARTIAL'].includes(r.status) || !(r.files || []).length) continue;
    const dir = path.join(path.dirname(r.task), 'checks');
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(r.task).replace(/\.md$/, '');
    const brief = stripFront(fs.readFileSync(r.task, 'utf8'));
    const f = path.join(dir, `${base}.review.md`);
    const lessonsTxt = lessonsSection(cfg, root, r.allow, brief);
    const v = r.verify;
    const vtxt = !v ? '' : v.error ? `\n## Sandbox checks\n(could not run: ${v.error})\n`
      : `\n## Sandbox checks (run on the repository WITH this change applied, in an isolated VM)\n${(v.results || []).map(x => `- \`${x.command}\`: ${x.exit === 0 ? 'PASS' : x.preexisting ? 'fails the same way without the change (pre-existing)' : `FAIL (exit ${x.exit})`}${x.exit !== 0 && !x.preexisting ? '\n```\n' + x.tail.slice(-800) + '\n```' : ''}`).join('\n')}\nTrust these results; do not re-derive compile errors by hand.\n`;
    fs.writeFileSync(f, `---\nrole: reviewer\nexplore: on\nthink: on\n---\n${lv2.loadPrompt(HOME, 'review-lenses', lv2.REVIEW_LENSES_BUILTIN)}${lessonsTxt}\n\n## CHECKLIST (from the brief: judge every item under SPEC)\n${lv2.reviewChecklist(brief)}\n\n## The task the change was written for\n${brief}\n${vtxt}\n## The change (staged, not applied yet)\n@diff ../${base}.md\n`);
    review.push({ r, f });
  }
  if (!review.length) return;
  const out = await pool(review, jobs, x => runTask(cfg, x.f, root, agentFlag).catch(e => save(paths(x.f), { task: x.f, status: 'ERROR', error: String(e.message || e) })));
  out.forEach((res, i) => {
    const { r, f } = review[i];
    const tokens = res.tokens || 0;
    if (res.status === 'ERROR') { r.checks = { ...(r.checks || {}), spec: { verdict: 'ERROR', findings: [res.error], tokens }, bugs: { verdict: 'ERROR', findings: [res.error], tokens: 0 } }; return; }
    const parsed = lv2.parseCombinedReview(fs.existsSync(paths(f).out) ? fs.readFileSync(paths(f).out, 'utf8') : '');
    r.checks = { ...(r.checks || {}), spec: { ...parsed.spec, tokens }, bugs: { ...parsed.bugs, tokens: 0 } };
  });
  for (const r of results) if (r?.checks) save(paths(r.task), r);
  if (lib.memoryVersion(cfg) === 1) for (const r of results) if (r?.memUsed?.length) mem.credit(root, r.memUsed, { helpful: r.checks && Object.values(r.checks).every(v => v.verdict === 'PASS') ? 1 : 0 });
}

// ---------- attempt history (brief 182; chainv4/loopv4 attemptBudget, CONTRACT.md) ----------
// One chain per task: the original <wave>/NN-x.md, its re-submissions and its retry/NN-x.rN.md / .vN.md follow-ups share
// <wave>/.v4/NN-x.attempts.json, appended after every chain run. history = [{result, note, checks}] oldest first.
export function attemptChain(taskFile) {
  const dir = path.dirname(taskFile);
  const wave = path.basename(dir) === 'retry' ? path.dirname(dir) : dir;
  const base = path.basename(taskFile).replace(/\.md$/i, '').replace(/(\.(r|v)\d+)+$/i, '');
  return { id: path.basename(wave) + '/' + base, file: path.join(wave, '.v4', base + '.attempts.json') };
}
export function readAttempts(taskFile) { try { const j = JSON.parse(fs.readFileSync(attemptChain(taskFile).file, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; } }
export function recordAttempt(taskFile, r, cfg) {
  try {
    const c = attemptChain(taskFile), hist = readAttempts(taskFile);
    const result = r?.status === 'OK' ? 'PASS' : String(r?.status || 'ERROR');
    hist.push({ t: new Date().toISOString(), task: path.basename(taskFile), result, note: String(r?.note || r?.v3?.note || r?.error || '').slice(0, 300), checks: r?.v3?.checks || r?.checks || undefined });
    fs.mkdirSync(path.dirname(c.file), { recursive: true });
    fs.writeFileSync(c.file, JSON.stringify(hist, null, 1));
    let meta = {}; try { meta = parseTask(fs.readFileSync(taskFile, 'utf8')).meta || {}; } catch {}
    const ab = v4.attemptBudget(meta, hist, { ...(v4.V4_DEFAULTS || {}), ...(cfg?.loopV4 || {}) });
    return { chainId: c.id, n: ab.attempts, max: ab.max, total: hist.length };
  } catch { return null; }
}
// front matter key of a task file (--attempts N on lc reply / lc retry)
export function setFrontKey(file, key, val) {
  const src = fs.readFileSync(file, 'utf8');
  const m = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---)/.exec(src);
  if (!m) return;
  const body = m[2].split(/\r?\n/).filter(l => !new RegExp('^' + key + '\s*:').test(l)).concat(key + ': ' + val).join('\n');
  fs.writeFileSync(file, m[1] + body + m[3] + src.slice(m[0].length));
}

// A follow-up task that continues the worker's own conversation (lc reply, autofix): <wave>/retry/<task>.rN.md
export function makeReplyTask(t, text) {
  const conv = paths(t).conv;
  const src = fs.readFileSync(t, 'utf8');
  const dir = path.join(path.dirname(t), 'retry');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(t).replace(/\.md$/, '');
  const n = fs.readdirSync(dir).filter(f => f.startsWith(base + '.r') && f.endsWith('.md') && !f.endsWith('.out.md')).length + 1;
  const out = path.join(dir, `${base}.r${n}.md`);
  const front = (/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(src) || ['---\nrole: coder\n---\n'])[0]
    .replace(/^continue:.*\r?\n/m, '').replace(/\r?\n---\s*$/, `\ncontinue: ${path.relative(dir, conv).replace(/\\/g, '/')}\n---\n`);
  fs.writeFileSync(out, `${front}${text}\n`);
  return out;
}
// Autofix (lc run --autofix, or config autofix: true): a change that a reviewer FAILED with high/medium findings
// goes back to the SAME worker once (like lc reply, written by lc), is re-checked in the sandbox and re-reviewed.
// The orchestrator then sees the corrected result in the digest instead of doing the correction round itself.
export function autofixText(r) {
  const fs_ = Object.entries(r.checks || {}).flatMap(([k, v]) => (v.findings || []).filter(x => /^\[(high|medium)\]/i.test(x)).map(x => `- (${k}) ${x}`));
  if (!fs_.length) return '';
  return `An independent reviewer checked your change and reported these problems:\n${fs_.slice(0, 12).join('\n')}\n\nCheck each one against the code (use your tools). Fix every problem that is real. If a finding is wrong or contradicts the task brief, keep your code and say why in NOTES (one line each). Then resend the COMPLETE set of edit blocks for the whole task.`;
}
async function autofixResults(cfg, results, root, agentFlag, jobs, round = 1) {
  const todo = [];
  for (const r of results) {
    if (!r || !['coder', 'fixer', 'tester'].includes(r.role) || !['OK', 'PARTIAL'].includes(r.status) || !r.checks) continue;
    if (!Object.values(r.checks).some(v => v.verdict === 'FAIL')) continue;
    const text = autofixText(r);
    if (!text || !fs.existsSync(paths(r.task).conv)) continue;
    todo.push({ r, f: makeReplyTask(r.task, text) });
  }
  if (!todo.length) return;
  console.log(`autofix round ${round}: ${todo.length} change(s) failed review; sending the findings back to their workers`);
  const out = await pool(todo, jobs, x => runTask(cfg, x.f, root, agentFlag).catch(e => save(paths(x.f), { task: x.f, status: 'ERROR', error: String(e.message || e) })));
  await reviewResults(cfg, out, root, agentFlag, jobs);
  todo.forEach((x, i) => {
    const o = out[i] || {};
    x.r.autofix = { task: path.relative(path.dirname(x.r.task), x.f).replace(/\\/g, '/'), status: o.status, verify: o.verify ? (o.verify.error ? 'ERROR' : o.verify.pass ? 'PASS' : 'FAIL') : '',
      checks: Object.fromEntries(Object.entries(o.checks || {}).map(([k, v]) => [k, v.verdict])), findings: Object.values(o.checks || {}).flatMap(v => (v.findings || []).filter(s => /^\[(high|medium)\]/i.test(s))).slice(0, 4) };
    save(paths(x.r.task), x.r);
  });
  // Further rounds (config autofixRounds, default 2): a corrected change that still FAILs review goes back once more;
  // the original task then points at the deepest attempt. Saves the lead a reply turn per stubborn task (2026-11-10).
  if (round < (cfg.autofixRounds ?? 2)) {
    await autofixResults(cfg, out, root, agentFlag, jobs, round + 1);
    todo.forEach((x, i) => {
      const o = out[i];
      if (!o?.autofix?.task) return;
      const deep = path.join(path.dirname(o.task), o.autofix.task);
      x.r.autofix = { ...o.autofix, task: path.relative(path.dirname(x.r.task), deep).replace(/\\/g, '/'), rounds: round + 1 };
      save(paths(x.r.task), x.r);
    });
  }
}

// ---------- triage (loop v2): a stateless checker call decides what happens to a task that is not clean ----------
// Trigger: after the worker's own sandbox repair rounds the task still has a sandbox FAIL, a review FAIL, TRUNCATED,
// NO_EDITS, FAIL/PARTIAL anchors or CONTEXT-OVERFLOW. Actions: patch (SEARCH/REPLACE onto the STAGED result, size
// limited, then sandbox + review again), retry (lc reply to the same worker), split (sub-wave in <wave>/split/),
// escalate (lead reads it fully). Max triage.maxRounds per task. The final staged task is linked through r.autofix
// ({via: 'triage'}) so digest/settle/apply pointers work exactly as for autofix. If the claude CLI is unavailable the
// old behaviour (one autofix round) runs instead; a wave is never blocked.
// test seams (loop v2 tests replace the local model and the sandbox)
export const HOOKS = { review: null, verify: null, run: null };
function taskMeta(tf) {
  const { meta, body } = parseTask(fs.readFileSync(tf, 'utf8'));
  meta._doneWhen = lv2.doneWhenCommands(body);
  return meta;
}
// Run the checks of `meta` on an overlay of staged files (the same sandbox the worker used) -> verify object, or null.
async function sandboxVerify(cfg, root, meta, agent, files) {
  let sb = null;
  try { sb = makeCheckSandbox(cfg, root, meta, agent); } catch { sb = null; }
  if (!sb) return null;
  try {
    const res = await sb.runChecks(Object.fromEntries(files.map(f => [f.rel, restoreEol(f, f.cur)])));
    const failed = res.filter(x => x.exit !== 0 && !x.preexisting);
    return { pass: !failed.length, rounds: 1, fixRounds: 0, slot: sb.slotName, focus: lv2.focusLabel(meta, sb.cmds, repoDefaultChecks(root)),
      results: res.map(x => ({ command: x.command, exit: x.exit, preexisting: !!x.preexisting, blindDelta: x.blindDelta || undefined, seconds: x.seconds, tail: x.out.slice(-1200), newErrors: (x.fresh || []).slice(0, 20) })) };
  } catch (e) { return { error: String(e.message || e).slice(0, 300) }; } finally { try { sb.release(); } catch {} }
}
function makePatchTask(orig, parent) {
  const src = fs.readFileSync(orig, 'utf8');
  const dir = path.join(path.dirname(orig), 'retry');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(orig).replace(/\.md$/, '');
  const n = fs.readdirSync(dir).filter(f => f.startsWith(base + '.t') && /\.t\d+\.md$/.test(f)).length + 1;
  const out = path.join(dir, `${base}.t${n}.md`);
  fs.writeFileSync(out, src.replace(/^continue:.*\r?\n/m, ''));
  if (fs.existsSync(paths(parent).conv)) fs.copyFileSync(paths(parent).conv, paths(out).conv); // a later retry continues the worker's conversation
  return out;
}
const afPointer = (r, cur) => ({ task: lv2.relTo(path.dirname(r.task), cur.task), status: cur.res.status, verify: cur.res.verify ? (cur.res.verify.error ? 'ERROR' : cur.res.verify.pass ? 'PASS' : 'FAIL') : '',
  checks: Object.fromEntries(Object.entries(cur.res.checks || {}).map(([k, v]) => [k, v.verdict])), findings: Object.values(cur.res.checks || {}).flatMap(v => (v.findings || []).filter(s => /^\[(high|medium)\]/i.test(s))).slice(0, 4), via: 'triage' });
export function triageInput(root, r, cur, o, round, trigger, cfg0 = {}) {
  const dir = path.dirname(cur.task);
  const diff = fs.existsSync(paths(cur.task).diff) ? fs.readFileSync(paths(cur.task).diff, 'utf8') : '';
  const files = []; let total = 0;
  for (const f of cur.res.files || []) {
    let text = ''; try { text = fs.readFileSync(path.join(dir, f.staged), 'utf8'); } catch { continue; }
    if (text.length > o.maxFileChars || total + text.length > 2 * o.maxFileChars) continue;
    total += text.length; files.push({ rel: f.rel, text });
  }
  let brief = '';
  try { const { body } = parseTask(fs.readFileSync(r.task, 'utf8')); brief = expandBody(body, root, path.dirname(r.task)).text; } catch { brief = stripFront(fs.readFileSync(r.task, 'utf8')); }
  const taskLines = (cur.res.add || 0) + (cur.res.del || 0);
  const lessons = lessonsSection(cfg0, root, cur.res.allow, brief).replace(/^\s*## [^\n]*\n/, '').trim();
  return { lessons, instructions: lv2.loadPrompt(HOME, 'triage', lv2.TRIAGE_INSTRUCTIONS_BUILTIN), round, maxRounds: o.maxRounds, trigger, status: cur.res.status, brief, diff, files, verify: cur.res.verify, checks: cur.res.checks, notes: cur.res.notes || cur.res.error,
    allow: cur.res.allow, taskLines, patchLimit: lv2.patchLimit(taskLines, o), maxDiffChars: o.maxDiffChars, prior: (r.triage || []).slice(0, -1) };
}
export async function triageTask(cfg, r, root, agentFlag, jobs, o) {
  const wave = path.dirname(r.task);
  let cur = { task: r.task, res: r };
  r.triage = [];
  const agent = agentFlag || r.agent || process.env.LC_AGENT || 'main';
  for (let round = 1; round <= o.maxRounds; round++) {
    const trigger = lv2.needsTriage(cur.res);
    if (!trigger) break;
    const ans = await lv2.claudeCall(lv2.buildTriagePrompt(triageInput(root, r, cur, o, round, trigger, cfg)), { model: o.model, timeoutSec: o.timeoutSec, cwd: path.join(HOME, 'state', 'triage-cwd') });
    const dec = ans.ok ? lv2.parseTriage(ans.text) : null;
    if (!dec) { r.triage.push({ round, action: 'unavailable', reason: (ans.ok ? 'answer was not valid triage JSON' : ans.error).slice(0, 160), outcome: 'fell back to autofix' }); save(paths(r.task), r); return { fallback: true }; }
    const entry = { round, action: dec.action, reason: dec.reason, ...(ans.cost != null ? { cost: ans.cost } : {}) };
    r.triage.push(entry);
    let action = dec.action, retryText = dec.retry;
    if (action === 'patch') {
      // a patch needs a staged result; check size, anchors on the STAGED text, then the full edit set on the repo
      const reject = why => { entry.outcome = 'rejected: ' + why + ', sent as retry'; action = 'retry'; retryText = `${dec.reason}\nA suggested fix (apply it yourself, adapt if it does not anchor):\n${dec.patch}`; };
      const blocks = parseEdits(dec.patch);
      const cnt = lv2.patchLines(blocks.blocks);
      entry.patchLines = cnt.total;
      const limit = lv2.patchLimit((cur.res.add || 0) + (cur.res.del || 0), o);
      if (!(cur.res.files || []).length || !Array.isArray(cur.res.edits)) reject('no staged result');
      else if (!blocks.blocks.length || blocks.errors.length) reject('patch blocks unparseable');
      else if (cnt.total > limit) reject(`patch ${cnt.total} lines > limit ${limit}`);
      else {
        const readStaged = abs => {
          const rel = path.relative(root, abs).replace(/\\/g, '/').toLowerCase();
          const hit = cur.res.files.find(f => f.rel.toLowerCase() === rel);
          if (hit) return fs.readFileSync(path.join(path.dirname(cur.task), hit.staged), 'utf8');
          return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
        };
        const sp = planEdits(root, blocks.blocks, cur.res.allow, readStaged);
        const edits = [...cur.res.edits, ...blocks.blocks];
        const full = sp.errors.length ? null : planEdits(root, edits, cur.res.allow);
        if (sp.errors.length) reject('patch does not anchor on the staged code: ' + sp.errors[0].error);
        else if (full.errors.length) reject('patched edit set does not apply to the repo: ' + full.errors[0].error);
        else {
          const tf = makePatchTask(r.task, cur.task);
          const p = paths(tf);
          const diff = makeDiff(p.work, full.files);
          fs.writeFileSync(p.diff, diff);
          const cp = { ...(cur.res.claudePatch || {}) };
          for (const [k, n] of Object.entries(cnt.per)) { const rel = path.relative(root, path.resolve(root, k)).replace(/\\/g, '/'); cp[rel] = (cp[rel] || 0) + n; }
          const res = { task: tf, root, role: cur.res.role, allow: cur.res.allow, status: 'OK', notes: `${cur.res.notes || ''}\nTRIAGE PATCH (${cnt.total} lines, Claude/${o.model}): ${dec.reason}`.trim(), untouched: [], errors: [], blocks: edits.length, ...diffStat(diff),
            files: full.files.map(f => ({ rel: f.rel, existed: f.exists, origSha: sha(f.origRaw), staged: path.relative(path.dirname(tf), path.join(p.work, 'b', f.rel)) })),
            edits, tokens: 0, repairs: cur.res.repairs || 0, applied: false, claudePatch: cp, patchedFrom: path.basename(cur.task), agent: cur.res.agent };
          const v = await (HOOKS.verify || sandboxVerify)(cfg, root, taskMeta(tf), agent, full.files);
          if (v) res.verify = v;
          save(p, res);
          await (HOOKS.review || reviewResults)(cfg, [res], root, agentFlag, jobs);
          cur = { task: tf, res };
          entry.outcome = lv2.triageClean(res) ? 'clean' : 'still failing: ' + lv2.needsTriage(res);
          save(paths(r.task), r);
          continue;
        }
      }
    }
    if (action === 'retry') {
      if (!fs.existsSync(paths(cur.task).conv)) { entry.outcome = (entry.outcome ? entry.outcome + '; ' : '') + 'no worker conversation to continue: escalated'; r.triage.push({ round, action: 'escalate', reason: 'cannot retry: ' + (dec.reason || trigger), outcome: 'escalated to lead' }); break; }
      const tf = makeReplyTask(cur.task, retryText || dec.reason);
      const res = await (HOOKS.run || runTask)(cfg, tf, root, agentFlag).catch(e => save(paths(tf), { task: tf, role: cur.res.role, status: 'ERROR', error: String(e.message || e) }));
      await (HOOKS.review || reviewResults)(cfg, [res], root, agentFlag, jobs);
      cur = { task: tf, res };
      entry.outcome = (entry.outcome ? entry.outcome + '; ' : '') + (lv2.triageClean(res) ? 'clean' : 'still failing: ' + (lv2.needsTriage(res) || res.status));
      save(paths(r.task), r);
      continue;
    }
    if (action === 'split') {
      const sdir = path.join(wave, 'split');
      fs.mkdirSync(sdir, { recursive: true });
      const files = dec.split.map(s => { const f = path.join(sdir, `${s.name}.md`); fs.writeFileSync(f, `---\nrole: ${s.role}\nallow: ${s.allow.join(', ')}\n---\n${s.body}\n`); return f; });
      const outs = await pool(files, jobs, f => (HOOKS.run || runTask)(cfg, f, root, agentFlag).catch(e => save(paths(f), { task: f, role: 'coder', status: 'ERROR', error: String(e.message || e) })));
      await (HOOKS.review || reviewResults)(cfg, outs, root, agentFlag, jobs);
      r.splitTasks = files.map((f, i) => ({ task: lv2.relTo(wave, f), name: path.basename(f, '.md'), status: outs[i]?.status, clean: lv2.triageClean(outs[i]) }));
      entry.outcome = `${files.length} sub-task(s) in split/, ${r.splitTasks.filter(x => x.clean).length} clean`;
      break;
    }
    entry.outcome = 'escalated to lead';
    entry.reason = dec.escalate || entry.reason;
    break;
  }
  const lastAct = r.triage[r.triage.length - 1]?.action;
  if (!['escalate', 'split', 'unavailable'].includes(lastAct) && !lv2.triageClean(cur.res) && r.triage.length) r.triage.push({ round: r.triage.length + 1, action: 'escalate', reason: `still not clean after ${o.maxRounds} triage round(s): ${lv2.needsTriage(cur.res) || cur.res.status}`, outcome: 'escalated to lead' });
  if (cur.task !== r.task) r.autofix = { ...afPointer(r, cur), rounds: r.triage.length };
  save(paths(r.task), r);
  return { fallback: false };
}
async function triageResults(cfg, results, root, agentFlag, jobs) {
  const o = lv2.triageOpts(cfg);
  const todo = results.filter(r => r && lv2.needsTriage(r));
  if (!todo.length) return { used: 0 };
  console.log(`triage: ${todo.length} task(s) not clean, asking ${o.model} (max ${o.maxRounds} round(s) each)`);
  const outs = await pool(todo, jobs, r => triageTask(cfg, r, root, agentFlag, jobs, o).catch(e => { (r.triage = r.triage || []).push({ round: 1, action: 'unavailable', reason: String(e.message || e).slice(0, 160), outcome: 'fell back to autofix' }); return { fallback: true }; }));
  const fb = todo.filter((r, i) => outs[i]?.fallback);
  if (fb.length && cfg.autofix !== false) { console.log(`triage unavailable for ${fb.length} task(s); falling back to one autofix round`); await autofixResults({ ...cfg, autofixRounds: 1 }, fb, root, agentFlag, jobs); }
  return { used: todo.length - fb.length };
}

// Sign-off reports (config report: true): one local reporter per finished change turns brief + diff + sandbox
// checks + the worker's own test runs + reviews into a ~25-line report with VERDICT READY | NEEDS-LEAD. The lead
// reads the report, signs off (lc apply) or replies; it opens the diff only for NEEDS-LEAD or a spot-check.
export function reportBrief(brief, res, reviewChecks) {
  const v = res.verify || {};
  const runLines = v.error ? [`(sandbox could not run: ${v.error})`] : [
    ...(v.results || []).map(x => `- check \`${x.command}\`: ${x.exit === 0 ? 'PASS' : x.preexisting ? 'fails the same way without the change (pre-existing)' : `FAIL exit ${x.exit}`}\n${x.exit !== 0 ? '```\n' + String(x.tail || '').slice(-600) + '\n```' : ''}`),
    ...(v.log || []).filter(l => l.kind === 'run' && l.version === Math.max(0, ...(v.log || []).map(x => x.version || 0))).map(l => `- worker ran \`${l.command}\` -> exit ${l.exit}\n\`\`\`\n${String(l.tail || '').slice(-500)}\n\`\`\``),
  ];
  const rev = Object.entries(reviewChecks || {}).map(([k, x]) => `- ${k}: ${x.verdict}${(x.findings || []).filter(s => /^\[(high|medium)\]/i.test(s)).map(s => `\n  - ${s.slice(0, 220)}`).join('')}`);
  const earlier = (v.log || []).filter(l => l.kind === 'run' && l.version !== Math.max(0, ...(v.log || []).map(x => x.version || 0))).length;
  if (earlier) runLines.push(`(${earlier} command(s) the worker ran while debugging EARLIER versions are omitted; everything above ran on the final version)`);
  return `## Task brief\n${brief}\n\n## Sandbox checks and the worker's own test runs (final version of the change)\n${runLines.length ? runLines.join('\n') : 'none (no check sandbox for this repo, or no checks configured)'}\n${v.selfTest ? `\nWorker's self-test summary:\n${v.selfTest}\n` : ''}${v.fixRounds ? `\n(${v.fixRounds} sandbox repair round(s) before the checks passed)\n` : ''}\n## Reviews\n${rev.length ? rev.join('\n') : 'not reviewed'}\n`;
}
async function reportResults(cfg, results, root, agentFlag, jobs) {
  const todo = [];
  for (const r of results) {
    if (!r || !['coder', 'fixer', 'tester'].includes(r.role) || !['OK', 'PARTIAL'].includes(r.status) || !(r.files || []).length) continue;
    // the autofixed follow-up, when there is one, is what the lead will apply
    let target = r, targetTask = r.task;
    if (r.autofix?.task) { const tf = path.join(path.dirname(r.task), r.autofix.task); try { target = JSON.parse(fs.readFileSync(paths(tf).result, 'utf8')); targetTask = tf; } catch {} }
    if (!(target.files || []).length) continue;
    // loop v2: sandbox PASS (not BLIND) + review PASS needs no local reporter; lc writes the sign-off line itself
    if (lv2.cleanForSignoff(target)) {
      r.report = { file: '', verdict: 'READY', reason: lv2.signoffLine(target), deterministic: true, for: path.relative(path.dirname(r.task), targetTask).replace(/\\/g, '/') };
      save(paths(r.task), r);
      continue;
    }
    const dir = path.join(path.dirname(r.task), 'checks');
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(r.task).replace(/\.md$/, '');
    const f = path.join(dir, `${base}.report.md`);
    const brief = stripFront(fs.readFileSync(r.task, 'utf8'));
    fs.writeFileSync(f, `---\nrole: reporter\nexplore: on\nthink: off\n---\n${reportBrief(brief, target, target.checks || r.checks)}\n## The change\n@diff ${path.relative(dir, targetTask).replace(/\\/g, '/')}\n`);
    todo.push({ r, f, targetTask });
  }
  if (!todo.length) return;
  const out = await pool(todo, jobs, x => runTask(cfg, x.f, root, agentFlag).catch(e => save(paths(x.f), { task: x.f, status: 'ERROR', error: String(e.message || e) })));
  todo.forEach((x, i) => {
    const txt = fs.existsSync(paths(x.f).out) ? fs.readFileSync(paths(x.f).out, 'utf8') : '';
    const v = /VERDICT:\s*(READY|NEEDS-LEAD)/i.exec(txt);
    x.r.report = { file: path.relative(path.dirname(x.r.task), paths(x.f).out).replace(/\\/g, '/'), verdict: v ? v[1].toUpperCase() : (out[i]?.status === 'ERROR' ? 'ERROR' : 'UNCLEAR'),
      reason: ((/REASON:\s*([^\n]*)/i.exec(txt) || [])[1] || '').slice(0, 160), for: path.relative(path.dirname(x.r.task), x.targetTask).replace(/\\/g, '/') };
    save(paths(x.r.task), x.r);
  });
}

// ---------- sectioner: labeled sections for big files (background, batched) ----------
// Big files cost the workers most of their input tokens. The sectioner (agent "sectioner") has the local model
// insert `// #region name` / `// #endregion` marker comments, nothing else: whole big files get top-level sections
// ('label'); when several sections have grown too long, those get sub-sections ('split'). Validation: removing the
// marker lines must give back the original file exactly, and the markers must balance; otherwise nothing is written.
// It runs only when no other agent holds the file (it claims the whole file), and is triggered after lc apply.
export const SECTION_DEFAULTS = { auto: true, maxFileLines: 1500, maxSectionLines: 300, hugeSectionLines: 1000, minOversized: 3, chunkLines: 2000, targetMin: 80, targetMax: 220, exts: '\\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|kt|c|cc|cpp|h|hpp)$' };
const secOpts = cfg => ({ ...SECTION_DEFAULTS, ...(cfg.sections || {}) });
const MARKER_LINE = x2.MARKER_LINE_RE;
export function markersOnly(orig, cur) {
  const strip = t => normEol(t).split('\n').filter(l => !MARKER_LINE.test(l)).join('\n');
  return strip(cur) === strip(orig);
}
// Line-boundary scanner for JS/TS: for each line, whether a comment line may be inserted BEFORE it (outside
// strings, template literals, comments, regex literals and parenthesised/bracketed expressions such as JSX in
// `return (...)`), and the brace depth there. Heuristic but conservative: a doubtful point is not "ok".
export function insertionPoints(text) {
  const src = normEol(text);
  const n = src.split('\n').length;
  const pts = new Array(n + 2);
  let mode = 'code', paren = 0, bracket = 0, brace = 0, lastSig = '', word = '';
  const tpl = []; // stack: brace depth at which a ${...} returns to its template
  let line = 1;
  pts[1] = { ok: true, brace: 0 };
  const isRegexStart = () => !lastSig || /[(,=:[!&|?{};+\-*%~^]/.test(lastSig) || /^(return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await)$/.test(word);
  for (let i = 0; i < src.length; i++) {
    const c = src[i], d = src[i + 1];
    if (c === '\n') {
      if (mode === 'line' || mode === 'sq' || mode === 'dq') mode = 'code'; // plain strings cannot span lines (a stray apostrophe in JSX text must not run on)
      line++;
      pts[line] = { ok: mode === 'code' && paren === 0 && bracket === 0 && !tpl.length, brace };
      continue;
    }
    if (mode === 'line') continue;
    if (mode === 'block') { if (c === '*' && d === '/') { mode = 'code'; i++; } continue; }
    if (mode === 'sq' || mode === 'dq') { if (c === '\\') { i++; continue; } if ((mode === 'sq' && c === "'") || (mode === 'dq' && c === '"')) { mode = 'code'; lastSig = c; } continue; }
    if (mode === 'tpl') { if (c === '\\') { i++; continue; } if (c === '`') { mode = 'code'; lastSig = c; continue; } if (c === '$' && d === '{') { tpl.push(brace); brace++; mode = 'code'; i++; } continue; }
    if (mode === 'regex') { if (c === '\\') { i++; continue; } if (c === '[') { mode = 'regexclass'; continue; } if (c === '/') { mode = 'code'; lastSig = 'a'; } continue; }
    if (mode === 'regexclass') { if (c === '\\') { i++; continue; } if (c === ']') mode = 'regex'; continue; }
    // code
    if (c === '/' && d === '/') { mode = 'line'; i++; continue; }
    if (c === '/' && d === '*') { mode = 'block'; i++; continue; }
    if (c === '/') { if (isRegexStart()) { mode = 'regex'; continue; } lastSig = c; word = ''; continue; }
    if (c === "'") { mode = 'sq'; continue; }
    if (c === '"') { mode = 'dq'; continue; }
    if (c === '`') { mode = 'tpl'; continue; }
    if (c === '(') paren++; else if (c === ')') paren = Math.max(0, paren - 1);
    else if (c === '[') bracket++; else if (c === ']') bracket = Math.max(0, bracket - 1);
    else if (c === '{') brace++;
    else if (c === '}') { brace = Math.max(0, brace - 1); if (tpl.length && tpl[tpl.length - 1] === brace) { tpl.pop(); mode = 'tpl'; continue; } }
    if (/\s/.test(c)) continue;
    if (/[\w$]/.test(c)) { word = /[\w$]/.test(lastSig) ? word + c : c; } else word = '';
    lastSig = c;
  }
  pts[n + 1] = { ok: mode === 'code' && paren === 0 && bracket === 0 && !tpl.length, brace };
  return pts;
}
// Parse the model's section plan: lines `START-END | label | description` (absolute file line numbers).
export function parseSectionPlan(text) {
  const out = [];
  for (const l of String(text).split('\n')) {
    const m = /^\s*[-*]?\s*(\d+)\s*[-–]\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*(.+?)\s*$/.exec(l);
    if (m) out.push({ start: +m[1], end: +m[2], label: m[3].toLowerCase().replace(/:/g, ' ').replace(/\s+/g, ' ').trim(), desc: m[4].replace(/\s+/g, ' ').trim().slice(0, 140) });
  }
  return out;
}
// Turn a plan into marker insertions: snap each range to valid boundaries (same brace depth at both ends, within
// `snap` lines), keep ranges nested or disjoint, labels unique. Returns { text, applied, dropped }.
export function applySectionPlan(text, plan, { snap = 8, minLines = 8, taken = [], rel = '' } = {}) {
  const src = normEol(text), lines = src.split('\n'), pts = x2.langOf(rel) === 'py' ? x2.insertionPointsIndent(src) : insertionPoints(src), n = lines.length;
  const used = new Set([...taken, ...regionsOf(src).map(r => r.name.toLowerCase())]);
  const accepted = [], dropped = [];
  const near = (x, lo, hi) => { const c = []; for (let k = 0; k <= snap; k++) for (const y of [x - k, x + k]) if (y >= lo && y <= hi && pts[y]?.ok && !c.includes(y)) c.push(y); return c; };
  for (const p of [...plan].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (!(p.start >= 1 && p.end >= p.start && p.end <= n)) { dropped.push(`${p.label}: bad range ${p.start}-${p.end}`); continue; }
    if (used.has(p.label)) { dropped.push(`${p.label}: label already used`); continue; }
    let best = null;
    for (const s of near(p.start, 1, n)) for (const e1 of near(p.end + 1, 2, n + 1)) {
      if (e1 - s < minLines || pts[s].brace !== pts[e1].brace) continue;
      const cost = Math.abs(s - p.start) + Math.abs(e1 - 1 - p.end);
      if (!best || cost < best.cost) best = { s, e: e1 - 1, cost };
    }
    if (!best) { dropped.push(`${p.label}: no safe boundary near ${p.start}-${p.end}`); continue; }
    const crosses = accepted.some(a => (best.s <= a.e && a.s <= best.e) && !((best.s >= a.s && best.e <= a.e) || (a.s >= best.s && a.e <= best.e)));
    const same = accepted.some(a => a.s === best.s && a.e === best.e);
    if (crosses || same) { dropped.push(`${p.label}: overlaps another section`); continue; }
    accepted.push({ ...best, label: p.label, desc: p.desc }); used.add(p.label);
  }
  // insert from the bottom so line numbers stay valid; at one boundary: #endregion lines first (inner first), then #region lines (outer first)
  const ins = new Map();
  const add = (at, kind, a) => { if (!ins.has(at)) ins.set(at, []); ins.get(at).push({ kind, a }); };
  for (const a of accepted) { add(a.s, 'open', a); add(a.e + 1, 'close', a); }
  const indentOf = i => { for (let k = i; k <= n; k++) if (lines[k - 1]?.trim()) return /^\s*/.exec(lines[k - 1])[0]; return ''; };
  const out = [...lines];
  for (const at of [...ins.keys()].sort((x, y) => y - x)) {
    const list = ins.get(at);
    const closes = list.filter(x => x.kind === 'close').sort((x, y) => y.a.s - x.a.s); // inner (started later) closes first
    const opens = list.filter(x => x.kind === 'open').sort((x, y) => (y.a.e - x.a.e));
    const ind = indentOf(at);
    const mk = [...closes.map(() => x2.endRegionMarker(rel, ind)), ...opens.map(x => x2.regionMarker(rel, x.a.label, x.a.desc, ind))];
    out.splice(at - 1, 0, ...mk);
  }
  return { text: out.join('\n'), applied: accepted.map(a => `${a.label} (${a.s}-${a.e})`), dropped };
}
function sectionTasks(root, rel, text, o, dir) {
  const need = sectionNeeds(text, o);
  if (!need.need) return [];
  const lines = text.split('\n');
  const rules = `HOW TO ANSWER: only list the sections, one per line, in this exact format (absolute line numbers of the file):
START-END | label | description
- label: 2-5 lowercase words naming the part (e.g. "tax and ledger handlers"), no ':' or '|' in it, unique in the file.
- description: at most 15 words saying what the code does and what it is for, so a reader can decide whether to read it (e.g. "computes monthly taxes per settlement and records each gold change in the ledger").
- Sections are natural, logical chunks that are easy to follow at a glance, usually ${o.targetMin}-${o.targetMax} lines: a cohesive group of hooks, handlers, helpers, types or one long function. Start and end them at whole statements/declarations (not inside a function call, object, JSX element or string); existing banner comments are good boundaries.
- Cover the whole range shown; sections may nest (a big part with sub-parts) but never partly overlap.
- Write nothing else: no code, no explanations.`;
  const tasks = [];
  const write = (n, meta, body) => { const f = path.join(dir, `${String(n).padStart(2, '0')}-sections.md`); fs.writeFileSync(f, `---\nrole: sectioner\nexplore: off\nthink: off\nagent: sectioner\n${Object.entries(meta).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n${body}\n`); tasks.push(f); };
  const numbered = (s, e) => '```\n' + lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(6)}| ${l}`).join('\n') + '\n```';
  if (need.need === 'label') {
    // chunks of a few thousand lines, cut at outline entries so one task does not split a function
    const anchors = outlineOf(text, 100000).map(l => +l.split(':')[0]);
    let s = 1, n = 1;
    while (s <= lines.length) {
      let e = Math.min(lines.length, s + o.chunkLines - 1);
      if (e < lines.length) { const a = anchors.filter(x => x > s + o.chunkLines * 0.6 && x <= e).pop(); if (a) e = a - 1; }
      write(n++, { 'secmode': 'label', 'secfrom': s, 'secto': e }, `# Divide ${rel}, lines ${s}-${e}, into labeled sections\nThe file has ${lines.length} lines. Other workers will read the section index first and then only the sections they need, so the split and the descriptions must be useful.\n\n${rules}\n\n## ${rel}, lines ${s}-${e} (line numbers on the left are not part of the code)\n${numbered(s, e)}`);
      s = e + 1;
    }
  } else if (need.need === 'split') {
    let n = 1;
    for (const r of need.oversized) write(n++, { 'secmode': 'split', 'secfrom': r.start + 1, 'secto': r.end - 1 }, `# Divide the section "${r.name}" of ${rel} into sub-sections\nThe section "${r.name}" (${r.desc || 'no description'}) spans lines ${r.start}-${r.end} (${r.lines} lines) and is too long. List sub-sections strictly inside lines ${r.start + 1}-${r.end - 1}.\n\n${rules}\n\n## ${rel}, lines ${r.start}-${r.end}\n${numbered(r.start, r.end)}`);
  } else if (need.need === 'describe') {
    let n = 1;
    const todo = regionsOf(text).filter(r => !r.desc);
    for (let i = 0; i < todo.length; i += 25) {
      const part = todo.slice(i, i + 25);
      write(n++, { 'secmode': 'describe' }, `# Describe sections of ${rel}\nFor each section below write one line: \`label | description\` (the label exactly as given; description at most 15 words: what the code does and what it is for). Nothing else.\n\n${part.map(r => `## "${r.name}" (lines ${r.start}-${r.end}, ${r.lines} lines); first lines:\n${numbered(r.start, Math.min(r.end, r.start + 30))}`).join('\n\n')}`);
    }
  }
  return tasks;
}
// Run the sectioner on files (one file at a time; its chunk tasks run in parallel, then lc inserts the markers).
async function runSectioner(cfg, root, rels, log = console.log) {
  const o = secOpts(cfg), opts = coordOpts(cfg), agent = 'sectioner';
  const done = [];
  for (const rel of rels) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    const raw0 = fs.readFileSync(abs, 'utf8');
    const text0 = normEol(raw0);
    if (!sectionNeeds(text0, o).need) continue;
    const chk = await coord.updateBoard(root, HOME, opts, b => coord.checkAndClaimFiles(b, agent, [rel], 'sectioner: labeled sections'));
    if (!chk.ok) { log(`sections: ${rel} is held by ${chk.holders.join('; ')}: left for later`); continue; }
    try {
      const dir = path.join(root, '.lc', 'sections', `${rel.replace(/[\\/:]/g, '_')}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}`);
      fs.mkdirSync(dir, { recursive: true });
      const tasks = sectionTasks(root, rel, text0, o, dir);
      log(`sections: ${rel}: ${tasks.length} task(s) (${sectionNeeds(text0, o).need})`);
      const res = await pool(tasks, Math.min(tasks.length, 4), t => runTask(cfg, t, root, agent).catch(e => save(paths(t), { task: t, status: 'ERROR', error: String(e.message || e) })));
      const applied = [], dropped = [], plans = [], describe = [];
      for (let i = 0; i < tasks.length; i++) {
        const meta = parseTask(fs.readFileSync(tasks[i], 'utf8')).meta;
        const answer = fs.existsSync(paths(tasks[i]).out) ? fs.readFileSync(paths(tasks[i]).out, 'utf8') : '';
        if (!res[i] || res[i].status !== 'OK' || !answer.trim()) { log(`  ${path.basename(tasks[i])}: ${res[i]?.status || 'ERROR'} (skipped)`); continue; }
        if (meta.secmode === 'describe') { describe.push(answer); continue; }
        // every plan uses the ORIGINAL line numbers; chunks are disjoint, so all are applied in one pass
        const plan = parseSectionPlan(answer);
        const inRange = plan.filter(p => p.start >= +meta.secfrom && p.end <= +meta.secto);
        if (inRange.length < plan.length) dropped.push(`${plan.length - inRange.length} outside lines ${meta.secfrom}-${meta.secto}`);
        plans.push(...inRange);
      }
      let text = text0;
      if (plans.length) { const r = applySectionPlan(text0, plans, { rel }); text = r.text; applied.push(...r.applied); dropped.push(...r.dropped); }
      for (const answer of describe) {
        const want = new Map(answer.split('\n').map(l => /^\s*[-*]?\s*([^|]+?)\s*\|\s*(.+?)\s*$/.exec(l)).filter(Boolean).map(m => [m[1].toLowerCase().replace(/^"|"$/g, ''), m[2].replace(/\s+/g, ' ').slice(0, 140)]));
        const ls = text.split('\n');
        for (const r of regionsOf(text)) if (!r.desc && want.has(r.name.toLowerCase())) { ls[r.start - 1] = ls[r.start - 1].replace(/#region\b.*?(\s*(?:\*\/\}?|-->))?\s*$/, (m0, tail) => `#region ${r.name}: ${want.get(r.name.toLowerCase())}${tail || ''}`); applied.push(`${r.name} (described)`); }
        text = ls.join('\n');
      }
      const bad = regionsOf(text).some(r => r.unclosed) || text.split('\n').filter(l => ENDREGION_RE.test(l)).length !== regionsOf(text).length;
      if (bad || !markersOnly(text0, text)) { log(`sections: ${rel}: result failed validation (markers unbalanced or code changed): nothing written`); continue; }
      if (text === text0) { log(`sections: ${rel}: nothing to write${dropped.length ? ` (${dropped.length} proposals dropped: ${dropped.slice(0, 3).join('; ')})` : ''}`); continue; }
      // write under the claim; keep the file's own line endings and BOM
      const crlf = /\r\n/.test(raw0), bom = raw0.startsWith('﻿');
      fs.writeFileSync(abs, (bom ? '﻿' : '') + (crlf ? text.replace(/\n/g, '\r\n') : text));
      const nd = sectionNeeds(text, o);
      log(`sections: ${rel}: ${applied.length} added, ${dropped.length} dropped${dropped.length ? ' (' + dropped.slice(0, 3).join('; ') + ')' : ''}; now ${regionsOf(text).length} sections${nd.need ? ` (still needs: ${nd.need})` : ''}`);
      done.push(rel);
    } finally { await coord.updateBoard(root, HOME, opts, b => coord.releaseIn(b, agent, [rel])).catch(() => {}); }
  }
  return done;
}
// After lc apply: files that now need sections are queued; one detached sectioner works through the queue.
const secQueuePath = root => path.join(root, '.lc', 'sections', 'pending.json');
function queueSections(cfg, root, rels) {
  const o = secOpts(cfg);
  if (!o.auto) return;
  const ext = new RegExp(o.exts, 'i');
  const need = rels.filter(rel => { if (!ext.test(rel)) return false; try { return !!sectionNeeds(normEol(fs.readFileSync(path.join(root, rel), 'utf8')), o).need; } catch { return false; } });
  if (!need.length) return;
  const q = secQueuePath(root);
  fs.mkdirSync(path.dirname(q), { recursive: true });
  let cur = []; try { cur = JSON.parse(fs.readFileSync(q, 'utf8')); } catch {}
  fs.writeFileSync(q, JSON.stringify([...new Set([...cur, ...need])]));
  const lock = path.join(HOME, 'state', 'sectioner.pid');
  try { const pid = +fs.readFileSync(lock, 'utf8'); if (pid) { process.kill(pid, 0); return; } } catch {}
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'sections', 'fix', '--pending', '--root', root], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  fs.writeFileSync(lock, String(child.pid));
}

// ---------- digest: one compact screen per wave for the orchestrator ----------
const hashStr = s => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
// What a lead should do with a failed task (chat reviews 2026-11-09: leads re-ran overflowed/truncated tasks unchanged).
export function nextStepHint(r) {
  const err = `${r.error || ''} ${r.notes || ''}`;
  if (/CONTEXT-OVERFLOW|context size has been exceeded/i.test(err)) return 'too much input: split the task along a seam or cut its @includes/explore scope (name the exact section/function); never re-run unchanged';
  if (r.status === 'TRUNCATED') return `output too big: split into two tasks (e.g. types/presentational part, then wiring); raw output: lc show ${r.task || '<task>'} --out`;
  if (r.status === 'CLAIMED') return 'allow: names a file another agent holds: claim a free section (lc sections show <file>; lc claim <file>#<label>) and allow only that, or drop the item and escalate';
  if (ws.effStatus(r) === 'NOOP') return 'the writer says nothing needs changing: confirm the goal is already met (drop the task) or re-brief what is missing';
  if (r.status === 'NO_EDITS' || r.status === 'BLOCKED') return 'read its notes (lc show <task> --out); the brief lacked a pointer or decision: add it, then re-run';
  if (r.status === 'FAIL' || r.status === 'PARTIAL') return 'SEARCH blocks did not anchor: name the function/section in the brief (or @include the exact range) and re-run, or lc reply with the failing anchor';
  return '';
}
export function digestWave(dir, out = {}) {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.result.json')).sort();
  const lines = [], full = [], skim = [];
  out.ready = []; // task files that passed everything (settle applies these)
  out.full = full;
  let tok = 0;
  for (const f of files) {
    const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const name = f.replace('.result.json', '');
    tok += r.tokens || 0;
    if (r.v3) {
      const hz = r.v3.haiku || {};
      lines.push(`${name.padEnd(30)} ${(r.role || '').padEnd(8)} ${r.v3.verdict.padEnd(9)} ${r.files ? `${r.files.length}f +${r.add} -${r.del}` : ''}${r.applied ? '  [applied]' : ''}  writer ${r.v3.writerCalls} call(s) ${r.v3.writerTokens} tok, ${r.v3.fixRounds} fix round(s)${r.v5?.formatRetries ? ', format retry x' + r.v5.formatRetries : ''}, verifier ${r.v3.verifierRounds} round(s) ${hz.cost != null ? '$' + hz.cost.toFixed(3) : ''}`);
      if (r.attempts) lines.push(`    attempts ${r.attempts.n}/${r.attempts.max}${r.attempts.n >= r.attempts.max ? ' (budget used: lc reply/retry --attempts N after changing the brief)' : ''}`);
      for (const l of String(r.v3.note || '').split('\n').filter(Boolean).slice(0, 8)) lines.push('    ' + l.slice(0, 220));
      if (r.v3.checks?.length) lines.push('    checks: ' + r.v3.checks.join(', '));
      if (r.applied) continue;
      if (r.status === 'OK' && r.files?.length) { skim.push(name + ' (checker PASS)'); out.ready.push(path.join(dir, name + '.md')); }
      else if (r.status === 'NOOP') full.push(`${name} (NOOP: the writer says nothing needs changing; lead decides: read ${r.v3.noteFile || 'the note'})`);
      else full.push(`${name} (ESCALATE: read ${r.v3.noteFile || 'the note'})`);
      continue;
    }
    const c = r.checks || {};
    const lensTxt = Object.entries(c).map(([k, v]) => `${k} ${v.verdict}`).join(', ');
    const big = (r.add || 0) + (r.del || 0);
    lines.push(`${name.padEnd(30)} ${(r.role || '').padEnd(8)} ${ws.effStatus(r).padEnd(9)} ${r.files ? `${r.files.length}f +${r.add} -${r.del}` : ''}${lensTxt ? '  checks: ' + lensTxt : ''}${r.applied ? '  [applied]' : ''}`);
    for (const [k, v] of Object.entries(c)) for (const fd of (v.findings || []).filter(x => /^\[(high|medium)\]/i.test(x)).slice(0, 3)) lines.push(`    ${k}: ${fd.slice(0, 180)}`);
    if (r.notes && r.status !== 'OK') lines.push(`    notes: ${r.notes.split('\n')[0].slice(0, 160)}`);
    if (/LC CHECK:/.test(r.notes || '')) lines.push(`    ${(/LC CHECK:[^\n]*/.exec(r.notes) || [''])[0].slice(0, 170)}`);
    if (r.verify) lines.push(r.verify.error ? `    sandbox checks: could not run (${r.verify.error.slice(0, 120)})`
      : `    sandbox checks: ${r.verify.pass ? 'PASS' : 'FAIL'} after ${r.verify.rounds} round(s): ${(r.verify.results || []).map(x => `${x.command} ${x.exit === 0 ? 'ok' : x.preexisting ? 'pre-existing fail (BLIND: already fails on the base tree, so new failures in it are invisible)' : 'FAIL'}`).join(', ')}`);
    const af = r.autofix;
    let afApplied = false;
    if (af) try { afApplied = !!JSON.parse(fs.readFileSync(paths(path.join(dir, af.task)).result, 'utf8')).applied; } catch {}
    const afOk = af && af.status === 'OK' && af.verify !== 'FAIL' && Object.values(af.checks || {}).length && Object.values(af.checks).every(v => v === 'PASS');
    if (af) {
      lines.push(`    ${af.via === 'triage' ? 'triage result' : 'autofix'} -> ${af.task}: ${af.status}${af.verify ? ', sandbox ' + af.verify : ''}, review ${Object.entries(af.checks || {}).map(([k, v]) => `${k} ${v}`).join('/') || '-'}${afOk ? '  => apply THIS task instead' : ''}`);
      for (const fd of (af.findings || []).slice(0, 2)) lines.push(`      ${fd.slice(0, 170)}`);
    }
    if (r.role === 'attacker' && r.verdict) lines.push(`    ${r.verdict}${r.severity ? ' ' + r.severity : ''}: ${r.evidence || '(no evidence line)'}`);
    if (r.qa?.line) lines.push('    ' + r.qa.line);
    if (r.role === 'hunter' && r.suspicious) for (const s of r.suspicious.slice(0, 5)) lines.push(`    [S${s.n}][${s.severity}] ${s.text.slice(0, 170)}`);
    if (r.error) lines.push(`    ! ${String(r.error).slice(0, 180)}`);
    for (const e of (r.errors || []).slice(0, 2)) lines.push(`    ! ${(e.file ? e.file + ': ' : '') + e.error}`.slice(0, 180));
    const hint = nextStepHint(r);
    if (hint) lines.push(`    NEXT: ${hint}`);
    const tr = r.triage || [];
    for (const t of tr) lines.push(`    triage r${t.round}: ${t.action}${t.patchLines != null ? ' ' + t.patchLines + ' lines' : ''}: ${String(t.reason || '').slice(0, 110)}${t.outcome ? ' -> ' + t.outcome : ''}`);
    if (afApplied) { lines.push('    (the corrected task above is already applied)'); continue; }
    if (r.role !== 'reviewer' && !r.applied) {
      if (r.splitTasks?.length) {
        for (const st of r.splitTasks) {
          let sr = {}; try { sr = JSON.parse(fs.readFileSync(paths(path.join(dir, st.task)).result, 'utf8')); } catch {}
          lines.push(`    split -> ${st.task}: ${sr.status || st.status}${sr.applied ? ' [applied]' : ''}`);
          if (sr.applied) continue;
          if (lv2.triageClean(sr)) { skim.push(`${st.task} (split sub-task, clean)`); out.ready.push(path.join(dir, st.task)); } else full.push(`${st.task} (split sub-task: ${lv2.needsTriage(sr) || sr.status})`);
        }
        continue;
      }
      const esc = tr.find(t => t.action === 'escalate');
      if (esc) { full.push(`${af ? af.task : name} (ESCALATED by triage: ${String(esc.reason).slice(0, 140)})`); continue; }
    }
    if (r.role === 'reviewer' || r.applied) continue;
    if (!r.files?.length) { if (r.status !== 'OK') full.push(`${name} (${ws.effStatus(r)}: no diff, see notes${ws.effStatus(r) === 'NOOP' ? '; writer says nothing needs changing: confirm the goal is met or re-brief' : ''})`); continue; }
    const verdicts = Object.values(c).map(v => v.verdict);
    const rep = r.report;
    if (rep) lines.push(rep.deterministic ? `    sign-off: ${rep.verdict} (${rep.reason})${rep.for && rep.for !== path.basename(r.task || '') ? `  [for ${rep.for}]` : ''}` : `    report -> ${rep.file}: ${rep.verdict}${rep.reason ? ' (' + rep.reason + ')' : ''}${rep.for && rep.for !== path.basename(r.task || '') ? `  [for ${rep.for}]` : ''}`);
    if (rep && rep.verdict === 'NEEDS-LEAD') { full.push(`${rep.for || name} (report NEEDS-LEAD: read ${rep.file}, then the diff)`); continue; }
    // A gate that already failed on the base tree cannot see this change's failures: never auto-sign-off (fac w12/01-tick shipped a regression this way).
    const blind = (r.verify?.results || []).filter(x => x.exit !== 0 && x.preexisting).map(x => x.command);
    if (blind.length) { const bd = (r.verify.results || []).filter(x => x.exit !== 0 && x.preexisting && x.blindDelta?.length).map(x => `${x.command} output differs from base:\n      ${x.blindDelta.join('\n      ')}`);
      full.push(`${name} (gate BLIND: ${blind.join(', ')} already fails on the base tree, so it cannot show this change's regressions. YOU must run the focused sim(s) for this change (lc sh --explain -- "npm run sim <name>") and put the result in your report; never sign off on a BLIND gate alone)${bd.length ? '\n    ' + bd.join('\n    ') : ''}`); continue; }
    if (rep && rep.verdict === 'READY' && (!af || afOk) && !(r.verify && !r.verify.error && !r.verify.pass && !af)) {
      if (hashStr(name) % 4 === 0) full.push(`${rep.for || name} (report READY; random spot-check of the diff)`); else { skim.push(`${rep.for || name} (${rep.deterministic ? 'sign-off READY: ' + rep.reason : 'report READY: read ' + rep.file + ', sign off'})`); out.ready.push(path.join(dir, rep.for || name + '.md')); }
      continue;
    }
    if (af) { // the corrected follow-up is what matters now
      if (afOk) { if (hashStr(name) % 4 === 0) full.push(`${af.task} (autofixed; random spot-check)`); else { skim.push(`${af.task} (autofixed)`); out.ready.push(path.join(dir, af.task)); } }
      else full.push(`${af.task} (autofix: ${af.status}${af.verify === 'FAIL' ? ', sandbox FAIL' : ''}, review ${Object.values(af.checks || {}).join('/') || '-'})`);
      continue;
    }
    const reason = r.status !== 'OK' ? r.status : r.verify && !r.verify.error && !r.verify.pass ? 'sandbox checks FAIL' : !verdicts.length ? 'not reviewed' : verdicts.some(v => v !== 'PASS') ? 'review ' + verdicts.join('/') : big > 500 ? 'large diff' : '';
    if (reason) full.push(`${name} (${reason})`);
    else if (hashStr(name) % 4 === 0) full.push(`${name} (random spot-check of a PASS)`);
    else { skim.push(name); out.ready.push(path.join(dir, name + '.md')); }
  }
  return [...lines, '',
    `READ FULLY: ${full.length ? full.join(', ') : 'none'}`,
    `SKIM / SIGN OFF (checks, reviews and report fine): ${skim.length ? skim.join(', ') : 'none'}`,
    `-- ${files.length} task(s), ${tok} local tokens`].join('\n');
}

// ---------- memory: learn from a finished wave ----------
// Evidence = what went wrong and how it was corrected (failed edits, review findings, the engineer's lc reply
// feedback, retries, worker notes). Waves where nothing went wrong are skipped (nothing to learn, no compute).
export function waveEvidence(dir) {
  if (!fs.existsSync(dir)) return { text: '', signal: false, files: [] };
  const parts = [], files = new Set();
  let signal = false;
  const retryDir = path.join(dir, 'retry');
  const retries = fs.existsSync(retryDir) ? fs.readdirSync(retryDir).filter(f => /\.(r|v)\d+\.md$/.test(f)) : [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.result.json')).sort()) {
    let r; try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (TEXT_ROLES.has(r.role)) continue;
    const name = f.replace('.result.json', '');
    const briefFile = path.join(dir, name + '.md');
    const brief = fs.existsSync(briefFile) ? stripFront(fs.readFileSync(briefFile, 'utf8')).split('\n').slice(0, 25).join('\n').slice(0, 1500) : '';
    const lines = [`## Task ${name} (${r.role}, status ${r.status}${r.applied ? ', applied' : ''}${r.repairs ? `, ${r.repairs} automatic repair round(s)` : ''})`, brief];
    for (const x of r.files || []) files.add(x.rel);
    for (const a of r.allow || []) files.add(String(a).split('#')[0]);
    if (r.status !== 'OK') signal = true;
    if (r.repairs) signal = true;
    for (const e of (r.errors || []).slice(0, 3)) { signal = true; lines.push(`- failed edit: ${(e.file ? e.file + ': ' : '') + String(e.error).slice(0, 300)}`); }
    for (const [lens, v] of Object.entries(r.checks || {})) for (const fd of (v.findings || []).filter(x => /^\[(high|medium)\]/i.test(x)).slice(0, 3)) { signal = true; lines.push(`- reviewer (${lens}, ${v.verdict}): ${fd.slice(0, 300)}`); }
    if (r.notes && r.status !== 'OK') lines.push(`- worker notes: ${r.notes.slice(0, 300)}`);
    for (const rf of retries.filter(x => x.startsWith(name + '.'))) {
      signal = true;
      const body = stripFront(fs.readFileSync(path.join(retryDir, rf), 'utf8')).trim();
      let rs = ''; try { rs = JSON.parse(fs.readFileSync(path.join(retryDir, rf.replace(/\.md$/, '.result.json')), 'utf8')).status; } catch {}
      lines.push(/\.r\d+\.md$/.test(rf) ? `- engineer feedback (${rf}${rs ? ', retry ' + rs : ''}): ${body.slice(0, 500)}` : `- retried with review findings (${rf}${rs ? ', ' + rs : ''})`);
    }
    parts.push(lines.join('\n'));
  }
  return { text: parts.join('\n\n').slice(0, 14000), signal, files: [...files] };
}

async function learnWave(cfg, dir, root, agentFlag, force) {
  if (lib.memoryVersion(cfg) === 2) return learnWaveV2(cfg, dir, root);
  const ev = waveEvidence(dir);
  if (!ev.text) return { summary: 'nothing to learn (no task results)' };
  if (!ev.signal && !force) return { summary: 'nothing to learn (wave went cleanly)' };
  const existing = mem.retrieve(root, { allow: ev.files, text: ev.text }, 6000);
  const ldir = path.join(root, '.lc', 'memory');
  fs.mkdirSync(ldir, { recursive: true });
  const f = path.join(ldir, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${path.basename(dir)}.md`);
  fs.writeFileSync(f, `---\nrole: memory\nexplore: off\nthink: on\n---\n# Evidence from wave ${path.relative(root, dir).replace(/\\/g, '/')}\n${ev.text}\n\n# Existing memory entries for these topics and files (ids in brackets)\n${existing.text || '(none yet)'}\n`);
  const r = await runTask(cfg, f, root, agentFlag);
  const answer = fs.existsSync(paths(f).out) ? fs.readFileSync(paths(f).out, 'utf8') : '';
  const ops = mem.extractOps(answer);
  if (!ops) return { summary: `learn produced no valid JSON (${r.status}); see ${path.relative(process.cwd(), paths(f).out)}` };
  const res = mem.applyOps(root, ops, path.relative(path.join(root, '.lc'), dir).replace(/\\/g, '/'), cfg.memory || {});
  return { summary: `${res.applied.length} applied (${res.applied.map(a => a.op).join(', ') || 'none'}), ${res.rejected.length} rejected${res.rejected.length ? ': ' + res.rejected.map(x => x.reason).join('; ') : ''}; ${r.tokens || 0} local tokens` };
}

// memory.version 2: episodes from the wave's recorded artefacts -> library evidence + proposals (no wave-level model call)
async function learnWaveV2(cfg, dir, root) {
  const sum = libt.importEpisodes(root, { home: HOME, waveDir: path.resolve(dir) });
  let ex = 0, pend = 0, errs = 0;
  for (const f of sum.files) { const r = await lib.learnFromEpisode(root, f, cfg, { home: HOME }); if (r.error) errs++; else { ex++; pend = r.pending ?? pend; } }
  return { summary: `library: ${sum.episodes} episodes (${sum.exchanges} exchanges), ${ex} learned, ${errs} errors, ${pend} pending` };
}
lib.setBuilderRunner(async (body, { root, task }) => {
  const cfg = loadConfig();
  const ldir = path.join(root, '.lc', 'library');
  fs.mkdirSync(ldir, { recursive: true });
  const f = path.join(ldir, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${String(task || 'ep').replace(/[^\w.-]/g, '_')}.md`);
  fs.writeFileSync(f, `---\nrole: builder\nexplore: off\nthink: on\n---\n${body}`);
  await runTask(cfg, f, root, 'library');
  return fs.existsSync(paths(f).out) ? fs.readFileSync(paths(f).out, 'utf8') : '';
});

// Does the RUNNING server accept images? (llama-server reports its modalities on /props.)
async function visionReady(cfg) {
  if (fleet.enabled(cfg)) return fleet.anyModelUp(cfg, HOME, { vision: true }); // fleet-hooks
  try {
    const r = await fetch(cfg.baseUrl + '/props', { headers: { authorization: 'Bearer ' + cfg.apiKey }, signal: AbortSignal.timeout(3000) });
    if (!r.ok) return false;
    const j = await r.json();
    return !!(j.modalities?.vision ?? j.vision);
  } catch { return false; }
}

// JUnit XML from a file or every *.xml in a folder (one level).
function junitFrom(f) {
  const files = fs.statSync(f).isDirectory() ? fs.readdirSync(f).filter(x => x.endsWith('.xml')).map(x => path.join(f, x)) : [f];
  const parts = files.map(x => kit.parseJUnit(fs.readFileSync(x, 'utf8')));
  return parts.reduce((a, r) => ({ total: a.total + r.total, passed: a.passed + r.passed, failed: a.failed + r.failed, errors: a.errors + r.errors, skipped: a.skipped + r.skipped, cases: [...a.cases, ...r.cases] }), { total: 0, passed: 0, failed: 0, errors: 0, skipped: 0, cases: [] });
}

// ---------- in-VM tools for the local model ----------
// VM creation, limits and isolation live in the VM broker (vm/broker/); these are only lc-side settings
// (lease lifetime, output caps, tool budget).
function vmOpts(cfg) { return { ...vmm.VM_DEFAULTS, ...(cfg.vm || {}) }; }
function makeVmTools(cfg, name, root, who = {}) {
  const o = vmOpts(cfg);
  const st = { calls: 0, log: [] };
  const cap = t => (t.length > o.maxOutputChars ? t.slice(0, 2000) + `\n... [${t.length - o.maxOutputChars} chars cut] ...\n` + t.slice(-(o.maxOutputChars - 2000)) : t);
  const defs = [
    { type: 'function', function: { name: 'vm_exec', description: 'Run a PowerShell command inside the isolated test VM (no network). Returns output and __EXIT__ code.', parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_sec: { type: 'integer' } }, required: ['command'] } } },
    { type: 'function', function: { name: 'vm_copy_in', description: 'Copy a file or folder from the repository (path relative to the repo root, e.g. build/x64/driver) into the VM under C:/lc/in/.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'vm_read', description: 'Read lines of a text file inside the VM (logs, test output).', parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, max_lines: { type: 'integer' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'vm_reset', description: 'Restore the clean checkpoint of the VM (after a crash or before a test that needs a pristine system).', parameters: { type: 'object', properties: {} } } },
    WAIT_TOOL,
  ];
  async function call(n, raw) {
    st.calls++;
    let a = {}; try { a = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch { return 'invalid JSON arguments'; }
    let res;
    if (n === 'vm_exec') res = await vmb.exec(name, String(a.command || ''), Math.min(+a.timeout_sec || o.execTimeoutSec, o.execTimeoutSec));
    else if (n === 'vm_read') {
      const start = Math.max(1, +a.start_line || 1), max = Math.min(Math.max(1, +a.max_lines || 200), 400);
      res = await vmb.exec(name, `Get-Content -LiteralPath '${String(a.path || '').replace(/'/g, "''")}' | Select-Object -Skip ${start - 1} -First ${max}`, 120);
    } else if (n === 'vm_copy_in') {
      const rel = String(a.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
      const abs = path.resolve(root, rel);
      let real = ''; try { real = fs.realpathSync(abs); } catch { return `not found: ${rel}`; }
      if (rel.split('/').includes('..') || !(real === root || real.startsWith(root + path.sep)) || isDenied(rel) || /^(\.git|\.lc|\.lcmem)(\/|$)/.test(rel)) return `refused: ${rel} (only repository files, no secrets/.git/.lc)`;
      const guest = `C:\\lc\\in\\${path.basename(real)}`;
      res = await vmb.copyIn(name, real, guest, f => { const r = path.relative(root, f).replace(/\\/g, '/'); return !isDenied(r) && !r.split('/').some(s => ['.git', '.lc', '.lcmem'].includes(s)); });
      if (res.ok) res.out = `copied to ${guest}`;
    } else if (n === 'vm_reset') res = await vmb.op({ op: 'reset', name }, 600e3);
    else if (n === 'wait') return waitTool(raw);
    else return `unknown tool ${n}`;
    const text = cap(`${res.out || ''}${res.err ? '\nSTDERR: ' + res.err : ''}`.trim() || (res.ok ? 'ok' : 'failed'));
    st.log.push({ tool: n, args: a, ok: res.ok, result: text.split('\n')[0].slice(0, 160) });
    // Machine-wide audit trail of everything the local model did inside VMs (lc vm log).
    try { fs.appendFileSync(vmm.auditPath(HOME), JSON.stringify({ t: new Date().toISOString(), vm: name, agent: who.agent || '', task: who.task || '', tool: n, args: a, ok: res.ok, result: text.slice(0, 300) }) + '\n'); } catch {}
    return text;
  }
  return { defs, call, state: st };
}

// ---------- the model's browser, inside a leased lc VM ----------
// The VM (no network adapter) holds a copy of node + puppeteer-core + browsertools.mjs (lc vm browser-prep). On the
// first tool call the task's `serve:` folder is copied in and served on the guest's loopback, and vm/guest/drive.mjs
// starts headless Edge limited to that origin. Every browser_* call is one `vm exec` through the broker; screenshots
// are copied out as files. close() resets the VM to its clean checkpoint (browser, site and shots gone).
const BROWSER_VM_URL = 'http://localhost:4173';
const GB = 'C:\\lc\\browser';
const psq1 = s => `'${String(s).replace(/'/g, "''")}'`;
const guestStart = cmdLine => `$null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psq1(cmdLine)}; CurrentDirectory = '${GB}' }`;
// Wait until a (re)started VM accepts commands (a cold boot takes ~30-90 s).
async function vmReady(name, maxMs = 300e3) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const r = await vmb.exec(name, "'LC-READY'", 30);
    if (r.ok && /LC-READY/.test(r.out || '')) return true;
    await new Promise(res => setTimeout(res, 5000));
  }
  return false;
}
// Which node_modules copy a repo needs inside the VM: keyed by its lockfile, so a dependency change asks for a new one.
export function depsKey(root) {
  const lock = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'package.json'].map(f => path.join(root, f)).find(f => fs.existsSync(f));
  return 'npm-' + (lock ? crypto.createHash('sha256').update(fs.readFileSync(lock)).digest('hex').slice(0, 12) : 'none');
}
// The source a VM build starts from: git's view of the working tree (tracked + untracked-not-ignored, so local
// uncommitted changes are included), minus secrets/.lc/node_modules, plus the STAGED (not yet applied) files of
// the tasks listed in `with:` (comma separated task.md paths).
export function buildSourceStage(root, withList) {
  const ls = spawnSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (ls.status !== 0) throw new Error('git ls-files failed: build mode needs a git repository');
  const dir = fs.mkdtempSync(path.join(HOME, 'state', 'vmsrc-'));
  const put = (src, rel) => { const t = path.join(dir, rel); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(src, t); };
  for (const rel of ls.stdout.split('\0').filter(Boolean)) {
    if (isDenied(rel) || /(^|\/)(\.lc|\.lcmem|node_modules)(\/|$)/.test(rel)) continue;
    const src = path.join(root, rel);
    try { if (fs.lstatSync(src).isFile()) put(src, rel); } catch {} // deleted-but-tracked files are skipped
  }
  const overlaid = [];
  for (const t of String(withList || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const tf = path.resolve(root, t);
    const res = JSON.parse(fs.readFileSync(paths(tf).result, 'utf8'));
    for (const f of res.files || []) {
      const rel = String(f.rel).replace(/\\/g, '/');
      if (rel.split('/').includes('..') || path.isAbsolute(rel) || isDenied(rel)) continue;
      const staged = path.resolve(path.dirname(tf), f.staged);
      if (!fs.existsSync(staged)) throw new Error(`staged file missing for ${t}: ${rel}`);
      put(staged, rel);
    }
    overlaid.push(t);
  }
  return { dir, overlaid };
}

// ---------- live dev server inside a VM (hot reload) ----------
// lc vm live start: working tree -> C:\lc\src in the VM, stored node_modules linked, `npm run <script>` (vite dev)
// started there. lc vm live sync: only changed files are pushed (by content hash), deleted ones removed; the dev
// server hot-reloads them. browsertest tasks with `live: on` attach to it. State: state/live-<vm>.json.
const livePath = name => path.join(HOME, 'state', `live-${name}.json`);
export const readLive = name => { try { return JSON.parse(fs.readFileSync(livePath(name), 'utf8')); } catch { return null; } };
const writeLive = (name, s) => { fs.mkdirSync(path.dirname(livePath(name)), { recursive: true }); fs.writeFileSync(livePath(name), JSON.stringify(s, null, 1)); };
function manifestOf(dir) {
  const m = {};
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const abs = path.join(dir, f);
    if (fs.statSync(abs).isFile()) m[f.replace(/\\/g, '/')] = crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
  }
  return m;
}
// Push the difference between what the VM has (state.manifest) and working tree + `withList` overlays.
async function liveSync(name, withList = '') {
  const st = readLive(name);
  if (!st) throw new Error(`no live server for ${name}: lc vm live start ${name.replace(/^lc-/, '')} --repo <path>`);
  const stage = buildSourceStage(st.repo, withList);
  try {
    const want = manifestOf(stage.dir), had = st.manifest || {};
    const changed = Object.keys(want).filter(f => want[f] !== had[f]);
    const removed = Object.keys(had).filter(f => !(f in want));
    if (changed.length) {
      const up = path.join(stage.dir, '..', path.basename(stage.dir) + '-delta');
      for (const f of changed) { const t = path.join(up, f); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(path.join(stage.dir, f), t); }
      try { const c = await vmb.copyIn(name, up, 'C:\\lc\\src'); if (!c.ok) throw new Error(c.err); } finally { fs.rmSync(up, { recursive: true, force: true }); }
    }
    if (removed.length) {
      const list = removed.map(f => psq1('C:\\lc\\src\\' + f.replace(/\//g, '\\'))).join(',');
      await vmb.exec(name, `Remove-Item -LiteralPath ${list} -Force -ErrorAction SilentlyContinue`, 120);
    }
    writeLive(name, { ...st, manifest: want, syncedAt: new Date().toISOString(), overlay: stage.overlaid });
    return { changed: changed.length, removed: removed.length, overlaid: stage.overlaid };
  } finally { fs.rmSync(stage.dir, { recursive: true, force: true }); }
}
async function liveStart(name, repo, script = 'dev', port = 5173) {
  const root = path.resolve(repo);
  if (!/^[\w:.-]+$/.test(script)) throw new Error('script must be an npm script name');
  const stage = buildSourceStage(root, '');
  try {
    const c = await vmb.copyIn(name, stage.dir, 'C:\\lc\\src');
    if (!c.ok) throw new Error(`copy failed: ${c.err}`);
    writeLive(name, { repo: root, script, port, manifest: manifestOf(stage.dir), startedAt: new Date().toISOString() });
  } finally { fs.rmSync(stage.dir, { recursive: true, force: true }); }
  const key = depsKey(root);
  const r = await vmb.exec(name, [
    `if (-not (Test-Path 'C:\\lc\\deps\\${key}\\node_modules')) { 'LC-NO-DEPS'; return }`,
    `if (-not (Test-Path C:\\lc\\src\\node_modules)) { cmd /c mklink /J C:\\lc\\src\\node_modules C:\\lc\\deps\\${key}\\node_modules | Out-Null }`,
    // restart = end any earlier live server first (its restart loop would otherwise hold the port)
    `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'live\\.cmd|npm-cli\\.js|vite' -and $_.CommandLine -notmatch 'drive\\.mjs' } | ForEach-Object { $null = Invoke-CimMethod -InputObject $_ -MethodName Terminate }`,
    // a .cmd wrapper so the detached dev server gets PATH (for "node" in scripts) and a log file
    // Polling watcher: Windows fs.watch dies with EBUSY when a sync replaces a watched file (seen with Vite).
    // The loop restarts the dev server if it still exits for any reason (log is appended, restarts counted).
    `Set-Content C:\\lc\\live.cmd -Encoding ascii -Value @('@echo off', 'set PATH=${GB};%PATH%', 'set NPM_CONFIG_UPDATE_NOTIFIER=false', 'set BROWSER=none', 'set CHOKIDAR_USEPOLLING=true', 'set CHOKIDAR_INTERVAL=300', 'set WATCHPACK_POLLING=true', 'cd /d C:\\lc\\src', 'type nul > C:\\lc\\live.log', ':run', '"${GB}\\node.exe" "${GB}\\npm\\bin\\npm-cli.js" run ${script} -- --host 127.0.0.1 --port ${port} --strictPort >> C:\\lc\\live.log 2>&1', 'echo [lc] dev server exited, restarting in 2 s >> C:\\lc\\live.log', 'ping -n 3 127.0.0.1 > nul', 'goto run')`,
    `$null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c C:\\lc\\live.cmd'; CurrentDirectory = 'C:\\lc\\src' }`,
    `$ok = $false; $t = (Get-Date).AddSeconds(120); do { Start-Sleep 2; try { $w = Invoke-WebRequest -UseBasicParsing http://127.0.0.1:${port}/ -TimeoutSec 5; $ok = $w.StatusCode -eq 200 } catch {} } while (-not $ok -and (Get-Date) -lt $t)`,
    `if ($ok) { 'LC-LIVE-UP' } else { 'LC-LIVE-DOWN'; Get-Content C:\\lc\\live.log -Tail 15 -ErrorAction SilentlyContinue }`].join('\n'), 200);
  if (/LC-NO-DEPS/.test(r.out || '')) throw new Error(`no node_modules for this project in ${name}: lc vm browser-prep ${name.replace(/^lc-/, '')} --repo ${root}`);
  if (!/LC-LIVE-UP/.test(r.out || '')) throw new Error(`dev server did not come up in the VM:\n${(r.out || r.err || '').slice(-1500)}`);
  return { port };
}

// ---------- check sandbox: the worker runs its own checks inside shared lc VMs ----------
// A coder/fixer/tester task's staged edits are copied into a per-slot workspace inside a "check VM" (no network,
// no GPU; registered with `lc vm check-prep <vm> --repo <path>`), the task's checks run there (default: the repo's
// typecheck script), and failures go back to the SAME worker conversation with a `run_command` tool for that
// workspace, until the checks pass or the round budget ends. Each check VM has `slotsPerVm` workspaces
// (C:\lc\ws\<n>, own node_modules junction); a slot is locked per task. Only code-type files are synced (the
// first sync copies them all, later ones only what changed, by content hash).
export const CHECK_DEFAULTS = { slotsPerVm: 4, timeoutSec: 300, maxRounds: 2, maxRuns: 6, maxOutputChars: 6000, maxFileMB: 3,
  include: '\\.(ts|tsx|js|jsx|mjs|cjs|json|css|scss|html|txt|md|yml|yaml|svg)$', exclude: ['dev-notes/'] };
const checkPoolPath = () => path.join(HOME, 'state', 'checkpool.json');
export const readCheckPool = () => { try { return JSON.parse(fs.readFileSync(checkPoolPath(), 'utf8')); } catch { return { vms: [] }; } };
const writeCheckPool = p => { fs.mkdirSync(path.dirname(checkPoolPath()), { recursive: true }); fs.writeFileSync(checkPoolPath(), JSON.stringify(p, null, 1)); };
const checkOpts = cfg => ({ ...CHECK_DEFAULTS, ...(cfg.check || {}) });
// The VMs of the pool that serve this repository.
export function checkVmsFor(root) {
  const r = path.resolve(root).toLowerCase();
  return (readCheckPool().vms || []).filter(v => (v.repos || []).some(x => path.resolve(x).toLowerCase() === r)).map(v => v.name);
}
// Files a check workspace gets: git's view of the working tree, code-type only, no secrets/.lc/node_modules.
export function checkFileList(root, o) {
  const ls = spawnSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (ls.status !== 0) throw new Error('git ls-files failed: checks need a git repository');
  const inc = new RegExp(o.include, 'i');
  return ls.stdout.split('\0').filter(rel => rel && inc.test(rel) && !isDenied(rel) && !/(^|\/)(\.lc|\.lcmem|node_modules)(\/|$)/.test(rel)
    && !(o.exclude || []).some(x => rel.startsWith(x)));
}
// Lock one free slot (atomic mkdir; a slot whose holder process died is taken over). Returns {vm, n, release} or null.
async function acquireCheckSlot(vms, o, owner, waitMs = 15 * 60e3) {
  const dir = path.join(HOME, 'state', 'checkslots');
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  for (;;) {
    for (const vm of vms) for (let n = 1; n <= o.slotsPerVm; n++) {
      const lock = path.join(dir, `${vm}-${n}.lock`);
      try { fs.mkdirSync(lock); } catch {
        let pid = 0; try { pid = +fs.readFileSync(path.join(lock, 'pid'), 'utf8'); } catch {}
        let alive = false; try { if (pid) { process.kill(pid, 0); alive = true; } } catch {}
        if (alive || (!pid && Date.now() - fs.statSync(lock).mtimeMs < 60e3)) continue;
        fs.rmSync(lock, { recursive: true, force: true });
        try { fs.mkdirSync(lock); } catch { continue; }
      }
      fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
      fs.writeFileSync(path.join(lock, 'owner'), owner);
      return { vm, n, lock, manifest: path.join(dir, `${vm}-${n}.manifest.json`), release: () => fs.rmSync(lock, { recursive: true, force: true }) };
    }
    if (Date.now() - t0 > waitMs) return null;
    await new Promise(r => setTimeout(r, 3000));
  }
}
// PowerShell that lists the files really present in a workspace as "rel|bytes" lines (junctions such as node_modules are not entered).
export const wsListScript = ws => String.raw`$w='${ws}'; 'LC-LIST-BEGIN'; function L($d){ foreach($e in [IO.Directory]::EnumerateFileSystemEntries($d)){ $a=[int][IO.File]::GetAttributes($e); if($a -band 16){ if((($a -band 1024) -eq 0) -and ([IO.Path]::GetFileName($e) -ne 'node_modules')){ L $e } } else { $e.Substring($w.Length+1).Replace('\','/') + '|' + (New-Object IO.FileInfo $e).Length } } }; L $w; 'LC-LIST-END'`;
export function parseWsList(out) {
  const m = /LC-LIST-BEGIN\r?\n([\s\S]*?)LC-LIST-END/.exec(String(out || ''));
  if (!m) return null;
  const map = {};
  for (const l of m[1].split(/\r?\n/)) { const i = l.lastIndexOf('|'); if (i > 0) map[l.slice(0, i)] = +l.slice(i + 1); }
  return map;
}
// Which wanted files must be copied again (missing or wrong size in the workspace although the manifest says they are there)
// and which stale code files exist only in the workspace. include/exclude: the code-file filter of checkFileList.
export function verifyWorkspace(want, sizes, remote, o) {
  if (!remote) return { redo: [], extra: [] };
  const redo = Object.keys(want).filter(f => remote[f] === undefined || (sizes[f] !== undefined && remote[f] !== sizes[f]));
  const inc = new RegExp(o.include, 'i');
  const extra = Object.keys(remote).filter(f => !(f in want) && f !== '.lcws-id' && inc.test(f) && !(o.exclude || []).some(x => f.startsWith(x)));
  return { redo, extra };
}
// Make slot workspace = working tree (code files) + `overlay` (rel -> text, the task's staged edits).
async function syncCheckSlot(slot, root, o, overlay) {
  const ws = `C:\\lc\\ws\\${slot.n}`;
  const want = {}, sizes = {};
  for (const rel of checkFileList(root, o)) {
    const abs = path.join(root, rel);
    try { const st = fs.statSync(abs); if (!st.isFile() || st.size > o.maxFileMB * 1048576) continue; sizes[rel] = st.size; want[rel] = crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex'); } catch {}
  }
  const baseHash = crypto.createHash('sha1').update(JSON.stringify(Object.entries(want).sort())).digest('hex');
  for (const [rel, text] of Object.entries(overlay)) { want[rel] = crypto.createHash('sha1').update(text).digest('hex'); sizes[rel] = Buffer.byteLength(text); }
  let had = {}, id = '';
  try { const m = JSON.parse(fs.readFileSync(slot.manifest, 'utf8')); if (path.resolve(m.root).toLowerCase() === path.resolve(root).toLowerCase()) { had = m.files || {}; id = m.id || ''; } } catch {}
  // The workspace carries an id: if the VM was reset or the folder deleted, everything is copied again.
  const key = depsKey(root);
  const probe = await vmb.exec(slot.vm, [
    `New-Item -ItemType Directory -Force '${ws}' | Out-Null`,
    `if (-not (Test-Path 'C:\\lc\\deps\\${key}\\node_modules')) { 'LC-NO-DEPS' }`,
    `if (-not (Test-Path '${ws}\\node_modules')) { cmd /c mklink /J '${ws}\\node_modules' 'C:\\lc\\deps\\${key}\\node_modules' | Out-Null }`,
    `'LC-ID=' + (Get-Content -LiteralPath '${ws}\\.lcws-id' -ErrorAction SilentlyContinue)`,
    wsListScript(ws)].join('\n'), 120);
  if (/LC-NO-DEPS/.test(probe.out || '')) throw new Error(`no node_modules for this repo in ${slot.vm}: lc vm browser-prep ${slot.vm.replace(/^lc-/, '')} --repo ${root}`);
  if (!id || !(probe.out || '').includes('LC-ID=' + id)) { had = {}; id = crypto.randomBytes(6).toString('hex'); }
  // Trust the manifest only where the workspace really has the file (right size): the manifest alone drifted from the VM
  // (a file missing in slot 1 for a day gave false typecheck FAILs while the manifest said it was synced).
  const vfy = verifyWorkspace(want, sizes, Object.keys(had).length ? parseWsList(probe.out) : null, o);
  const redo = new Set(vfy.redo);
  const changed = Object.keys(want).filter(f => want[f] !== had[f] || redo.has(f));
  const removed = [...new Set([...Object.keys(had).filter(f => !(f in want)), ...vfy.extra])];
  if (changed.length) {
    const up = fs.mkdtempSync(path.join(HOME, 'state', 'wsdelta-'));
    try {
      for (const f of changed) { const t = path.join(up, f); fs.mkdirSync(path.dirname(t), { recursive: true }); if (f in overlay) fs.writeFileSync(t, overlay[f]); else fs.copyFileSync(path.join(root, f), t); }
      fs.writeFileSync(path.join(up, '.lcws-id'), id);
      const c = await vmb.copyIn(slot.vm, up, ws); if (!c.ok) throw new Error(`workspace copy failed: ${c.err}`);
    } finally { fs.rmSync(up, { recursive: true, force: true }); }
  }
  for (let i = 0; i < removed.length; i += 200) {
    const list = removed.slice(i, i + 200).map(f => psq1(ws + '\\' + f.replace(/\//g, '\\'))).join(',');
    await vmb.exec(slot.vm, `Remove-Item -LiteralPath ${list} -Force -ErrorAction SilentlyContinue`, 120);
  }
  fs.writeFileSync(slot.manifest, JSON.stringify({ root: path.resolve(root), id, files: want }));
  return { ws, baseHash, changed: changed.length, removed: removed.length, repaired: vfy.redo.length + vfy.extra.length };
}
// Error lines without positions, so the same error before/after an edit compares equal even if lines moved.
export const normErrLine = l => l.replace(/\\Temp\\[\w.-]+/gi, '\\Temp\\X').replace(/\(\d+,\d+\)/g, '').replace(/:\d+(:\d+)?/g, '').replace(/\bline \d+/gi, '').replace(/\s+/g, ' ').trim();
// Lines of `after` that are not in `before` (pre-existing failures filtered out).
export function newErrorLines(before, after) {
  const seen = new Set(String(before).split('\n').map(normErrLine).filter(Boolean));
  // JSON scalar lines ("failedCommands": 37, "failures": {}) and random temp dirs are report noise, not errors (loop tuning 2026-11-10)
  const jsonScalar = /^\s*"[\w$.-]+":\s*(-?[\d.]+|true|false|null|\{\}|\[\])\s*,?\s*$/;
  return String(after).split('\n').filter(l => /error|fail|✖|assert|exception|cannot/i.test(l) && !jsonScalar.test(l) && !seen.has(normErrLine(l)));
}
// BLIND gates: a check that already fails on the base tree hides new failures. Any line of the staged output that is
// not in the base output (timings, temp dirs, line numbers and hex ids removed) is shown to the lead instead of being
// hidden behind "pre-existing" (a numeric or verdict change inside an already-failing sim is exactly what slips through).
const normDeltaLine = l => normErrLine(l).replace(/\b\d+(.d+)?\s*(ms|s|sec|seconds|min)\b/gi, 'T').replace(/\b[0-9a-f]{7,}\b/gi, 'H').replace(/\d{4}-\d\d-\d\dT?[0-9:.Z+-]*/g, 'D');
export function outputDelta(before, after, max = 12) {
  const seen = new Set(String(before).split('\n').map(normDeltaLine).filter(Boolean));
  return String(after).replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter(l => l.trim() && !seen.has(normDeltaLine(l))).slice(0, max).map(l => l.trim().slice(0, 200));
}
// Shorten a command's output for the model: error-looking lines first, then the tail.
export function trimCheckOutput(text, max) {
  const t = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
  if (t.length <= max) return t;
  const lines = t.split('\n');
  const hot = lines.filter(l => /error|fail|✖|assert|exception|cannot|not found|expected/i.test(l));
  const head = hot.join('\n').slice(0, Math.floor(max * 0.6));
  const tail = lines.slice(-40).join('\n').slice(-(max - head.length - 80));
  return `${head}\n... [${t.length} chars of output shortened: error lines above, last lines below] ...\n${tail}`;
}
// wait: lets the worker pause for something asynchronous (a dev server reloading, a background process, a file a
// command writes later) instead of polling with commands. Capped at 120 s per call.
export const WAIT_TOOL = { type: 'function', function: { name: 'wait', description: 'Pause for a number of seconds (1-120), e.g. to let a dev server reload or a background process finish, before checking again. Returns when the time is up.', parameters: { type: 'object', properties: { seconds: { type: 'integer' }, reason: { type: 'string' } }, required: ['seconds'] } } };
export async function waitTool(raw) {
  let a = {}; try { a = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch {}
  const s = Math.max(1, Math.min(120, Math.round(+a.seconds || 5)));
  await new Promise(r => setTimeout(r, s * 1000));
  return `waited ${s} s${a.reason ? ' (' + String(a.reason).slice(0, 80) + ')' : ''}`;
}
// Compute cap per check VM: all slots keep their workspaces, but at most check.maxRunsPerVm commands run at once in
// one VM (typechecks of a big repo need ~1 GB and a core each); the rest wait their turn (slower, never failing).
const lockPidAlive = pid => { try { if (pid) { process.kill(pid, 0); return true; } } catch {} return false; };
export function tryRunLock(vm, o) {
  const dir = path.join(HOME, 'state', 'checkruns');
  fs.mkdirSync(dir, { recursive: true });
  for (let k = 1; k <= (o.maxRunsPerVm || 3); k++) {
    const lock = path.join(dir, `${vm}-${k}.lock`);
    try { fs.mkdirSync(lock); } catch {
      let pid = 0; try { pid = +fs.readFileSync(path.join(lock, 'pid'), 'utf8'); } catch {}
      let mt = 0; try { mt = fs.statSync(lock).mtimeMs; } catch { continue; }
      if (lockPidAlive(pid) || (!pid && Date.now() - mt < 30e3)) continue;
      fs.rmSync(lock, { recursive: true, force: true }); try { fs.mkdirSync(lock); } catch { continue; }
    }
    fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
    return { release: () => fs.rmSync(lock, { recursive: true, force: true }) };
  }
  return null;
}
async function acquireRunLock(vm, o) {
  for (;;) { const l = tryRunLock(vm, o); if (l) return l; await new Promise(r => setTimeout(r, 2000)); }
}
// Last use of each check VM (checks, run_command, live browser tasks): the watcher stops VMs idle for check.idleStopMin.
const vmActivityPath = vm => path.join(HOME, 'state', 'vm-activity', `${vm}.json`);
export function touchVm(vm) { try { fs.mkdirSync(path.dirname(vmActivityPath(vm)), { recursive: true }); fs.writeFileSync(vmActivityPath(vm), JSON.stringify({ at: Date.now() })); } catch {} }
export const vmLastUse = vm => { try { return JSON.parse(fs.readFileSync(vmActivityPath(vm), 'utf8')).at || 0; } catch { return 0; } };
// Start a pool/live VM that the watcher stopped while idle (and its live dev server, if it had one).
async function ensureVmRunning(vm) {
  const restoreLease = vmm.keepLease(HOME, vm); // starting a VM must never drop its lease
  try { return await ensureVmRunning0(vm); } finally { restoreLease(); }
}
async function ensureVmRunning0(vm) {
  touchVm(vm);
  const st = await vmb.status().catch(() => null);
  const v = (st?.vms || []).find(x => x.name === vm);
  if (v && v.state === 'Running') return true;
  const r = await vmb.op({ op: 'start', name: vm }, 600e3);
  if (!r.ok && !/already/i.test(r.err || '')) throw new Error(`could not start ${vm}: ${r.err || r.out}`);
  if (!(await vmReady(vm))) throw new Error(`${vm} started but the guest did not answer`);
  const live = readLive(vm);
  if (live) { try { await liveStart(vm, live.repo, live.script, live.port); } catch {} }
  touchVm(vm);
  return true;
}
async function runInSlot(slot, ws, command, o, held = null) {
  const ps = [`Set-Location -LiteralPath '${ws}'`, `$env:PATH = '${GB};' + $env:PATH`, `$env:NPM_CONFIG_UPDATE_NOTIFIER = 'false'`, `$env:CI = '1'`,
    `$ErrorActionPreference = 'Continue'`, `& { ${command} } 2>&1 | ForEach-Object { "$_" }`, `"__LCEXIT__=$LASTEXITCODE"`].join('\n');
  const lk = held || await acquireRunLock(slot.vm, o);
  const t0 = Date.now();
  let r;
  try { touchVm(slot.vm); r = await vmb.exec(slot.vm, ps, o.timeoutSec); } finally { if (!held) lk.release(); touchVm(slot.vm); }
  const out = `${r.out || ''}${r.err ? '\n' + r.err : ''}`;
  const m = /__LCEXIT__=(-?\d*)/.exec(out);
  const exit = m ? (m[1] === '' ? 0 : +m[1]) : (r.ok ? 0 : 1);
  const raw = out.replace(/\n?__(LC)?EXIT__=-?\d*/g, '').trim();
  return { command, exit, seconds: Math.round((Date.now() - t0) / 1000), raw: raw.slice(-200000), out: trimCheckOutput(raw, o.maxOutputChars) };
}
// ---- check result cache + batching of queued checks ----
// Result cache: the same command on the same tree state (base + identical staged edits) is not run twice.
export function checkKey(baseHash, overlay, command) {
  const h = crypto.createHash('sha1').update(baseHash + '\0' + command);
  for (const [rel, text] of Object.entries(overlay).sort((a, b) => a[0].localeCompare(b[0]))) h.update('\0' + rel + '\0' + crypto.createHash('sha1').update(text).digest('hex'));
  return h.digest('hex');
}
function resultCache(key, value) {
  const f = path.join(HOME, 'state', 'checkres', key + '.json');
  if (value === undefined) { try { const v = JSON.parse(fs.readFileSync(f, 'utf8')); return Date.now() - v.t < 6 * 3600e3 ? v : null; } catch { return null; } }
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ ...value, t: Date.now() })); return value;
}
// Batching: a check that has to WAIT for a run lock posts its staged edits to a per-repo queue. Whoever gets a run
// lock first takes the queued requests with the same base tree, the same command and file sets disjoint from its own
// and from each other, runs the command ONCE on the merged edits in its own workspace, then restores its workspace.
// A clean merged run (or one with no new error lines against the cached baseline) is the result for every member;
// otherwise every member runs alone. Nothing waits on purpose: batching only uses time that would be queued anyway.
const batchDir = root => path.join(HOME, 'state', 'checkbatch', crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12));
function postBatchRequest(root, command, baseHash, overlay) {
  const dir = batchDir(root), id = crypto.randomBytes(6).toString('hex');
  const files = path.join(dir, id);
  for (const [rel, text] of Object.entries(overlay)) { const t = path.join(files, rel); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.writeFileSync(t, text); }
  fs.writeFileSync(path.join(dir, `req-${id}.json`), JSON.stringify({ id, pid: process.pid, command, baseHash, rels: Object.keys(overlay), at: Date.now() }));
  return id;
}
function readOverlayFiles(root, id, rels) {
  const out = {};
  for (const rel of rels) out[rel] = fs.readFileSync(path.join(batchDir(root), id, rel), 'utf8');
  return out;
}
function cleanupBatch(root, id) {
  const dir = batchDir(root);
  for (const f of [`req-${id}.json`, `res-${id}.json`]) fs.rmSync(path.join(dir, f), { force: true });
  try { for (const f of fs.readdirSync(dir)) if (f.startsWith(`claim-${id}.`)) fs.rmSync(path.join(dir, f), { force: true }); } catch {}
  fs.rmSync(path.join(dir, id), { recursive: true, force: true });
}
// Claim compatible queued requests (atomic rename req-<id> -> claim-<id>.<leader>); returns [{id, rels, overlay}].
export function claimBatch(root, leader, command, baseHash, ownRels, max) {
  const dir = batchDir(root), taken = new Set(ownRels.map(r => r.toLowerCase())), out = [];
  let list = []; try { list = fs.readdirSync(dir).filter(f => /^req-[0-9a-f]+\.json$/.test(f)); } catch { return out; }
  for (const f of list) {
    if (out.length >= max) break;
    let q; try { q = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (q.id === leader || q.command !== command || q.baseHash !== baseHash || !lockPidAlive(q.pid)) continue;
    if (q.rels.some(r => taken.has(r.toLowerCase()))) continue;
    try { fs.renameSync(path.join(dir, f), path.join(dir, `claim-${q.id}.${leader}.json`)); } catch { continue; }
    let overlay; try { overlay = readOverlayFiles(root, q.id, q.rels); } catch { fs.writeFileSync(path.join(dir, `res-${q.id}.json`), JSON.stringify({ rerun: true })); continue; }
    q.rels.forEach(r => taken.add(r.toLowerCase()));
    out.push({ id: q.id, rels: q.rels, overlay });
  }
  return out;
}
// Baseline outputs per (working tree state, command), shared between processes.
function baselineCache(key, value) {
  const f = path.join(HOME, 'state', 'checkbase', crypto.createHash('sha1').update(key).digest('hex') + '.json');
  if (value === undefined) { try { const v = JSON.parse(fs.readFileSync(f, 'utf8')); return Date.now() - v.t < 6 * 3600e3 ? v : null; } catch { return null; } }
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ ...value, t: Date.now() }));
  return value;
}
// The checks a task runs: `check: off`, `check: <cmd>; <cmd>`, or auto (the repo's typecheck script when present).
// The checks a task runs: `check: off`; `check: <cmd>; <cmd>` (replaces the defaults); `check: +<cmd>; <cmd>`
// (ADDS to the defaults); auto = the repo's default list in .lc/checks.txt (one command per line, # comments),
// else its typecheck script.
export function repoDefaultChecks(root) {
  try { const l = fs.readFileSync(path.join(root, '.lc', 'checks.txt'), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#')); if (l.length) return l; } catch {}
  try { const pj = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); if (pj.scripts?.typecheck) return ['npm run typecheck']; } catch {}
  return [];
}
export function checkCommands(meta, root) {
  const v = String(meta.check || 'auto').trim();
  if (/^(off|no|false|none)$/i.test(v)) return [];
  if (/^auto$/i.test(v)) { const d = repoDefaultChecks(root); return [...d, ...(meta._doneWhen || []).filter(c => !d.includes(c))]; } // + the brief's runnable "Done when" command(s)
  const list = v.replace(/^\+/, '').split(';').map(s => s.trim()).filter(Boolean);
  return v.startsWith('+') ? [...repoDefaultChecks(root), ...list.filter(c => !repoDefaultChecks(root).includes(c))] : list;
}
export function makeCheckSandbox(cfg, root, meta, owner) {
  const o = checkOpts(cfg);
  const vms = checkVmsFor(root);
  const cmds = checkCommands(meta, root);
  if (!vms.length || !cmds.length || !['coder', 'fixer', 'tester'].includes(meta.role)) return null;
  let slot = null, ws = '', runs = 0, applied = {}, version = 0;
  const log = [];
  const ensure = async overlay => {
    if (!slot) { slot = await acquireCheckSlot(vms, o, owner); if (!slot) throw new Error('no free check slot within 15 min'); await ensureVmRunning(slot.vm); }
    const s = await syncCheckSlot(slot, root, o, overlay); ws = s.ws; if (overlay !== applied && Object.keys(overlay).length) version++; applied = overlay; return s;
  };
  // One check command for this task's overlay: cached result for the same tree state, else run it, batching with
  // other queued checks when this task had to wait for a run lock anyway (see claimBatch).
  const leaderId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const runCheckShared = async (c, overlay, baseHash) => {
    const key = checkKey(baseHash, overlay, c);
    const hit = resultCache(key);
    if (hit) return { command: c, exit: hit.exit, seconds: 0, raw: hit.raw, out: hit.out, via: 'cache' };
    const save = r => { resultCache(key, { exit: r.exit, raw: r.raw, out: r.out }); return r; };
    const lead = async held => {
      const rels = Object.keys(overlay);
      const members = o.batch === false || !rels.length ? [] : claimBatch(root, leaderId, c, baseHash, rels, o.batchMax || 3);
      if (!members.length) return save(await runInSlot(slot, ws, c, o, held));
      const merged = Object.assign({}, overlay, ...members.map(m => m.overlay));
      await syncCheckSlot(slot, root, o, merged);
      const r = await runInSlot(slot, ws, c, o, held);
      const base = baselineCache(`${baseHash}|${c}`);
      const good = r.exit === 0 || !!(base && base.exit !== 0 && !newErrorLines(base.raw, r.raw).length);
      const dir = batchDir(root);
      for (const m of members) {
        if (good) resultCache(checkKey(baseHash, m.overlay, c), { exit: r.exit, raw: r.raw, out: r.out });
        fs.writeFileSync(path.join(dir, `res-${m.id}.json`), JSON.stringify(good ? { exit: r.exit, raw: r.raw, out: r.out, n: members.length + 1 } : { rerun: true }));
      }
      await syncCheckSlot(slot, root, o, overlay); // back to this task's own edits
      if (good) return save({ ...r, via: `batch of ${members.length + 1}` });
      return save(await runInSlot(slot, ws, c, o, held));
    };
    let lk = tryRunLock(slot.vm, o);
    if (lk) { try { return await lead(lk); } finally { lk.release(); } }
    if (o.batch === false || !Object.keys(overlay).length) return save(await runInSlot(slot, ws, c, o));
    // No free run lock: queue our edits; a leader may run them inside its batch while we wait for a lock.
    const id = postBatchRequest(root, c, baseHash, overlay), dir = batchDir(root), t0 = Date.now();
    try {
      for (;;) {
        try {
          const v = JSON.parse(fs.readFileSync(path.join(dir, `res-${id}.json`), 'utf8'));
          if (v.rerun) break;
          return save({ command: c, exit: v.exit, seconds: Math.round((Date.now() - t0) / 1000), raw: v.raw, out: v.out, via: `batch of ${v.n}` });
        } catch {}
        let claimed = null; try { claimed = fs.readdirSync(dir).find(f => f.startsWith(`claim-${id}.`)); } catch {}
        if (!claimed) {
          lk = tryRunLock(slot.vm, o);
          if (lk) {
            // withdraw the request first; if a leader grabbed it meanwhile, keep waiting for its answer
            let withdrawn = false; try { fs.renameSync(path.join(dir, `req-${id}.json`), path.join(dir, `claim-${id}.self.json`)); withdrawn = true; } catch {}
            if (withdrawn) { try { return await lead(lk); } finally { lk.release(); lk = null; } }
            lk.release(); lk = null;
          }
        } else if (!claimed.includes('.self.')) {
          const lpid = +(claimed.slice(`claim-${id}.`.length).split('-')[0]);
          if (!lockPidAlive(lpid) || Date.now() - t0 > 30 * 60e3) break; // leader died or hung: run alone
        }
        await new Promise(r => setTimeout(r, 2000));
      }
    } finally { cleanupBatch(root, id); }
    return save(await runInSlot(slot, ws, c, o));
  };
  return {
    cmds, log, opts: o,
    get slotName() { return slot ? `${slot.vm}#${slot.n}` : ''; },
    get runsUsed() { return runs; },
    resetRuns(n) { runs = Math.max(0, o.maxRuns - (n || o.maxRuns)); },
    defs: [
      { type: 'function', function: { name: 'run_command', description: 'Run a PowerShell command in your sandbox: a copy of the repository WITH YOUR EDITS APPLIED, inside an isolated VM (no network; node/npm available, e.g. "npm run typecheck", "npm run sim <name>", "node tools/x.cjs"). Returns output and exit code. Commands may queue briefly when the VM is busy. Use it to investigate failures before resending your edits.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
      WAIT_TOOL,
    ],
    // Apply `overlay` (rel -> new text) in the slot and run every check; returns [{command, exit, out}].
    // A failing check is compared with the same command on the tree WITHOUT this task's edits (cached per tree
    // state): failures that were already there (e.g. another agent's half-done work) do not count against it.
    async runChecks(overlay) {
      const s = await ensure(overlay);
      const res = [];
      for (const c of cmds) { const r = await runCheckShared(c, overlay, s.baseHash); res.push(r); log.push({ kind: 'check', command: c, exit: r.exit, seconds: r.seconds, version, ...(r.via ? { via: r.via } : {}) }); }
      const failed = res.filter(r => r.exit !== 0);
      if (failed.length) {
        const need = failed.filter(r => !baselineCache(`${s.baseHash}|${r.command}`));
        if (need.length) {
          await ensure({});
          for (const r of need) { const b = await runInSlot(slot, ws, r.command, o); baselineCache(`${s.baseHash}|${r.command}`, { exit: b.exit, raw: b.raw }); log.push({ kind: 'baseline', command: r.command, exit: b.exit, seconds: b.seconds }); }
          await ensure(overlay); // leave the workspace with the edits applied, for run_command
        }
        for (const r of failed) {
          const b = baselineCache(`${s.baseHash}|${r.command}`);
          if (!b || b.exit === 0) continue;
          const fresh = newErrorLines(b.raw, r.raw);
          if (!fresh.length) { r.preexisting = true; r.blindDelta = outputDelta(b.raw, r.raw); r.out = `(fails the same way WITHOUT your change: pre-existing, not counted)\n${r.out.slice(-800)}`; }
          else { r.fresh = fresh; r.out = trimCheckOutput(`New error lines caused by your change (${fresh.length}; failures that already existed before it are hidden):\n${fresh.join('\n')}`, o.maxOutputChars); }
        }
      }
      return res;
    },
    async call(name, raw) {
      if (name === 'wait') return waitTool(raw);
      if (name !== 'run_command') return `tool ${name} is not available`;
      if (!slot) return 'no sandbox yet';
      if (++runs > o.maxRuns) return `command budget used up (${o.maxRuns}): resend your corrected edit blocks now`;
      let a = {}; try { a = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch { return 'invalid JSON arguments'; }
      const r = await runInSlot(slot, ws, String(a.command || ''), o);
      log.push({ kind: 'run', command: String(a.command || '').slice(0, 200), exit: r.exit, seconds: r.seconds, tail: r.out.slice(-700), version });
      try { fs.appendFileSync(vmm.auditPath(HOME), JSON.stringify({ t: new Date().toISOString(), vm: slot.vm, agent: owner, tool: 'run_command', args: a, ok: r.exit === 0, result: r.out.slice(0, 300) }) + '\n'); } catch {}
      return `${r.out}\n(exit code ${r.exit}, ${r.seconds}s)`;
    },
    release() { if (slot) slot.release(); slot = null; },
  };
}

export function makeVmBrowserTools(cfg, name, root, meta, lookFn, label) {
  const o = { ...bt.BROWSER_DEFAULTS, ...(cfg.browser || {}) };
  const live = /^(on|true|yes)$/i.test(String(meta.live || ''));
  const liveState = live ? readLive(name) : null;
  if (live && !liveState) throw new Error(`no live server in ${name}: a Claude agent must run "lc vm live start ${name.replace(/^lc-/, '')} --repo <path>"`);
  const { origin } = bt.parseOrigin(live ? `http://127.0.0.1:${liveState.port}` : (meta.url || BROWSER_VM_URL));
  const port = new URL(origin).port;
  // own driver port per task, so several live tasks can share one VM
  const dport = 9300 + crypto.randomInt(0, 600);
  const dshots = `C:\\lc\\shots\\${label.replace(/[^\w.-]/g, '_')}-${dport}`;
  const viewport = /^\d{3,4}x\d{3,4}$/.test(meta.viewport || '') ? meta.viewport : o.viewport;
  const outDir = path.join(root, '.lc', 'browser', `${label}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
  const st = { calls: 0, log: [], shots: [], blocked: [] };
  const defs = bt.makeBrowserTools({ url: origin, outDir, launch: () => { throw new Error('host browser disabled'); } }).defs;
  let started = null;
  let buildLog = '', syncNote = '';
  async function start() {
    const filter = f => { const r = path.relative(root, f).replace(/\\/g, '/'); return !isDenied(r) && !r.split('/').some(s => ['.git', '.lc', '.lcmem'].includes(s)); };
    let guestSite = 'C:\\lc\\site';
    if (live) {
      // push the latest working tree (+ staged edits of `with:`) to the running dev server; it hot-reloads
      await ensureVmRunning(name); // the watcher may have stopped it while idle
      const s = await liveSync(name, meta.with);
      syncNote = `(live dev server: ${s.changed} changed / ${s.removed} removed file(s) synced${s.overlaid.length ? ` incl. staged changes of ${s.overlaid.join(', ')}` : ''})`;
      const r = await vmb.exec(name, [
        `if (-not (Test-Path '${GB}\\READY')) { 'LC-NOT-PREPARED'; return }`,
        guestStart(`"${GB}\\node.exe" "${GB}\\drive.mjs" ${dport} ${origin} ${dshots} ${viewport}`),
        `$h = $null; $t = (Get-Date).AddSeconds(40); do { Start-Sleep 1; try { $h = Invoke-RestMethod http://127.0.0.1:${dport}/health -TimeoutSec 3 } catch {} } while (-not $h -and (Get-Date) -lt $t)`,
        `if ($h) { 'LC-DRIVER-UP' } else { 'LC-DRIVER-DOWN' }`].join('\n'), 120);
      if (/LC-NOT-PREPARED/.test(r.out || '')) throw new Error(`VM ${name} has no browser kit: lc vm browser-prep ${name.replace(/^lc-/, '')}`);
      if (!/LC-DRIVER-UP/.test(r.out || '')) throw new Error(`browser did not start in the VM: ${(r.err || r.out || '').slice(0, 300)}`);
      return;
    }
    if (meta.build) {
      await ensureVmRunning(name); // a stopped VM otherwise fails with a confusing copy error; the lease holder's task may start it
      // Build INSIDE the VM from the working tree (+ staged, unapplied task edits from `with:`), offline, against the
      // node_modules copy that browser-prep stored for this lockfile. Nothing of it runs on the host.
      const stage = buildSourceStage(root, meta.with);
      try {
        const c = await vmb.copyIn(name, stage.dir, 'C:\\lc\\src');
        if (!c.ok) throw new Error(`could not copy the source into the VM: ${c.err} (if ${name} is Off: lc vm start ${name.replace(/^lc-/, '')}, then lc vm browser-prep ${name.replace(/^lc-/, '')} if the browser kit is missing)`);
      } finally { fs.rmSync(stage.dir, { recursive: true, force: true }); }
      const b = await vmb.exec(name, [
        `if (-not (Test-Path '${GB}\\npm\\bin\\npm-cli.js')) { 'LC-NO-NPM'; return }`,
        `if (-not (Test-Path 'C:\\lc\\deps\\${depsKey(root)}\\node_modules')) { 'LC-NO-DEPS'; return }`,
        `cmd /c mklink /J C:\\lc\\src\\node_modules C:\\lc\\deps\\${depsKey(root)}\\node_modules | Out-Null`,
        `$env:PATH = '${GB};' + $env:PATH; $env:NPM_CONFIG_UPDATE_NOTIFIER = 'false'; $env:CI = '1'; Set-Location C:\\lc\\src`,
        `$o = & '${GB}\\node.exe' '${GB}\\npm\\bin\\npm-cli.js' run ${meta.build} 2>&1 | ForEach-Object { "$_" } | Out-String; $code = $LASTEXITCODE`,
        `($o -split "\`n" | Select-Object -Last 40) -join "\`n"; 'LC-BUILD-EXIT=' + $code`].join('\n'), 600);
      if (/LC-NO-NPM/.test(b.out || '')) throw new Error(`VM ${name} has no npm: re-run "lc vm browser-prep ${name.replace(/^lc-/, '')}"`);
      if (/LC-NO-DEPS/.test(b.out || '')) throw new Error(`VM ${name} has no node_modules for this project (lockfile changed or never stored): a Claude agent must run "lc vm browser-prep ${name.replace(/^lc-/, '')} --repo ${root}"`);
      buildLog = (b.out || '').split('LC-BUILD-EXIT=')[0].trim();
      if (!/LC-BUILD-EXIT=0\b/.test(b.out || '')) throw new Error(`the build failed inside the VM (npm run ${meta.build}${stage.overlaid.length ? ` with staged changes of ${stage.overlaid.join(', ')}` : ''}):\n${buildLog.slice(-3000)}`);
      guestSite = 'C:\\lc\\src\\' + meta.serve.replace(/\//g, '\\');
    } else {
      const c = await vmb.copyIn(name, path.resolve(root, meta.serve), guestSite, filter);
      if (!c.ok) throw new Error(`could not copy ${meta.serve} into the VM: ${c.err}`);
    }
    const r = await vmb.exec(name, [
      `if (-not (Test-Path '${GB}\\READY')) { 'LC-NOT-PREPARED'; return }`,
      `if (-not (Test-Path '${guestSite}\\index.html')) { 'LC-NO-SITE'; return }`,
      guestStart(`"${GB}\\node.exe" "${GB}\\serve.mjs" "${guestSite}" ${port}`),
      guestStart(`"${GB}\\node.exe" "${GB}\\drive.mjs" ${dport} ${origin} ${dshots} ${viewport}`),
      `$h = $null; $t = (Get-Date).AddSeconds(40); do { Start-Sleep 1; try { $h = Invoke-RestMethod http://127.0.0.1:${dport}/health -TimeoutSec 3 } catch {} } while (-not $h -and (Get-Date) -lt $t)`,
      `if ($h) { 'LC-DRIVER-UP' } else { 'LC-DRIVER-DOWN'; Get-Content '${GB}\\drive.log' -Tail 5 -ErrorAction SilentlyContinue }`].join('\n'), 120);
    if (/LC-NOT-PREPARED/.test(r.out || '')) throw new Error(`VM ${name} has no browser kit: a Claude agent must run "lc vm browser-prep ${name.replace(/^lc-/, '')}"`);
    if (/LC-NO-SITE/.test(r.out || '')) throw new Error(`no index.html in ${guestSite} inside the VM (wrong serve: folder?)`);
    if (!/LC-DRIVER-UP/.test(r.out || '')) throw new Error(`browser did not start in the VM: ${(r.err || r.out || '').slice(0, 300)}`);
  }
  async function driver(tool, args) {
    const body = JSON.stringify({ tool, args });
    const r = await vmb.exec(name, `$b = ${psq1(body)}; try { $w = Invoke-WebRequest -UseBasicParsing -Method Post -Uri http://127.0.0.1:${dport}/call -Body ([Text.Encoding]::UTF8.GetBytes($b)) -ContentType 'application/json' -TimeoutSec 170; 'LCB64:' + [Convert]::ToBase64String($w.RawContentStream.ToArray()) } catch { 'LCERR: ' + $_ }`, 200);
    const m = /LCB64:([A-Za-z0-9+/=\s]+?)(?:__EXIT__|$)/.exec(r.out || '');
    if (!m) throw new Error((/LCERR: (.*)/.exec(r.out || '') || [])[1] || r.err || r.out || 'no answer from the in-VM browser');
    return JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'));
  }
  async function call(n, raw) {
    st.calls++;
    if (st.calls > o.maxToolCalls) return `tool budget used up (${o.maxToolCalls} calls): write your report now`;
    let a = {}; try { a = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch { return 'invalid JSON arguments'; }
    let text, ok = true;
    try {
      const first = !started;
      if (!started) started = start();
      await started;
      const { question, ...rest } = a;
      const res = await driver(n, n === 'browser_screenshot' ? rest : a);
      text = String(res.text ?? '');
      if (first && live) text = `${syncNote}\n` + text;
      else if (first && meta.build) text = `(built inside the VM with npm run ${meta.build}${meta.with ? ` + staged changes of ${meta.with}` : ''})\n` + text;
      if (n === 'browser_screenshot' && /^saved /.test(text)) {
        const guest = res.shots[res.shots.length - 1];
        fs.mkdirSync(outDir, { recursive: true });
        const local = path.join(outDir, path.win32.basename(guest));
        const co = await vmb.copyOut(name, guest, local);
        if (!co.ok) text = `screenshot taken in the VM but not copied out: ${co.err}`;
        else {
          st.shots.push(local);
          text = `saved ${path.relative(root, local)}`;
          if (question && lookFn) { const v = await lookFn(local, String(question)); text += `\nvision ${v.verdict}: ${v.text}`; }
          else if (question) text += ' (vision is off: use browser_text/browser_eval instead)';
        }
      }
      if (n === 'browser_audit') { // qa-ui: copy the audit JSON out next to the screenshots
        const m = /\n\(audit json saved: (.+)\)\s*$/.exec(text);
        if (m) { fs.mkdirSync(outDir, { recursive: true }); const local = path.join(outDir, path.win32.basename(m[1])); const co = await vmb.copyOut(name, m[1], local); text = text.slice(0, m.index) + (co.ok ? `\n(audit json: ${path.relative(root, local)})` : ''); }
      }
      if (n === 'browser_console') { const b = /blocked outside requests \((\d+)\)/.exec(text); if (b) st.blocked.length = +b[1]; }
    } catch (e) {
      ok = false;
      const m = String(e.message || e);
      // build failures keep their log (the model needs the compiler errors); other errors: first line
      text = `error: ${/build failed/.test(m) ? m.slice(0, 3500) : m.split('\n')[0].slice(0, 300)}`;
    }
    st.log.push({ tool: n, args: a, ok, result: text.split('\n')[0].slice(0, 160) });
    try { fs.appendFileSync(vmm.auditPath(HOME), JSON.stringify({ t: new Date().toISOString(), vm: name, agent: '', task: label, tool: n, args: a, ok, result: text.slice(0, 300) }) + '\n'); } catch {}
    return text;
  }
  async function close() {
    if (started && live) {
      // live: leave the dev server running; stop only this task's browser, and take staged overlays back out
      try { await vmb.exec(name, `try { Invoke-RestMethod -Method Post http://127.0.0.1:${dport}/close -TimeoutSec 20 | Out-Null } catch {}; Remove-Item -Recurse -Force '${dshots}' -ErrorAction SilentlyContinue`, 60); } catch {}
      if (meta.with) { try { await liveSync(name, ''); } catch {} }
    } else if (started) { try { await vmb.op({ op: 'reset', name }, 600e3); } catch {} }
    started = null;
  }
  return { defs, call, close, state: st };
}

// ---------- change groups (for lc changes) ----------
const SKIP_CHANGE = [/^\.lc\//, /^\.lcmem\//, /(^|\/)node_modules\//, /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]*\.lock)$/, /\.min\.(js|css)$/, /(^|\/)(dist|build|out)\//,
  /\.(png|jpe?g|gif|webp|ico|mp3|ogg|wav|mp4|woff2?|ttf|gguf|zip|pdf)$/i];
export function changeGroups(root, since, pathFilter = [], maxLines = 500) {
  const git = a => spawnSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const filt = pathFilter.length ? ['--', ...pathFilter] : [];
  const files = [];
  for (const l of (git(['diff', '--numstat', since, ...filt]).stdout || '').split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l.trim());
    if (m && m[1] !== '-') files.push({ rel: m[3].replace(/\\/g, '/'), add: +m[1], del: +m[2], tracked: true });
  }
  for (const l of (git(['ls-files', '--others', '--exclude-standard', ...filt]).stdout || '').split('\n')) {
    const rel = l.trim().replace(/\\/g, '/');
    if (!rel) continue;
    let n = 0; try { const b = fs.readFileSync(path.join(root, rel)); if (b.includes(0)) continue; n = b.toString('utf8').split('\n').length; } catch { continue; }
    files.push({ rel, add: n, del: 0, tracked: false });
  }
  const keep = files.filter(f => !SKIP_CHANGE.some(re => re.test(f.rel))).sort((a, b) => a.rel.localeCompare(b.rel));
  const diffOf = f => f.tracked ? (git(['diff', since, '--', f.rel]).stdout || '')
    : `--- /dev/null\n+++ b/${f.rel}\n` + fs.readFileSync(path.join(root, f.rel), 'utf8').split('\n').map(x => '+' + x).join('\n');
  const groups = [];
  let cur = null;
  const flush = () => { if (cur && cur.diff) groups.push(cur); cur = null; };
  for (const f of keep) {
    const d = diffOf(f);
    const size = f.add + f.del;
    if (size > maxLines) {
      // one big file: split its diff at hunk boundaries
      flush();
      const head = d.split('\n@@')[0];
      const hunks = d.split(/\n(?=@@)/).slice(1);
      let part = { label: f.rel, add: 0, del: 0, diff: head }, n = 0, k = 1;
      for (const h of hunks) {
        const hl = h.split('\n').filter(x => /^[+-]/.test(x) && !/^(\+\+\+|---)/.test(x));
        if (n && n + hl.length > maxLines) { part.label = `${f.rel} (part ${k++})`; groups.push(part); part = { label: f.rel, add: 0, del: 0, diff: head }; n = 0; }
        part.diff += '\n' + h; n += hl.length;
        part.add += hl.filter(x => x[0] === '+').length; part.del += hl.filter(x => x[0] === '-').length;
      }
      if (part.diff !== head) { if (k > 1) part.label = `${f.rel} (part ${k})`; groups.push(part); }
      continue;
    }
    if (cur && (cur.lines + size > maxLines || path.dirname(cur.first) !== path.dirname(f.rel))) flush();
    if (!cur) cur = { label: '', add: 0, del: 0, diff: '', lines: 0, first: f.rel };
    cur.label += (cur.label ? ', ' : '') + f.rel; cur.add += f.add; cur.del += f.del; cur.lines += size; cur.diff += (cur.diff ? '\n' : '') + d;
  }
  flush();
  return groups.map(({ lines, first, ...g }) => g);
}

let RUN_FILL = false; // lc run --fill: every ticket of this run is in the low-priority fill class
// Wrapper: coordination first (claims on this repo's workboard, then a machine-wide worker slot).
async function runTask(cfg, taskFile, root, agentFlag, ropts = {}) {
  const { meta } = parseTask(fs.readFileSync(taskFile, 'utf8'));
  const agent = agentFlag || meta.agent || process.env.LC_AGENT || 'main';
  const opts = coordOpts(cfg);
  const baseCap = opts.cap;
  if (cfg._v3) opts.cap = v3.v3Opts(cfg).maxWriters; // loop v3: ~4 writers machine-wide (throughput is flat from 2-8 tasks)
  if (cfg._v4 && cfg.loopV4?.maxWriters) opts.cap = cfg.loopV4.maxWriters; // loop v4: own cap when configured, else the v3 one
  if (cfg._v5) opts.cap = c5.writerCap(cfg, baseCap); // loop v5: coordination.maxActiveTasks unless loopV5.maxWriters is set
  const name = path.basename(taskFile).replace(/\.md$/, '');
  if (meta.allow.length && !ropts.noClaims) {
    let claims;
    try { claims = allowToClaims(meta.allow); } catch (e) { return save(paths(taskFile), { task: taskFile, agent, role: meta.role, status: 'ERROR', error: e.message }); }
    const chk = await coord.updateBoard(root, HOME, opts, b => { const r = coord.checkAndClaimFiles(b, agent, claims, `lc task ${name}`); if (r.ok) coord.ledgerOf(b, agent).run++; return r; });
    if (!chk.ok) return save(paths(taskFile), { task: taskFile, agent, role: meta.role, status: 'CLAIMED', error: 'files claimed by another agent: ' + chk.holders.join('; ') });
    snapshotClaims(root, agent, claims);
  }
  let parked = !!cfg._startAfterWindow;
  if (meta.role === 'browsertest' && isPoolReq(meta)) { opts.pool = () => ({ vms: vmpool.readyVms(vmpool.readState(HOME)) }); opts.onPoll = () => poolKick(cfg); }
  const checkAdmission = opts.admissionHold;
  opts.admissionHold = () => {
    const hold = checkAdmission();
    if (hold) parked = true;
    return hold;
  };
  const takeSlot = () => coord.acquireSlot(HOME, opts, { agent, task: name, root: ropts.boardRoot || root, dir: path.dirname(taskFile), ...(RUN_FILL || String(meta.priority || '').toLowerCase() === 'fill' ? { prio: 'fill' } : {}), ...(ropts.chain ? { chain: ropts.chain } : {}), ...(meta.role === 'browsertest' ? (isPoolReq(meta) ? { kind: 'browser', pool: true, poolKey: depsKey(root) } : { kind: 'browser', ...(meta.vm ? { vm: String(meta.vm) } : {}) }) : {}) },
    w => { console.log(`  ${name}: queued at position ${w.position} (${w.running}/${opts.cap} running), est. wait ~${w.waitSec}s${w.reason ? `; waiting for: ${w.reason}` : ''}${w.hold ? `; DRAIN HOLD (${w.hold}): starts when it is released` : ''}`); });
  let slot, lease;
  for (;;) {
    slot = await takeSlot();
    if (fleet.enabled(cfg)) break; // actual host meters each routed request
    try { lease = await beginWork(HOME, localPolicy(cfg, HOME)); }
    catch (err) { await coord.releaseSlot(HOME, slot); throw err; }
    if (!lease.denied) break;
    await coord.releaseSlot(HOME, slot); // crossed a boundary after admission
  }
  try { const se = coord.slotEntry(HOME, slot); if (se) TASK_INFO.set(path.resolve(taskFile), { agent: se.agent, kind: se.kind === 'browser' ? 'browser' : undefined, queueSec: (Date.parse(se.started) - Date.parse(se.enq)) / 1000 }); } catch {}
  const redraw = () => coord.updateBoard(ropts.boardRoot || root, HOME, opts, () => {}).catch(() => {});
  try {
    await redraw();
    if (meta.role === 'browsertest' && isPoolReq(meta)) ropts = { ...ropts, poolVm: coord.slotEntry(HOME, slot)?.vm || '' };
    const r = await SLOT_CTX.run({ slot, opts, usageLease: !!lease }, async () => {
      // A task parked overnight can obtain a slot after the watcher unloaded the model.
      if (parked && !fleet.enabled(cfg) && cfg.autoStart !== false && !(await isUp(cfg)) && !(await startServer(cfg, true, true))) throw new Error('LC model did not start after reopening');
      return runTaskInner(cfg, taskFile, root, agent, ropts);
    });
    if (r && typeof r === 'object') { r.agent = agent; save(paths(taskFile), r); }
    return r;
  } finally {
    // Model-driven test browsers never outlive their task (profile deleted with them).
    const b = OPEN_BROWSERS.get(taskFile); if (b) { OPEN_BROWSERS.delete(taskFile); await b.close(); }
    try { await lease?.end(); } finally { await coord.releaseSlot(HOME, slot); }
    if (meta.role === 'browsertest') poolKick(cfg); // a pool VM was returned: idle/close rules
    await redraw();
  }
}

// Roles whose answer is text (not edit blocks).
const TEXT_ROLES = new Set(['sectioner', 'reporter', 'reviewer', 'judge', 'scout', 'planner', 'memory', 'analyst', 'vmtest', 'browsertest', 'hunter', 'attacker', 'builder', 'qa']);
const OPEN_BROWSERS = new Map(); // taskFile -> browser tools (closed in runTask's finally)

// Refusals that need no model: red-team scope, attackers outside a VM, VMs not leased to the task's agent.
// Checked before the server is started (lc run) and again when the task runs.
function gateError(cfg, meta, root, agent) {
  { const qe = qa.cardGate(HOME, meta, root); if (qe) return qe; } // QA cards: unknown/role/tier/checker/PRODUCT.md gates; role qa needs cards
  if (rt.RT_ROLES.has(meta.role)) {
    const sc = rt.scopeOk(root);
    if (!sc.ok) return `red-team task refused: ${sc.reason}`;
    if (meta.role === 'attacker' && !meta.vm) return 'attacker tasks run only inside a leased lc VM: add "vm: <name>"';
  }
  const poolReq = isPoolReq(meta);
  if (!poolReq && !meta.poolGranted) { try { if (meta.vm && vmpool.isPoolName(vmm.vmName(meta.vm))) return `${meta.vm} is an lc pool VM: pool VMs are lent only by the scheduler, write "vm: pool" in browser cards`; } catch {} }
  if (poolReq && meta.role !== 'browsertest') return '"vm: pool" is only for browsertest cards (other roles name a VM leased to their agent)';
  if (poolReq && /^(on|true|yes)$/i.test(String(meta.live || ''))) return '"vm: pool" cannot be used with "live: on" (a live dev server belongs to one named VM): name a leased VM instead';
  if (meta.role === 'browsertest') {
    if (!meta.vm) return 'browsertest runs only inside a leased lc VM: add "vm: <name>" (prepared with lc vm browser-prep) and "serve: <build folder, e.g. dist>" or "live: on"';
    if (poolReq) { /* the VM is chosen at grant time; serve/build checks below still apply */ }
    if (/^(on|true|yes)$/i.test(String(meta.live || ''))) {
      let vn; try { vn = vmm.vmName(meta.vm); } catch (e) { return e.message; }
      const ls = readLive(vn);
      if (!ls) return `live: on needs a running dev server in ${vn}: a Claude agent must run "lc vm live start ${vn.replace(/^lc-/, '')} --repo <path>"`;
      if (path.resolve(ls.repo).toLowerCase() !== path.resolve(root).toLowerCase()) return `the live server in ${vn} serves ${ls.repo}, not this repository`;
      for (const t of String(meta.with || '').split(',').map(s => s.trim()).filter(Boolean)) {
        if (!fs.existsSync(paths(path.resolve(root, t)).result)) return `with: ${t} has no staged result: run it first with: lc run ${t} --agent ${agent} (staged edits are not applied; with: reads the staged result)`;
      }
    } else {
    try { if (!poolReq && (checkVmsFor(root).includes(vmm.vmName(meta.vm)) || (readCheckPool().vms || []).some(v => v.name === vmm.vmName(meta.vm)))) return `${meta.vm} is a shared check sandbox: build/serve browser tests reset their VM when they end, which would break other tasks' checks. Use "live: on" there, or another VM`; } catch {}
    if (!meta.serve) return 'browsertest needs "serve: <folder>" (a static build such as dist; with "build: <npm script>" it is the build output folder), or "live: on"';
    try { bt.parseOrigin(meta.url || BROWSER_VM_URL); } catch (e) { return e.message; }
    const site = path.resolve(root, meta.serve);
    if (!site.startsWith(root + path.sep) || !/^[\w.\-/\\]+$/.test(meta.serve)) return `serve: ${meta.serve} must be a folder inside the repository`;
    if (meta.build) {
      if (!/^[\w:.-]+$/.test(meta.build)) return `build: must be an npm script name (got ${meta.build})`;
      if (!fs.existsSync(path.join(root, 'package.json'))) return 'build: needs a package.json in the repository root';
      for (const t of String(meta.with || '').split(',').map(s => s.trim()).filter(Boolean)) {
        if (!fs.existsSync(paths(path.resolve(root, t)).result)) return `with: ${t} has no staged result: run it first with: lc run ${t} --agent ${agent} (staged edits are not applied; with: reads the staged result)`;
      }
    } else {
      if (meta.with) return 'with: needs "build: <npm script>" (staged changes must be built inside the VM)';
      if (!fs.existsSync(site) || !fs.statSync(site).isDirectory()) { const cand = ['dist', 'build', 'out', 'public', 'docs', 'www'].filter(d => fs.existsSync(path.join(root, d, 'index.html'))); return `serve: ${meta.serve} is not an existing folder inside the repository${cand.length ? `: did you mean "serve: ${cand.join('"/"serve: ')}" (has index.html)?` : ' and no dist/build/out/public folder with an index.html exists: build the app first, or add "build: <npm script>" to build it inside the VM'}`; }
    }
    }
  }
  if (meta.vm && !poolReq && !meta.poolGranted) {
    let name;
    try { name = vmm.vmName(meta.vm); } catch (e) { return e.message; }
    if (!vmm.leaseOk(HOME, name, agent, cfg.vm?.leaseTtlMin)) return `VM ${name} is not leased to agent ${agent} (no lease, expired, or held by another agent: see lc vm status): a Claude agent must run "lc vm open ${name} --agent ${agent}" first`;
  }
  return '';
}

async function runTaskInner(cfg, taskFile, root, agent = 'main', ropts = {}) {
  const t0 = Date.now();
  const p = paths(taskFile);
  const { meta, body } = parseTask(fs.readFileSync(taskFile, 'utf8'));
  const roleCfg = cfg.roles[meta.role];
  if (!roleCfg) return { task: taskFile, status: 'ERROR', error: `unknown role ${meta.role}${sg.hint(String(meta.role), Object.keys(cfg.roles))} (roles: ${Object.keys(cfg.roles).join(', ')}); fix "role:" in the task header` };
  if (isPoolReq(meta) && meta.role === 'browsertest') {
    if (!ropts.poolVm) return save(p, { task: taskFile, role: meta.role, status: 'ERROR', error: 'vm: pool was granted no pool VM (scheduler error): see lc load' });
    meta.vm = ropts.poolVm.replace(/^lc-/, ''); meta.poolGranted = true; // lent by the scheduler for this task only
  }
  { const g = gateError(cfg, meta, root, agent); if (g) return save(p, { task: taskFile, role: meta.role, status: 'ERROR', error: g }); }
  const exp = expandBody(body, root, path.dirname(taskFile));
  if (exp.errors.length) return save(p, { task: taskFile, role: meta.role, status: 'ERROR', error: exp.errors.join('; ') });
  meta.explore = (meta.explore || (cfg.explore?.defaultOn ? 'on' : 'off')).toLowerCase();
  if (cfg._v3) meta.check = 'off'; // loop v3: checks run in the verifier's scratch copy, not in the writer's loop
  const tk = cfg.thinkPolicy === 'off' ? { think: false, why: 'model policy: never think' } : decideThink(meta, roleCfg, body);
  meta._think = tk.think;
  let system = lv2.rolePrompt(HOME, cfg, meta.role);
  const qaC = qa.compose(HOME, root, meta, system); system = qaC.system; // QA cards appended after the role prompt
  const explore = meta.explore === 'on' ? makeExploreTools(root, buildFileIndex(root), cfg.explore) : null;
  if (explore) system += '\n\n' + lv2.loadPrompt(HOME, 'explore', lv2.BUILTIN_ROLE.explore).replace(/\{maxCalls\}/g, cfg.explore.maxCalls);
  // In-VM tools: only for a VM that lc created AND that is leased to this task's agent (the lease is granted by
  // a Claude agent with `lc vm open`). Lifecycle (create/start/stop/destroy) is never offered to the model.
  let vmTools = null;
  if (meta.vm && meta.role !== 'browsertest') {
    let name;
    try { name = vmm.vmName(meta.vm); } catch (e) { return save(p, { task: taskFile, role: meta.role, status: 'ERROR', error: e.message }); }
    vmTools = makeVmTools(cfg, name, root, { agent, task: path.relative(root, taskFile) });
  }
  // Model-driven browser (role browsertest): runs ONLY inside the leased lc VM (no network adapter), driven through
  // the VM broker; the VM is reset when the task ends.
  let brTools = null;
  if (meta.role === 'browsertest') {
    const visionUp = await visionReady(cfg);
    brTools = makeVmBrowserTools(cfg, vmm.vmName(meta.vm), root, meta, visionUp ? (img, q) => kit.look(postJson, cfg, img, q) : null, path.basename(taskFile, '.md'));
    OPEN_BROWSERS.set(taskFile, brTools);
  }
  // Check sandbox (shared check VMs registered for this repo): the worker's staged edits are checked there and
  // failures go back to it; run_command is offered only after its first answer (sbOn).
  let sandbox = null, sbOn = false;
  meta._doneWhen = lv2.doneWhenCommands(body);
  try { sandbox = makeCheckSandbox(cfg, root, meta, agent); } catch (e) { sandbox = null; }
  const scopeTxt = Object.entries(regionScopes(meta.allow)).map(([f, ns]) => {
    const real = meta.allow.map(a => String(a).split('#')[0]).find(x => x.toLowerCase() === f) || f;
    return `In ${real} you may ONLY change code inside the section(s) ${ns.map(n => `"${n}"`).join(', ')} (between their #region and #endregion lines; keep those marker lines). Start with read_file(path="${real}", section="${ns[0]}"). Edits anywhere else in that file are refused.`;
  }).join('\n');
  const newFiles = v5.missingAllowPaths(root, meta.allow);
  const allowLine = meta.allow.length ? `\n\nYou may only edit these files: ${meta.allow.map(a => String(a).split('#')[0]).filter((x, i, l) => l.indexOf(x) === i).map(x => (newFiles.includes(x) ? `${x} (${v5.NEW_FILE_HINT})` : x)).join(', ')}${scopeTxt ? '\n' + scopeTxt : ''}` : '';
  const knowFile = path.join(root, '.lc', 'KNOWLEDGE.md');
  let knowText = '', ruleText = '';
  if (fs.existsSync(knowFile)) {
    const know = fs.readFileSync(knowFile, 'utf8').trim();
    if (know && !(meta.continue && cfg.compactContinue !== false)) knowText = `## Project knowledge (shared notes from the team; follow them)\n${know.slice(0, cfg.knowledgeMaxChars || 6000)}\n\n`;
  }
  let memIds = [];
  const memCfg = { ...mem.MEM_DEFAULTS, ...(cfg.memory || {}) };
  if (memCfg.enabled && meta.role !== 'memory' && !(meta.continue && cfg.compactContinue !== false)) {
    const m = lib.memoryVersion(cfg) === 2 ? lib.retrieveForTask(root, { allow: meta.allow, brief: body, kind: meta.kind, cfg, home: HOME, cite: !!meta.cite }) : mem.retrieve(root, { allow: meta.allow, text: body }, memCfg.maxPromptChars);
    if (m.text) { ruleText = `## Lessons from earlier work in this repo (memory; follow unless the task says otherwise)\n${m.text}\n\n`; memIds = m.ids; }
  }
  // Stable prompt order (explore v2): system -> repo knowledge -> rules/lessons -> brief + task context, so tasks of one repo share a byte-identical start for the server's prompt cache.
  exp.text = qaC.prefix + x2.orderUserParts({ knowledge: knowText, rules: ruleText, body: exp.text });
  const messages = [{ role: 'system', content: system }, { role: 'user', content: exp.text + allowLine }];
  // Shared scout (loop v4): a fork starts from the scout's exact history (byte-identical prefix) and may make only a few private calls.
  if (ropts.fork?.messages) {
    messages.length = 0;
    messages.push(...JSON.parse(JSON.stringify(ropts.fork.messages)), { role: 'user', content: `Exploration for this task was already done above (shared with the other candidates). You may make at most ${cfg.explore.maxCalls} more tool calls of your own if something is missing, then write your answer with submit_edits. Work independently: your own approach, your own edit blocks.` });
  }
  let contInfo = null;
  if (meta.continue) {
    // `lc reply`: keep the worker's own conversation (what it read and wrote) and add the feedback as a new turn.
    const prevFile = path.resolve(path.dirname(taskFile), meta.continue);
    const prev = JSON.parse(fs.readFileSync(prevFile, 'utf8'));
    const fbText = `Feedback on your change:\n${exp.text}${allowLine}\n\nThe files are still in their ORIGINAL state (your previous change was not applied). Reply with the COMPLETE set of edit blocks for the whole task, corrected (they replace your previous answer).`;
    let compact = null;
    if (cfg.compactContinue !== false) {
      // Compact retry (loop tuner 2026-11-10): brief + previous change as canonical blocks + feedback + deduped reads, instead of the whole old
      // conversation (tool turns, reasoning and a 70-90 KB previous answer: 225-320 KB per retry in chains).
      try { const pr = JSON.parse(fs.readFileSync(prevFile.replace(/\.conv\.json$/, '.result.json'), 'utf8')); compact = ctx.compactContinue(prev, pr.edits, pr.notes, fbText, { allow: meta.allow }); } catch {}
    }
    messages.length = 0;
    if (compact) { messages.push(...compact.messages); contInfo = { compact: true, fromChars: compact.prevChars, toChars: JSON.stringify(compact.messages).length }; }
    else messages.push(...prev, { role: 'user', content: fbText });
  }
  let stats = { tokens: 0, promptTokens: 0, tps: 0, rounds: 0, toolCalls: 0 };
  if (contInfo) stats.continueCompact = contInfo;
  // Section compaction (cfg.compact; see compact.mjs): once the history passes a token threshold, old read/grep results of files this
  // task may NOT edit and old reasoning blocks are replaced by short summaries, one small model call per section. Everything else stays
  // byte-identical; the closing call still builds its reads digest from the ORIGINAL history (rawView), so edits never rest on a summary.
  let rawHist = null, compactions = 0;
  const rawView = () => (rawHist ? rawHist.concat(messages.slice(rawHist.length)) : messages);
  // Pool pressure (owner 2026-11-27): while the shared KV pool is over the admission budget, the LARGEST running contexts
  // (top half by ctx) compact first: lower threshold, no maxCompactions cap, and old reasoning is dropped without a
  // summary call (reasoning is never SEARCH text for edits). Smaller tasks are left alone.
  function poolPressure(cc) {
    const sc = SLOT_CTX.getStore(), adm = sc?.opts?.admit;
    if (!adm || cc.pressure === false) return false;
    try {
      return coord.underPressure(coord.activeSlots(HOME, sc.opts.maxAgeMs), sc.slot, adm);
    } catch { return false; }
  }
  // Hard per-task cap (owner 2026-11-27: "the context never overflows, whatever the job"): before every model call a
  // history over compact.maxTaskTokens is cut down WITHOUT model calls: every old section (beyond the last 2 turns) becomes
  // a stub; if it is still over, the largest remaining tool results are cut to head + tail. Applies to every tool-using task.
  function enforceCap(cc) {
    const cap = cc?.maxTaskTokens ?? 56000;
    if (!cap || cmp.estimateTokens(messages) <= cap) return;
    const before = cmp.estimateTokens(messages);
    const plan = cmp.planCompaction(messages, { allow: meta.allow, keepTurns: 2, thresholdTokens: 0, minToolChars: 400, minReasoningChars: 200, force: true });
    const stub = s => s.kind === 'editable' ? cmp.editableStub(s) : s.kind === 'reasoning' ? cmp.reasoningStub() : `${cmp.COMPACT_MARK} ${s.title}: removed (context cap); call the tool again if you need it.`;
    if (plan.sections.length) {
      rawHist = rawView().slice(0, messages.length);
      const next = cmp.applyCompaction(messages, new Map(plan.sections.map(s => [s.idx, stub(s)])));
      messages.length = 0; messages.push(...next);
      if (explore) explore.forget([...new Set(plan.sections.filter(s => s.kind === 'read' || s.kind === 'editable').map(s => s.rel))], plan.sections.some(s => s.kind === 'grep'));
    }
    for (let guard = 0; guard < 20 && cmp.estimateTokens(messages) > cap; guard++) { // still over: trim the biggest tool result
      let bi = -1; for (let i = 2; i < messages.length; i++) if (messages[i].role === 'tool' && typeof messages[i].content === 'string' && (bi < 0 || messages[i].content.length > messages[bi].content.length)) bi = i;
      if (bi < 0 || messages[bi].content.length < 2000) break;
      const c = messages[bi].content, keep = Math.floor(c.length / 4);
      messages[bi] = { ...messages[bi], content: c.slice(0, keep) + `\n... [${c.length - 2 * keep} chars cut: context cap; read a narrower range if you need this part] ...\n` + c.slice(-keep) };
    }
    stats.capCompactions = (stats.capCompactions || 0) + 1; stats.compactTokensSaved = (stats.compactTokensSaved || 0) + before - cmp.estimateTokens(messages);
  }
  async function maybeCompact() {
    const cc = cfg.compact;
    if (!cc || cc.enabled !== true) return;
    if (!explore || vmTools || brTools) return enforceCap(cc);
    const pressure = poolPressure(cc);
    const plan = cmp.planCompaction(messages, { allow: meta.allow, keepTurns: cc.keepTurns ?? 4, thresholdTokens: pressure ? (cc.pressureThresholdTokens ?? 8000) : (cc.thresholdTokens ?? 28000), minToolChars: cc.minToolChars ?? 1500, minReasoningChars: cc.minReasoningChars ?? 700, editableAfterTokens: cc.editableAfterTokens ?? 30000, editableIdleTurns: cc.editableIdleTurns ?? 3 });
    // free stubs (idle editable reads; reasoning under pool pressure) are always taken; summary calls only within maxCompactions
    const summarize = compactions < (cc.maxCompactions ?? 3) || pressure;
    if (!plan.needed || (!summarize && !plan.sections.some(s => s.kind === 'editable'))) return enforceCap(cc);
    const secs = [...plan.sections].filter(s => summarize || s.kind === 'editable').sort((a, b) => b.chars - a.chars).slice(0, cc.maxSections ?? 12);
    const sums = new Map(); let tin = 0, tout = 0;
    for (const s of plan.sections) if (s.kind === 'editable') sums.set(s.idx, { sec: s, text: cmp.editableStub(s) });
    if (pressure) for (const s of secs) if (s.kind === 'reasoning') sums.set(s.idx, { sec: s, text: cmp.reasoningStub() });
    const queue = secs.filter(s => !sums.has(s.idx));
    const small = { temperature: 0.3, top_p: 0.9, top_k: 20 };
    await Promise.all(Array.from({ length: Math.min(cc.concurrency ?? 4, queue.length) }, async () => {
      for (let s; (s = queue.shift());) {
        try {
          const r = await chat(cfg, cmp.sectionPrompt(s, body), { ...small, max_tokens: s.kind === 'reasoning' ? 220 : 450 }, { _think: false }, null);
          tin += r.promptTokens; tout += r.tokens;
          const t = String(r.content || '').trim();
          if (t && t.length < s.chars * 0.6 && !/<tool_call>/.test(t)) sums.set(s.idx, { sec: s, text: cmp.sectionReplacement(s, t) });
        } catch {}
      }
    }));
    if (!sums.size) return enforceCap(cc);
    rawHist = rawView().slice(0, messages.length);
    const before = cmp.estimateTokens(messages);
    const next = cmp.applyCompaction(messages, new Map([...sums].map(([i, v]) => [i, v.text])));
    messages.length = 0; messages.push(...next);
    explore.forget([...new Set([...sums.values()].filter(v => v.sec.kind === 'read' || v.sec.kind === 'editable').map(v => v.sec.rel))], [...sums.values()].some(v => v.sec.kind === 'grep'));
    if (queue.length || secs.some(s => s.kind !== 'editable')) compactions++; // free editable stubs do not use up the summary budget
    if (pressure) stats.pressureCompactions = (stats.pressureCompactions || 0) + 1;
    const ed = [...sums.values()].filter(v => v.sec.kind === 'editable').length;
    if (ed) stats.editableStubs = (stats.editableStubs || 0) + ed;
    stats.compactions = compactions; stats.compactTokensSaved = (stats.compactTokensSaved || 0) + before - cmp.estimateTokens(messages); stats.compactSections = (stats.compactSections || 0) + sums.size; stats.compactCallTokens = (stats.compactCallTokens || 0) + tin + tout;
    enforceCap(cc);
  }
  const add = r => { stats.tokens += r.tokens; stats.promptTokens += r.promptTokens; stats.cachedTokens = (stats.cachedTokens || 0) + (r.cachedTokens || 0); stats.tps = r.tps || stats.tps; stats.rounds++; };
  // The scout reached its closing call: hand its history to the forks (once).
  const scoutReady = snap => { const sc = ropts.scout; if (!sc || sc.done || !snap) return; sc.done = true; if (!explore) return sc.resolve(null); // nothing explored: nothing to share
    stats.scout = true; sc.resolve(snap); };
  if (ropts.fork) stats.scoutShared = true;

  // One model turn; with explore on, keep answering read-only tool calls until it writes its answer.
  async function turn() {
    for (;;) {
      const toolDefs = explore || vmTools || brTools || sbOn ? [...(explore?.defs || []), ...(vmTools?.defs || []), ...(brTools?.defs || []), ...(sbOn ? sandbox.defs : []), TEXT_ROLES.has(meta.role) ? SUBMIT_TOOLS.review : SUBMIT_TOOLS.edits] : null;
      await maybeCompact();
      const scoutSnap = ropts.scout && !ropts.scout.done ? JSON.parse(JSON.stringify(messages)) : null; // history before this call: what forks start from
      const r = await chat(cfg, messages, roleCfg, meta, toolDefs);
      add(r);
      const tooled = !!(explore || vmTools || brTools || sbOn);
      if (tooled && !r.toolCalls.length) { const t = textToolCalls(r.content); if (t.length) { r.toolCalls = t; r.content = ''; } }
      const submitted = tooled ? submittedAnswer(r.toolCalls) : null;
      if (submitted !== null) { r.content = submitted; r.toolCalls = []; scoutReady(scoutSnap); return r; }
      if (!tooled || !r.toolCalls.length) { scoutReady(scoutSnap); return r; }
      // Keep the model's reasoning in the history: without it, a thinking model forgets why it called a tool
      // and calls the same tool again every round.
      messages.push({ role: 'assistant', content: r.content || '', ...(r.reasoning ? { reasoning_content: r.reasoning } : {}), tool_calls: r.toolCalls });
      for (const tc of r.toolCalls) {
        stats.toolCalls++;
        const tn = tc.function?.name || '';
        const content = (tn === 'run_command' || tn === 'wait') && sbOn ? await sandbox.call(tn, tc.function?.arguments)
          : tn === 'wait' ? await waitTool(tc.function?.arguments)
          : (tn.startsWith('vm_') || tn.startsWith('browser_')) && meta.vm && (touchVm(vmm.vmName(meta.vm)), false) ? ''
          : tn.startsWith('vm_') && vmTools ? await vmTools.call(tn, tc.function?.arguments)
          : tn.startsWith('browser_') && brTools ? await brTools.call(tn, tc.function?.arguments)
          : explore ? explore.call(tn, tc.function?.arguments) : `tool ${tn} is not available`;
        messages.push({ role: 'tool', tool_call_id: tc.id, content });
      }
      // loop v5 (brief 208): once, at ~2/3 of the read budget, remind the writer to write (carried by the last tool result)
      if (explore && !stats.budgetNudged && v5.budgetNudgeDue(explore.state.calls, cfg.explore.maxCalls, { frac: cfg.explore.budgetNudgeFrac ?? 0.67, on: cfg.explore.budgetNudge === true })) {
        const lm = messages[messages.length - 1];
        if (lm && lm.role === 'tool') { lm.content = String(lm.content || '') + '\n\n' + v5.BUDGET_NUDGE_TEXT; stats.budgetNudged = true; }
      }
      if ((explore && explore.state.calls > cfg.explore.maxCalls + (cfg.explore.finalizeExtra ?? 0)) || (vmTools && vmTools.state.calls > (cfg.vm?.maxToolCalls || 60))
        || (brTools && brTools.state.calls > (cfg.browser?.maxToolCalls || bt.BROWSER_DEFAULTS.maxToolCalls) + 4)
        || (sbOn && sandbox.runsUsed > sandbox.opts.maxRuns + 3)) {
        let f;
        const GR = Math.max(0, +(cfg.explore?.graceReads ?? 2));
        scoutReady(JSON.parse(JSON.stringify(messages)));
        if (cfg.cleanFinal !== false && meta.role !== 'browsertest' && !vmTools && !brTools) {
          // CLEAN closing call (loop tuner 2026-11-10): after ~15-25 tool turns the model keeps emitting tool-call markup even with
          // tools off (10+ NO_EDITS). Rebuild the conversation as brief + deduped reads + instruction and ask once more.
          const fin = ctx.finalMessages(rawView(), { allow: meta.allow, maxChars: cfg.explore.digestChars || 40000 });
          const fm = { ...meta, _think: cfg.thinkPolicy === 'off' ? false : cfg.finalThink === 'same' ? meta._think : (cfg.finalThink === 'on') };
          let cm = fin.messages, extra = '';
          f = await chat(cfg, cm, roleCfg, fm, null);
          add(f);
          for (let g = 0; g < GR && /<tool_call>|<function=/.test(f.content); g++) { // loop v5 (T1): tool-call markup in the closing answer is honoured by serving the read (cfg.explore.graceReads, default 2)
            const want = textToolCalls(f.content)[0];
            const served = explore && want ? explore.grace(want.function?.name, want.function?.arguments) : null;
            extra += served ? `One more small read, served as text:\n${served}\n\n` : '';
            cm = [fin.messages[0], fin.messages[1], { role: 'user', content: fin.messages[2].content.replace(ctx.FINAL_INSTRUCTION, extra + 'Reply with edit blocks ONLY (plain text), then NOTES. You cannot call tools.\n\n' + ctx.FINAL_INSTRUCTION) }];
            f = await chat(cfg, cm, roleCfg, fm, null);
            add(f);
          }
          messages.length = 0;
          messages.push(cm[0], cm[1], { role: 'user', content: cm[2].content.replace(ctx.FINAL_INSTRUCTION, 'Write your final answer: edit blocks (FILE / SEARCH / REPLACE), then NOTES.') });
          stats.cleanFinal = (stats.cleanFinal || 0) + 1; stats.digestChars = fin.digest.chars;
        } else {
        messages.push({ role: 'user', content: 'Stop exploring now. Tools are disabled. Write your final answer in the required format (edit blocks, then NOTES).' });
        f = await chat(cfg, messages, roleCfg, meta, null);
        add(f);
        // Grace reads: a model that ran out of budget one range short of its answer kept asking for that range
        // and ended NO_EDITS (audit 2026-11-08). Serve up to 2 small reads (as text), then insist.
        for (let g = 0; g < GR + 1 && /<tool_call>|<function=/.test(f.content); g++) {
          const want = textToolCalls(f.content)[0];
          const served = g < GR && explore && want ? explore.grace(want.function?.name, want.function?.arguments) : null;
          messages.push({ role: 'assistant', content: f.content }, { role: 'user', content: served
            ? `Tools are closed; this one last small read is served as text:\n${served}\n\nNow write the final answer: edit blocks, then NOTES.`
            : 'Tool calls are not available any more. Using only what you already read, write the final answer now: edit blocks, then NOTES.' });
          f = await chat(cfg, messages, roleCfg, meta, null);
          add(f);
        }
        }
        const sub = /<tool_call>|<function=/.test(f.content) ? submittedAnswer(textToolCalls(f.content)) : null;
        if (sub) { f.content = sub; f.toolCalls = []; }
        return f;
      }
    }
  }

  let r = await turn();
  let transcript = r.content;
  const result = { task: taskFile, root, role: meta.role, allow: meta.allow, think: tk.think, thinkWhy: tk.why, explore: meta.explore === 'on', memUsed: memIds };
  const exploreInfo = () => ({ ...(explore ? { filesRead: [...explore.state.read], exploreChars: explore.state.chars, toolLog: explore.state.log } : {}), ...(vmTools ? { vmLog: vmTools.state.log } : {}),
    ...(brTools ? { browserLog: brTools.state.log, screenshots: brTools.state.shots.map(f => path.relative(root, f)), blockedRequests: brTools.state.blocked.length } : {}) });

  if (TEXT_ROLES.has(meta.role)) {
    const v = /VERDICT:\s*(PASS|FAIL)/i.exec(r.content);
    const status = meta.role === 'reviewer' ? (v ? v[1].toUpperCase() : 'UNCLEAR') : (r.content.trim() ? (r.finish === 'length' ? 'TRUNCATED' : 'OK') : 'NO_ANSWER');
    Object.assign(result, { status, finish: r.finish });
    if (meta.role === 'attacker') {
      const v = rt.parseVerdict(r.content);
      Object.assign(result, { verdict: v.verdict, severity: v.severity, evidence: rt.redact(v.evidence, 240) });
      if (meta.job && meta.hyp) try { rt.recordAttempt(root, meta.job, meta.hyp, path.relative(root, taskFile), r.content); } catch (e) { result.ledgerError = e.message; }
    }
    if (meta.role === 'hunter') result.suspicious = rt.parseSuspicious(r.content).map(s => ({ ...s, text: rt.redact(s.text, 220) }));
    fs.writeFileSync(p.out, r.content);
    fs.writeFileSync(p.conv, JSON.stringify([...messages, { role: 'assistant', content: r.content }]));
    if (meta.cards) try { result.qa = qa.recordTask(root, HOME, meta, r.content, { task: path.relative(root, taskFile), agent }); } catch (e) { result.qaError = e.message; }
    return save(p, { ...result, ...stats, ...exploreInfo(), seconds: (Date.now() - t0) / 1000 });
  }

  // Truncated answer (hit max_tokens: whole-file rewrites, 100-block modules, runaway text): keep the COMPLETE blocks and
  // ask once, from a clean prompt, for the rest instead of discarding 10-20 minutes of generation (loop tuner 2026-11-10).
  if (r.finish === 'length' && cfg.salvageTruncated !== false && (explore || !meta.continue)) {
    const first = parseEdits(ctx.salvageText(r.content));
    first.blocks = ctx.mergeBlocks([], first.blocks); // runaway repetition (the same block 50-100 times) collapses to its unique blocks
    const instruction = first.blocks.length ? ctx.continuationRequest(first.blocks, 'Plain text, no tool calls. ') : 'Your previous answer was cut off at the output limit before any edit block was complete. Be compact: small SEARCH hunks (never a whole file in SEARCH), shortest correct code, plain text blocks (no JSON, no tool calls), then NOTES.';
    const fin = ctx.finalMessages(rawView(), { allow: meta.allow, maxChars: cfg.explore?.digestChars || 40000, instruction });
    const f2 = await chat(cfg, fin.messages, roleCfg, { ...meta, _think: cfg.thinkPolicy === 'off' ? false : cfg.finalThink === 'same' ? meta._think : (cfg.finalThink === 'on') }, null);
    add(f2);
    const second = parseEdits(ctx.salvageText(f2.content));
    const merged = ctx.mergeBlocks(first.blocks, second.blocks);
    transcript += '\n\n----- truncated: continuation -----\n\n' + f2.content;
    stats.salvaged = { first: first.blocks.length, second: second.blocks.length };
    if (merged.length) {
      messages.length = 0;
      messages.push(fin.messages[0], fin.messages[1], { role: 'user', content: fin.messages[2].content.replace(instruction, 'Write your final answer: edit blocks, then NOTES.') });
      r = { ...f2, content: ctx.serializeBlocks(merged, second.notes || first.notes), finish: f2.finish };
    }
  }
  let parsed = parseEdits(r.content);
  let plan = planEdits(root, parsed.blocks, meta.allow);
  // Format retry: an answer with NO edit blocks (tool-call markup, prose, a header variant) gets one reminder turn with tools
  // closed before the task is marked NO_EDITS (loop tuner 2026-11-10: 10 of 15 NO_EDITS in one project were this).
  // Malformed blocks (parse errors, no usable block) get the same retry; the reminder names what was wrong (loop tuner 2026-11-26).
  let formatRetries = 0;
  for (let k = 0; k < (cfg.formatRetry ?? 1) && !parsed.blocks.length && r.finish !== 'length'
    && !/BLOCKED:|nothing (needs|to) (to )?(change|do)|already (applied|done|in place|implemented|present)|no (edits|changes) (are |is )?(needed|required)/i.test(r.content); k++) {
    formatRetries++;
    const want = textToolCalls(r.content)[0];
    const served = explore && want ? explore.grace(want.function?.name, want.function?.arguments) : null;
    messages.push({ role: 'assistant', content: r.content || '(no answer)' }, { role: 'user', content: (served ? `Tools are closed; this one last small read is served as text:
${served}

` : '')
      + (v5.missingAllowPaths(root, meta.allow).length ? `${v5.missingAllowPaths(root, meta.allow).join(', ')} does not exist yet: ${v5.NEW_FILE_HINT} (FILE: path, <<<<<<< SEARCH with nothing under it, =======, the whole file, >>>>>>> REPLACE). ` : '')
      + (parsed.errors.length ? `Your edit blocks were malformed (${parsed.errors.slice(0, 3).join('; ')}). Each block is exactly: a line "FILE: path", then "<<<<<<< SEARCH", the exact old lines, "=======", the new lines, ">>>>>>> REPLACE". ` : 'Your reply contained no edit blocks. ') + 'Reply NOW with only edit blocks in the FILE: / <<<<<<< SEARCH / ======= / >>>>>>> REPLACE format (plain text, no JSON, no tool calls), then NOTES. SEARCH text must be copied from the code you already saw. If the task cannot be done, reply with no blocks and NOTES: BLOCKED: <why>; if nothing needs changing, NOTES: NOTHING TO CHANGE: <why>.' });
    const f = await chat(cfg, messages, roleCfg, meta, null);
    add(f);
    const pf = parseEdits(f.content);
    transcript += '\n\n----- format retry -----\n\n' + f.content;
    if (pf.blocks.length || /BLOCKED:/i.test(f.content)) { r = f; parsed = pf; plan = planEdits(root, parsed.blocks, meta.allow); break; }
    r = f;
  }
  // lc reply / autofix: the worker may answer with a delta on top of its previous change instead of a full set.
  if (meta.continue && plan.errors.length && parsed.blocks.length) {
    try {
      const prevRes = JSON.parse(fs.readFileSync(path.resolve(path.dirname(taskFile), meta.continue).replace(/\.conv\.json$/, '.result.json'), 'utf8'));
      const rv = planRevision(root, prevRes.edits || [], parsed.blocks, meta.allow);
      if (rv.layered) { parsed = { ...parsed, blocks: rv.blocks }; plan = rv.plan; }
    } catch {}
  }
  // Self-repair: send failing blocks back to the same conversation once, without involving the orchestrator.
  let repairs = 0;
  for (let k = 0; k < (cfg.autoRepair || 0) && (plan.errors.length || parsed.errors.length) && parsed.blocks.length && r.finish !== 'length'; k++) {
    const errs = [...parsed.errors, ...plan.errors.map(e => `block ${e.block} (${e.file}): ${e.error}`)];
    messages.push({ role: 'assistant', content: r.content },
      { role: 'user', content: `These edit blocks could not be applied:\n- ${errs.join('\n- ')}\n\nResend the COMPLETE set of edit blocks for this task (all of them, corrected). Copy SEARCH text exactly from the code in the task or from what you read.` });
    r = await turn();
    repairs++;
    transcript += `\n\n----- repair round ${k + 1} -----\n\n` + r.content;
    parsed = parseEdits(r.content);
    plan = planEdits(root, parsed.blocks, meta.allow);
  }
  // Check loop: run the task's checks on the staged edits in the sandbox; on new failures the same worker gets the
  // output plus run_command and resends its edits (at most check.maxRounds times).
  let verify = null, convLast = null;
  if (sandbox && plan.files.length && !plan.errors.length && !parsed.errors.length && r.finish !== 'length') {
    try {
      let selfTested = !sandbox.opts.selfTest, fixRounds = 0;
      const prior = { selfTest: null };
      for (let k = 0; k < 8; k++) {
        const overlay = Object.fromEntries(plan.files.map(f => [f.rel, restoreEol(f, f.cur)]));
        const res = await sandbox.runChecks(overlay);
        const failed = res.filter(x => x.exit !== 0 && !x.preexisting);
        verify = { ...(verify || {}), pass: !failed.length, rounds: k + 1, fixRounds, slot: sandbox.slotName, focus: lv2.focusLabel(meta, sandbox.cmds, repoDefaultChecks(root)), ...(prior.selfTest ? { selfTest: prior.selfTest } : {}),
          results: res.map(x => ({ command: x.command, exit: x.exit, preexisting: !!x.preexisting, blindDelta: x.blindDelta || undefined, seconds: x.seconds, tail: x.out.slice(-1200), newErrors: (x.fresh || []).slice(0, 20) })) };
        if (failed.length && fixRounds >= sandbox.opts.maxRounds) break;
        if (!failed.length && selfTested) break;
        sbOn = true;
        if (explore) { explore.state.calls = Math.min(explore.state.calls, Math.max(0, cfg.explore.maxCalls - 6)); explore.state.chars = Math.min(explore.state.chars, Math.max(0, cfg.explore.maxChars - 20000)); }
        let ask;
        if (failed.length) {
          fixRounds++;
          ask = `Your edits were applied to a sandbox copy of the repository (isolated VM) and these checks FAILED:\n\n${failed.map(x => `$ ${x.command}   (exit ${x.exit})\n${x.out}`).join('\n\n')}\n\nFix the cause. You may investigate with run_command (runs in that sandbox with your edits applied) and the read tools. Then send your corrected edit blocks: either the COMPLETE set written against the ORIGINAL repository files (they are unchanged; your edits exist only in the sandbox), or only the additional fixes written against your previous version. Fix only what your change caused.`;
        } else {
          // Self-test: checks pass; the worker now exercises its change itself before it is handed to the lead.
          selfTested = true; sandbox.resetRuns(sandbox.opts.selfTestRuns || 4);
          ask = `Your edits are applied in a sandbox copy of the repository (isolated VM, no network) and the checks pass (${res.map(x => x.command).join(', ') || 'none'}). Before this goes to the lead engineer, TEST your change yourself with run_command (at most ${sandbox.opts.selfTestRuns || 4} commands): run the most relevant existing sims/tests (e.g. \`npm run sim <name>\`, see tools/sims/) or a short \`node -e\` / script that exercises the new behaviour, especially the edge cases of the brief. Then reply EITHER with corrected edit blocks (if a test showed a problem), OR with the line \`SELF-TEST: OK\` followed by one line per command you ran and what it showed. Do not resend unchanged edits.`;
        }
        messages.push({ role: 'assistant', content: r.content }, { role: 'user', content: ask });
        const r2 = await turn();
        transcript += `\n\n----- ${failed.length ? 'check' : 'self-test'} round ${k + 1} -----\n\n` + r2.content;
        const p2 = parseEdits(r2.content);
        if (!failed.length && !p2.blocks.length) { prior.selfTest = (r2.content.match(/SELF-TEST:[\s\S]*/i) || [r2.content])[0].trim().slice(0, 1500); verify.selfTest = prior.selfTest; convLast = r2.content; break; }
        const rv = planRevision(root, parsed.blocks, p2.blocks, meta.allow);
        if (r2.finish === 'length' || !p2.blocks.length || p2.errors.length || rv.plan.errors.length) { verify.note = 'repair answer unusable; previous edits kept'; break; }
        if (rv.layered) verify.layered = (verify.layered || 0) + 1;
        r = r2; parsed = { ...p2, blocks: rv.blocks }; plan = rv.plan;
      }
    } catch (e) { verify = { error: String(e.message || e).slice(0, 300) }; }
    finally { sandbox.release(); verify && (verify.log = sandbox.log); }
  }
  fs.writeFileSync(p.out, transcript);
  fs.writeFileSync(p.conv, JSON.stringify([...messages, { role: 'assistant', content: convLast ?? r.content }]));

  const blocked = /BLOCKED:/i.test(parsed.notes) && !parsed.blocks.length;
  const noop = !blocked && !parsed.blocks.length && r.finish !== 'length' && /NOTHING TO CHANGE/i.test(parsed.notes || '');
  const diff = plan.files.length ? makeDiff(p.work, plan.files) : '';
  fs.writeFileSync(p.diff, diff);
  const errs = [...parsed.errors.map(e => ({ error: e })), ...plan.errors];
  let status = 'OK';
  if (r.finish === 'length') status = 'TRUNCATED';
  else if (blocked) status = 'BLOCKED';
  else if (!parsed.blocks.length) status = 'NO_EDITS';
  else if (errs.length) status = plan.files.length ? 'PARTIAL' : 'FAIL';
  // Allow-listed files (exact names) the answer never touched: often a forgotten half of the task (audit
  // 2026-11-08: a task reported OK with 2 of its 3 files missing). Surface it to digest and reviewers.
  const untouched = (meta.allow || []).map(g => String(g).replace(/#[^/]*$/, '')).filter(g => !/[*?]/.test(g))
    .filter((g, i, a) => a.indexOf(g) === i && !plan.files.some(f => f.rel === g));
  if (status === 'NO_EDITS') parsed.notes = `NO_EDITS reason: ${ctx.noEditsReason(r.content, r.finish)}${parsed.notes ? ' | ' + String(parsed.notes).replace(/\s+/g, ' ').slice(0, 160) : ''}`;
  const notes = untouched.length && parsed.blocks.length ? `${parsed.notes || ''}\nLC CHECK: no edits for allow-listed file(s): ${untouched.join(', ')} (intended?)`.trim() : parsed.notes;
  if (meta.cards) try { result.qa = qa.recordTask(root, HOME, meta, parsed.notes || '', { task: path.relative(root, taskFile), agent }); } catch (e) { result.qaError = e.message; }
  return save(p, {
    ...result, status, notes, untouched, errors: errs, ...(verify ? { verify } : {}),
    blocks: parsed.blocks.length, ...diffStat(diff),
    files: plan.files.map(f => ({ rel: f.rel, existed: f.exists, origSha: sha(f.origRaw), staged: path.relative(path.dirname(taskFile), path.join(p.work, 'b', f.rel)) })),
    edits: parsed.blocks, ...stats, ...(formatRetries ? { formatRetries } : {}), ...(noop ? { noop: true } : {}), repairs, ...exploreInfo(), seconds: (Date.now() - t0) / 1000, applied: false,
  });
}

let ARCH_CFG = {};
export function setArchCfg(c) { ARCH_CFG = c; }
// Child command lines of `lc run w1 w2 --chain [--detach]` (pure): one `run <wave> <the other flags>` per wave, in order; --chain is dropped,
// --detach (and every other flag) is passed through, so detached waves are all submitted before the parent exits.
export function chainPlan(argvAfterNode, waves) {
  const rest = argvAfterNode.slice();
  const drop = a => { const i = rest.indexOf(a); if (i >= 0) { rest.splice(i, 1); return true; } return false; };
  drop('run'); drop('--chain'); for (const w of waves) drop(w);
  return { detach: rest.includes('--detach'), children: waves.map(w => ({ wave: w, argv: ['run', w, ...rest] })) };
}
const TASK_INFO = new Map(); // task file -> { agent, kind, queueSec } from its queue ticket (for state/task-log.jsonl)
function save(p, obj) { fs.writeFileSync(p.result, JSON.stringify(obj, null, 2)); arch.archiveTask(HOME, ARCH_CFG, p.result, obj); try { if (obj && obj.task && obj.status && !process.env.NODE_TEST_CONTEXT && process.env.LC_STATS !== 'off') lcstats.appendJsonl(lcstats.logFiles(HOME).tasks, lcstats.taskRecord(obj, TASK_INFO.get(path.resolve(String(obj.task))) || {})); } catch {} return obj; }

export function v3Line(name, r, applied) {
  const h = r.v3.haiku || {}, tok = (h.input || 0) + (h.cacheRead || 0) + (h.cacheWrite || 0) + (h.output || 0);
  const cost = `${r.tokens || 0} local tok, checker ${tok} tok $${(h.cost || 0).toFixed(3)}, ${(r.seconds || 0).toFixed(0)}s${r.v4 ? ', ' + v4.v4Suffix(r) : ''}${r.v5 ? ', ' + v5.v5Suffix(r) : ''}`;
  if (r.status === 'OK') return `${name.padEnd(28)} PASS${applied === undefined ? '' : applied ? ' applied' : ' (NOT applied)'} ${r.files.length}f +${r.add}/-${r.del}  (${r.v3.fixRounds ? r.v3.fixRounds + ' fix round(s), ' : ''}${cost})`;
  if (r.status === 'NOOP') return `${name.padEnd(28)} NOOP: writer says nothing to change: ${String(r.v3.note || "").replace(/^WRONG:\s*/i, "").replace(/\s+/g, " ").slice(0, 170)}  [note: ${r.v3.noteFile || "-"}; ${cost}]`;
  const why = String(r.v3.note || r.error || r.status).split('\n').find(l => /^WRONG:/i.test(l)) || String(r.v3.note || r.error || r.status).split('\n')[0];
  return `${name.padEnd(28)} ESCALATE: ${why.replace(/^WRONG:\s*/i, '').replace(/\s+/g, ' ').slice(0, 170)}  [note: ${r.v3.noteFile || '-'}; ${cost}]`;
}
function line(r) {
  const name = path.basename(r.task).replace(/\.md$/, '');
  if (r.v3) return v3Line(name, r);
  const parts = [name.padEnd(28), (r.role || '').padEnd(8), ws.effStatus(r).padEnd(9)];
  if (r.files) parts.push(`${r.files.length} file(s) +${r.add} -${r.del}`);
  if (r.tokens != null) parts.push(`${r.tokens} tok`, `${(r.tps || 0).toFixed(1)} tok/s`, `${(r.seconds || 0).toFixed(0)}s`);
  if (r.think != null) parts.push(r.think ? 'think' : 'no-think');
  if (r.explore) parts.push(`explore ${r.toolCalls || 0} calls, read ${(r.filesRead || []).length} file(s)`);
  if (r.repairs) parts.push(`repair x${r.repairs}`);
  let s = parts.join('  ');
  for (const e of r.errors || []) s += `\n    ! ${e.file ? e.file + ' block ' + e.block + ': ' : ''}${e.error}`;
  if (r.error) s += `\n    ! ${r.error}`;
  if (r.notes && r.status !== 'OK') s += `\n    notes: ${r.notes.split('\n').slice(0, 3).join(' | ')}`;
  return s;
}

async function claimForTask(cfg, taskFile, root, agentFlag) {
  const { meta } = parseTask(fs.readFileSync(taskFile, 'utf8'));
  const agent = agentFlag || meta.agent || process.env.LC_AGENT || 'main';
  if (!meta.allow.length) return null;
  const opts = coordOpts(cfg), name = path.basename(taskFile).replace(/\.md$/, '');
  let claims;
  try { claims = allowToClaims(meta.allow); } catch (e) { return { status: 'ERROR', error: e.message }; }
  const chk = await coord.updateBoard(root, HOME, opts, b => { const r = coord.checkAndClaimFiles(b, agent, claims, `lc task ${name}`); if (r.ok) coord.ledgerOf(b, agent).run++; return r; });
  if (!chk.ok) return { status: 'CLAIMED', error: 'files claimed by another agent: ' + chk.holders.join('; ') };
  snapshotClaims(root, agent, claims);
  return null;
}
function makeV3Deps(cfg) {
  return {
    claimTask: cfg ? (tf, root, agent) => claimForTask(cfg, tf, root, agent) : undefined,
    load: cfg ? () => coord.loadSummary(HOME, coordOpts(cfg)) : undefined,
    parseTask, paths, save, parseEdits, planEdits, applyBlock, normEol, safeRel, newErrorLines, outputDelta, makeDiff, diffStat, checkCommands,
    doneWhenCommands: lv2.doneWhenCommands, lineDelta: coord.lineDelta,
    loadSkill: () => { try { return fs.readFileSync(path.join(HOME, 'skill', 'local-coder', 'HAIKU-VERIFIER.md'), 'utf8'); } catch { return 'You verify a change in a working copy. End with RESULT: PASS | FIX | ESCALATE and a NOTE.'; } },
    runWriter: (c, tf, root, agent, ropts) => runTask(c, tf, root, agent, ropts),
    loadGroupSkill: () => { try { return fs.readFileSync(path.join(HOME, 'skill', 'local-coder', 'HAIKU-GROUP.md'), 'utf8'); } catch { return ''; } },
  };
}
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

function expandArgs(list, session) {
  const out = [];
  for (let a of list) {
    // T3 (brief 190): a bare wave name (`w1`) that is not a folder here resolves inside the caller's session folder (cwd under .lc/<session>/, --session, LC_SESSION), never to another lead's w1
    if (!fs.existsSync(a) && !/[\/\\*]/.test(a)) {
      const rr = v5.resolveWaveName(a, { cwd: process.cwd(), repo: repoRoot(process.cwd()), session: typeof session === 'string' && session ? session : process.env.LC_SESSION || '' });
      if (rr.error) throw new Error(rr.error);
      a = rr.path;
    }
    if (fs.existsSync(a) && fs.statSync(a).isDirectory()) {
      for (const f of fs.readdirSync(a).sort()) if (/\.md$/i.test(f) && !/^INTENT\.md$/i.test(f) && !/\.(out|v\dnote|note)\.md$/i.test(f)) out.push(path.join(a, f));
    } else if (/\*/.test(a)) {
      const dir = path.dirname(a), re = globToRe(path.basename(a));
      for (const f of fs.readdirSync(dir).sort()) if (re.test(f) && !/^INTENT\.md$/i.test(f) && !/\.(out|v\dnote|note)\.md$/i.test(f)) out.push(path.join(dir, f));
    } else out.push(a);
  }
  return out.map(f => path.resolve(f));
}

// ---------- apply ----------
export function specFailBlock(r, accept) {
  // A task whose SPEC review failed is applied only with a stated reason (gov af7ba applied 11-drag-card with a missing requirement).
  if (r.checks?.spec?.verdict !== 'FAIL' || (typeof accept === 'string' && accept.trim())) return '';
  return `spec review FAIL, refusing: ${(r.checks.spec.findings || [])[0] || ''}`.slice(0, 220) + `
    -> lc reply / lc fix it, apply its autofix task, or pass --accept-spec-fail "<why the finding does not apply>"`;
}

export function checkFailBlock(r, accept) {
  // New sandbox-check failures (not pre-existing) block apply unless a reason is given (fac a3c2e/a5ee applied
  // test:mechanics FAILs as "pre-existing" and caused an economy_balance regression, 2026-11-10).
  if (typeof accept === 'string' && accept.trim()) return '';
  const v = r.verify;
  if (!v || v.error || v.pass) return '';
  const bad = (v.results || []).filter(x => x.exit !== 0 && !x.preexisting).map(x => x.command);
  if (!bad.length) return '';
  return `sandbox check FAIL (${bad.join(', ')}), refusing\n    -> lc reply / fixer task, or, if it fails on the BASE tree too (prove it: run the same command at the base ref), --accept-check-fail "<evidence>"`;
}

// lc settle: apply every task of a wave that passed all gates (checks, reviews, report READY; random spot-checks
// excluded), then print the digest of what is left. Saves the lead one turn per task (2026-11-09 owner request).
async function settleWave(cfg, dir, agentFlag) {
  const out = {};
  digestWave(dir, out);
  if (park.isParked(dir)) {
    // parked wave (D50): nothing is applied until the review at normal usage; claims stay pinned
    return `PARKED ${path.basename(dir)}: ${out.ready.length} ready task(s) NOT applied (parked for review).\n  review: lc digest ${path.basename(dir)}; per task lc show <task> then lc apply <task> (or reject); then lc unpark <wave>`;
  }
  const msgs = {};
  for (const t of out.ready) {
    const tf = t.endsWith('.md') ? t : t + '.md';
    if (!fs.existsSync(paths(tf).result)) continue;
    msgs[path.basename(tf)] = await applyTask(cfg, tf, false, agentFlag);
  }
  return settleSummary(dir, msgs, out);
}

// One block per task (APPLIED / PATCHED / RETRIED / SPLIT / ESCALATED / NOT APPLIED), focused tests, history; then the
// list the lead must handle (loop v2, target < 60 lines per wave).
export function settleSummary(dir, msgs, digestOut) {
  const blocks = [], handle = [];
  const count = {};
  let cost = 0, calls = 0, v3cost = 0, v3calls = 0;
  const readRes = tf => { try { return JSON.parse(fs.readFileSync(paths(tf).result, 'utf8')); } catch { return null; } };
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.result.json')).sort()) {
    const r = readRes(path.join(dir, f.replace('.result.json', '.md')));
    if (!r || r.role === 'reviewer') continue;
    const name = f.replace('.result.json', '');
    for (const t of r.triage || []) { cost += t.cost || 0; calls++; }
    if (r.v3) {
      const msg = msgs[name + '.md'] || '';
      const applied = !!r.applied || /: applied /.test(msg);
      const lbl = r.status === 'OK' ? (applied ? 'PASS' : 'PASS NOT APPLIED') : 'ESCALATE';
      count[lbl] = (count[lbl] || 0) + 1;
      blocks.push(v3Line(name, r, r.status === 'OK' ? applied : undefined));
      if (r.status === 'OK' && !applied) handle.push(`${name}: ${msg.replace(/^[^:]*:\s*/, '').split('\n')[0] || 'not applied'} -> lc apply, or read the diff first`.slice(0, 240));
      if (r.status !== 'OK') handle.push(`${name}: read ${r.v3.noteFile ? path.join(path.relative(process.cwd(), dir), r.v3.noteFile).split(path.sep).join('/') : 'lc digest'}`);
      const hz = r.v3.haiku || {}; v3cost += hz.cost || 0; v3calls += hz.calls || 0;
      continue;
    }
    if (!['coder', 'fixer', 'tester'].includes(r.role)) { blocks.push(`[DONE] ${name}  ${r.role} ${r.status}`); continue; }
    const tf = r.autofix?.task ? path.join(dir, r.autofix.task) : r.task;
    const target = (r.autofix?.task ? readRes(tf) : r) || r;
    const msg = msgs[path.basename(tf)] || '';
    const applied = !!target.applied || /: applied /.test(msg);
    let why = /: applied /.test(msg) ? '' : msg.replace(/^[^:]*:\s*/, '').split('\n')[0];
    if (!why) { const hit = (digestOut?.full || []).find(x => x.startsWith(name + ' ') || x.startsWith(path.basename(tf, '.md') + ' ')); if (hit) why = hit.replace(/^\S+\s*/, '').replace(/^\(|\)$/g, ''); }
    const splits = (r.splitTasks || []).map(st => { const sr = readRes(path.join(dir, st.task)) || {}; return { name: st.name, status: sr.status || st.status, clean: lv2.triageClean(sr), applied: !!sr.applied }; });
    const { label, text } = lv2.taskSummary(name, r, { applied, notApplied: why, target, splits });
    count[label] = (count[label] || 0) + 1;
    blocks.push(text);
    if (label === 'ESCALATED') handle.push(`${name}: READ FULLY (${(r.triage || []).slice(-1)[0]?.reason || 'escalated'})`.slice(0, 220));
    else if (label === 'NOT APPLIED') handle.push(`${name}: ${why || 'see lc digest'}  -> read the diff (lc show), then lc apply / lc reply`.slice(0, 240));
    else if (label === 'SPLIT') for (const sp of splits.filter(x => !x.clean && !x.applied)) handle.push(`${name}/${sp.name}: ${sp.status}, needs the lead`);
  }
  const head = Object.entries(count).map(([k, v]) => `${v} ${k}`).join(', ') || 'no coder tasks';
  return [`SETTLE ${path.basename(dir)}: ${head}`, ...blocks, '',
    handle.length ? 'FOR YOU (everything else needs no action):' : 'FOR YOU: nothing', ...handle.map(h => '  - ' + h),
    calls ? `-- checker triage: ${calls} call(s), ~$${cost.toFixed(3)}` : '',
    v3calls ? `-- checker verifier: ${v3calls} call(s), ~$${v3cost.toFixed(3)}` : ''].filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n');
}

// `lc server hold <word>` (brief 263 #1): a positional word never sets a hold; release/status act as the subcommands.
export function serverHoldWord(args) {
  const w = args[1];
  if (w == null || String(w).startsWith('--')) return { act: 'hold' };
  if (w === 'release' || w === 'status') return { act: w, note: `"lc server hold ${w}" read as "lc server ${w}" (a word after hold never sets a hold)` };
  return { act: 'refuse', msg: `lc server hold: unexpected word "${w}", no hold set. Did you mean: lc server hold --reason "${w}" [--minutes N] (set a hold) | lc server release | lc server status ?` };
}

export async function applyTask(cfg, taskFile, force, agentFlag, acceptSpec, acceptCheck) {
  const p = paths(taskFile);
  if (!fs.existsSync(p.result)) return `${taskFile}: not run yet`;
  const r = JSON.parse(fs.readFileSync(p.result, 'utf8'));
  if (r.role === 'reviewer') return `${path.basename(taskFile)}: reviewer task, nothing to apply`;
  if (!Array.isArray(r.edits)) return `${path.basename(taskFile)}: no edits (${r.role || 'text'} task), skipped`;
  if (r.applied && !force) return `${path.basename(taskFile)}: already applied (use --force)`;
  if (!['OK', 'PARTIAL'].includes(r.status) && !force) return `${path.basename(taskFile)}: status ${r.status}, refusing (use --force to apply the staged files anyway)`;
  if (!force) { const sb = specFailBlock(r, acceptSpec) || checkFailBlock(r, acceptCheck); if (sb) return `${path.basename(taskFile)}: ${sb}`; }
  if (typeof acceptCheck === 'string' && r.verify && !r.verify.pass) r.acceptedCheckFail = acceptCheck;
  if (typeof acceptSpec === 'string' && r.checks?.spec?.verdict === 'FAIL') r.acceptedSpecFail = acceptSpec;
  const agent = agentFlag || r.agent || process.env.LC_AGENT || 'main';
  const opts = coordOpts(cfg);
  const rels = [...new Set((r.files || []).map(f => f.rel))].sort();
  // Never write a file another agent has claimed.
  const chk = await coord.updateBoard(r.root, HOME, opts, b => coord.checkAndClaimFiles(b, agent, applyClaims(rels, r.allow), `apply ${path.basename(taskFile)}`));
  if (!chk.ok) return `${path.basename(taskFile)}: REFUSED, overlaps a file/region claimed by another agent (--force does not bypass claims; wait, or claim a free #region):\n    ! ` + chk.holders.join('\n    ! ');
  coord.snapshot(r.root, agent, rels); // baseline BEFORE the first lc write, for the delegation audit
  let deltas = [];
  // Per-file write locks (sorted, so two applies cannot deadlock); re-plan against the CURRENT files inside the lock.
  const lockOf = rel => path.join(r.root, '.lc', 'locks', sha(rel.toLowerCase()) + '.lock');
  const withLocks = (list, fn) => (list.length ? coord.withLock(lockOf(list[0]), () => withLocks(list.slice(1), fn)) : fn());
  const msg = await withLocks(rels, () => {
    const plan = planEdits(r.root, r.edits, r.allow);
    if (plan.errors.length && !force) return `${path.basename(taskFile)}: CONFLICT, nothing written:\n    ! ` + plan.errors.map(e => `${e.file} block ${e.block}: ${e.error}`).join('\n    ! ');
    for (const f of plan.files) {
      fs.mkdirSync(path.dirname(f.abs), { recursive: true });
      fs.writeFileSync(f.abs, restoreEol(f, f.cur));
    }
    deltas = plan.files.map(f => [f.rel, coord.lineDelta(f.orig, f.cur).total]);
    r.applied = true; r.appliedAt = new Date().toISOString(); r.agent = agent;
    save(p, r);
    return `${path.basename(taskFile)}: applied ${plan.files.map(f => f.rel).join(', ')}`;
  });
  await coord.updateBoard(r.root, HOME, opts, b => {
    b.events.push({ t: new Date().toISOString(), text: `${agent}: ${msg.split('\n')[0]}` });
    if (r.applied && (r.acceptedCheckFail || r.acceptedSpecFail)) {
      const why = x => String(x).split(/\s+/).join(' ').slice(0, 300);
      b.events.push({ t: new Date().toISOString(), text: `${agent}: ACCEPTED FAILING GATE on ${path.basename(taskFile)}${r.acceptedCheckFail ? ` (sandbox: ${why(r.acceptedCheckFail)})` : ''}${r.acceptedSpecFail ? ` (spec: ${why(r.acceptedSpecFail)})` : ''}` });
    }
    if (deltas.length) {
      const led = coord.ledgerOf(b, agent); led.applied++;
      b.applyLog = [...(b.applyLog || []), ...deltas.map(([rel, n]) => ({ t: new Date().toISOString(), agent, rel, n }))].slice(-2000);
      led.claudePatch = led.claudePatch || {};
      // lines a Claude triage patch wrote are their own column: not local, not hand-written
      for (const [rel, n] of deltas) { const cp = Math.min(n, (r.claudePatch || {})[rel] || 0); led.lc[rel] = (led.lc[rel] || 0) + n - cp; if (cp) led.claudePatch[rel] = (led.claudePatch[rel] || 0) + cp; }
    }
  });
  if (deltas.length && agent !== 'sectioner') try { queueSections(cfg, r.root, deltas.map(d => d[0])); } catch {}
  if (deltas.length && cfg.summaries?.enabled) try { for (const d of deltas) sq.enqueue(r.root, d[0], 3, { home: HOME }); } catch {}
  return msg;
}

// ---------- commands ----------
function ensureLcDir(root) {
  const dir = path.join(root, '.lc');
  fs.mkdirSync(dir, { recursive: true });
  const ex = path.join(root, '.git', 'info', 'exclude');
  if (fs.existsSync(path.dirname(ex))) {
    const cur = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
    if (!/^\/?\.lc\/?$/m.test(cur)) fs.appendFileSync(ex, (cur.endsWith('\n') || !cur ? '' : '\n') + '.lc/\n');
    const cur2 = fs.readFileSync(ex, 'utf8');
    if (!/^\/?\.lcmem\/?$/m.test(cur2)) fs.appendFileSync(ex, (cur2.endsWith('\n') ? '' : '\n') + '.lcmem/\n');
  }
}

const serverDownMsg = cfg => `ERROR: local model server is DOWN (${cfg.baseUrl}). Nothing was started or queued. Start it with: lc start  (commands no longer auto-start it unless config autoStart=true)`;
const isUp = cfg => fetch(cfg.baseUrl + '/health', { signal: AbortSignal.timeout(3000) }).then(r => r.status === 200).catch(() => false);
const pidFile = () => path.join(HOME, 'logs', 'server.pid');

// Start llama-server detached (it outlives this process and the calling agent's shell), then wait for /health.
// One start at a time machine-wide: two llama-server processes loading at once crash in CUDA init.
// The gui opens once per server start that a user-facing command (lc start, lc run) caused: gui.autoOpen, --no-gui, LC_NO_GUI; never in CI/tests/VMs.
async function openGuiOnce() {
  try { const g = await import('./guilaunch.mjs'); const r = await g.autoOpenAfterStart(HOME, { serverKey: Date.now(), noGui: process.argv.includes('--no-gui') }); if (r.opened) console.log('lc gui opened: ' + g.guiUrl(r.st)); }
  catch (e) { console.log('lc gui not opened: ' + e.message); }
}
async function startServer(cfg, quiet, admitted = false) {
  const r = await coord.withLock(path.join(HOME, 'state', 'start.lock'), () => startServerInner(cfg, quiet, admitted), { waitMs: 600000, staleMs: 600000 });
  try { await (await import('./monitor.mjs')).markServerRestart(HOME); } catch {} // 306: server-scoped alerts are stale after a start
  return r;
}
async function startServerInner(cfg, quiet, admitted) {
  // fleet-hooks: an orchestrator without its own model (useLocal false) only needs some worker PC up (wakes them)
  if (fleet.enabled(cfg) && fleet.fleetOpts(cfg).useLocal === false) { const ok = await fleet.ensureAvailable(cfg, HOME, { log: quiet ? () => {} : console.log }); if (ok) await ensureWatcher(cfg); return ok; }
  if (calibrationActive(HOME)) { console.log('Local model calibration is running'); return false; }
  const allowed = availability(cfg);
  if (allowed.phase !== 'open' && !admitted && !SLOT_CTX.getStore()?.usageLease) {
    if (fleet.enabled(cfg)) return fleet.ensureAvailable(cfg, HOME, { log: quiet ? () => {} : console.log });
    console.log('LC model start deferred: ' + allowed.reason);
    return false;
  }
  if (fs.existsSync(path.join(HOME, 'state', 'maintenance.json')) && !process.env.LC_MAINT_OK) { console.log('local model under maintenance (state/maintenance.json); not starting'); return false; }
  if (await isUp(cfg)) { if (!quiet) console.log(`already running at ${cfg.baseUrl}`); return true; }
  const s = cfg.server;
  const model = path.resolve(HOME, s.model);
  if (!fs.existsSync(model)) { console.log(`model file missing: ${model}`); return false; }
  const logs = path.join(HOME, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const args = ['-m', model, '--host', s.host, '--port', String(s.port), '-c', String(s.ctx), '-np', String(s.parallel),
    '--threads', String(s.threads), '--api-key-file', path.resolve(HOME, cfg.apiKeyFile), ...s.extraArgs];
  if (s.vision) {
    const mm = visionProjector(cfg);
    if (!mm || !fs.existsSync(mm)) { console.log(`vision is on but no projector file was found (${mm || 'none configured'}); set one: lc config set server.mmproj "<path to mmproj .gguf>" (or lc vision off)`); return false; }
    args.push('--mmproj', mm);
  }
  const out = fs.openSync(path.join(logs, 'server.out.log'), 'w');
  const err = fs.openSync(path.join(logs, 'server.log'), 'w');
  const { spawn } = await import('node:child_process');
  // Hardening: refuse configs that enable llama-server's built-in agent tools (file/shell access) and
  // drop every LLAMA_* / HF_* variable so the environment cannot turn them on or enable downloads.
  if (args.some(a => /^--?(tools|tools-runtime|ui-mcp-proxy|webui-mcp-proxy|slot-save-path|props|hf-|mu$|model-url)/.test(a))) {
    console.log('refusing to start: config enables tools, downloads or other unsafe server features'); return false;
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LLAMA_|HF_|HUGGING)/i.test(k)));
  Object.assign(env, s.env || {}); // e.g. GGML_OP_OFFLOAD_MIN_BATCH (stream RAM-side weights to the GPU at big batches)
  const child = spawn(path.resolve(HOME, s.exe), args, { detached: true, stdio: ['ignore', out, err], windowsHide: true, env });
  let exited = null;
  child.on('exit', c => { exited = c; });
  child.unref();
  fs.writeFileSync(pidFile(), String(child.pid));
  console.log(`starting local model (pid ${child.pid}), loading weights ...`);
  const deadline = Date.now() + s.startTimeoutSec * 1000;
  while (!(await isUp(cfg))) {
    if (exited !== null) { console.log(`llama-server exited with code ${exited}; see ${path.join(logs, 'server.log')}`); return false; }
    if (Date.now() > deadline) { console.log(`not ready after ${s.startTimeoutSec}s; see ${path.join(logs, 'server.log')}`); return false; }
    await new Promise(r => setTimeout(r, 1000));
  }
  console.log(`ready at ${cfg.baseUrl}`);
  // Baseline memory right after loading: the wave-end dump restarts the server once it has grown well past this.
  try { fs.writeFileSync(path.join(HOME, 'state', 'llama-baseline.json'), JSON.stringify({ gb: llamaPrivateGB(), at: new Date().toISOString() })); } catch {}
  await ensureWatcher(cfg);
  return true;
}
// Wave-end dump: waves are mostly unrelated, so whatever the server accumulated (prompt cache, context
// checkpoints, grown buffers) is released by a restart once no task runs anywhere and the server has grown by
// power.recycleGrowthGB over its fresh-start baseline (or above recycleAboveGB). Called at the end of lc run and by
// the idle watcher. Returns true when it recycled.
async function maybeRecycle(cfg, why, log = console.log) {
  const o = pw.powerOpts(cfg);
  if (o.recycleAtWaveEnd === false || availability(cfg).phase !== 'open') return false;
  if (coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries.length) return false; // another wave is running
  if (coord.readDrain(HOME)) return false; // a drain hold owns the server (benchmark / controlled restart)
  if (!(await isUp(cfg))) return false;
  const act = await serverActivity(cfg);
  if (!act || act.busy) return false;
  let base = 0; try { base = JSON.parse(fs.readFileSync(path.join(HOME, 'state', 'llama-baseline.json'), 'utf8')).gb || 0; } catch {}
  // the RAM prompt cache (--cache-ram MiB) is wanted growth, not a leak: allow it on top of both limits
  const cacheGB = Math.max(0, +(cfg.server && cfg.server.cacheRamMB) || 0) / 1024;
  const gb = llamaPrivateGB(), grow = (+cfg.power?.recycleGrowthGB || 6) + cacheGB, abs = Math.max(+cfg.power?.recycleAboveGB || 36, (base || 14) + grow);
  if (!(gb > abs || (base && gb > base + grow))) return false;
  await recycleServer(cfg, log, `${why}: llama-server ${gb.toFixed(1)} GB${base ? ` (fresh start ${base.toFixed(1)} GB)` : ''}`);
  return true;
}

function stopServer(cfg) {
  try { import('./monitor.mjs').then((m) => m.markServerRestart(HOME)).catch(() => {}); } catch {} // 306: stale-alert resolve on stop
  // Kill by pid file AND by image path: a stale pid file must never leave a server running (it would hold VRAM/RAM).
  const exe = path.resolve(HOME, cfg?.server?.exe || 'runtime/llama.cpp/llama-server.exe');
  let n = 0;
  if (fs.existsSync(pidFile())) {
    const pid = +fs.readFileSync(pidFile(), 'utf8');
    try { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' }); else process.kill(pid); } catch {}
    fs.rmSync(pidFile(), { force: true });
  }
  if (process.platform === 'win32') {
    const ps = `Get-Process llama-server -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${exe.replace(/'/g, "''")}' } | ForEach-Object { Stop-Process -Id $_.Id -Force; $_.Id }`;
    n = (spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout || '').split(/\s+/).filter(Boolean).length;
  } else {
    spawnSync('pkill', ['-f', exe]);
  }
  console.log(n ? `stopped llama-server (${n} process${n > 1 ? 'es' : ''})` : 'stopped llama-server');
}

// Everything lc started goes down with the server: running/queued lc task processes, headless test browsers, and
// (unless vms is false) running lc VMs, which are turned off (disk and clean checkpoint kept) and their leases dropped.
// Never touches Claude sessions, the user's terminals or VMs lc did not create.
async function shutdownAll(cfg, { vms = true, log = console.log } = {}) {
  const pids = [...new Set(coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries.map(e => e.pid))].filter(p => p && p !== process.pid);
  for (const p of pids) spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { stdio: 'ignore' });
  if (pids.length) log(`stopped ${pids.length} lc task process(es)`);
  stopServer(cfg);
  if (process.platform === 'win32') {
    const ps = `Get-CimInstance Win32_Process -Filter "CommandLine like '%puppeteer_dev_chrome_profile%'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }`;
    const nb = (spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).stdout || '').split(/\s+/).filter(Boolean).length;
    if (nb) log(`closed ${nb} leftover test browser process(es)`);
  }
  if (vms) await stopLcVms(cfg, log);
}

// Turn off every running lc VM (through the broker) and drop their leases. Silent when the broker is not installed.
async function stopLcVms(cfg, log = console.log) {
  if (!vmb.installed()) return 0;
  const r = await vmb.op({ op: 'stopall' }, 900e3);
  if (!r.ok) { log(`could not stop lc VMs: ${r.err}`); return 0; }
  const names = r.names || [];
  if (r.out) log(r.out);
  const l = vmm.readLeases(HOME);
  for (const n of names) delete l[n];
  if (names.length) vmm.writeLeases(HOME, l);
  return names.length;
}

function llamaProcs(cfg) {
  const exe = path.resolve(HOME, cfg?.server?.exe || 'runtime/llama.cpp/llama-server.exe').replace(/'/g, "''");
  const r = spawnSync('powershell', ['-NoProfile', '-Command', `@(Get-Process llama-server -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${exe}' }).Count`], { encoding: 'utf8', windowsHide: true });
  return +(r.stdout || '0').trim() || 0;
}

// ---------- server health (config drift, GPU underuse); checked by the watcher, shown by lc load ----------
// Live llama-server command line vs the effective config (cfg.server.extraArgs is the derived flag list): model, -c, -np and every flag/value of server.extraArgs.
// -> '' when it matches (or cannot be read), else a short list of differences.
export function serverDrift(cfg, cmdline) {
  const live = ` ${String(cmdline || '').replace(/\s+/g, ' ')} `;
  if (!cmdline) return '';
  const s = cfg.server || {}, want = [['-c', String(s.ctx)], ['-np', String(s.parallel)]];
  const xa = s.extraArgs || [];
  for (let i = 0; i < xa.length; i++) if (/^-/.test(xa[i])) want.push(i + 1 < xa.length && !/^-/.test(xa[i + 1]) ? [xa[i], xa[i + 1]] : [xa[i]]);
  const miss = want.filter(w => !live.includes(` ${w.join(' ')} `)).map(w => w.join(' '));
  if (s.model && !live.toLowerCase().includes(path.basename(s.model).toLowerCase())) miss.unshift('model ' + path.basename(s.model));
  return miss.slice(0, 6).join(', ');
}
function liveServerCmdline() {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', "(Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" | Select-Object -First 1).CommandLine"], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return String(r.stdout || '').trim();
}
// shared (system-RAM) GPU memory of llama-server in GB, or null when unreadable
function llamaSharedGB() {
  const ps = "$p=(Get-Process llama-server -ErrorAction SilentlyContinue | Select-Object -First 1).Id; if($p){ ((Get-Counter '\\GPU Process Memory(*)\\Shared Usage').CounterSamples | Where-Object { $_.InstanceName -match ('pid_' + $p + '_') } | Measure-Object CookedValue -Sum).Sum }";
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const v = parseFloat(String(r.stdout || '').trim());
  return Number.isFinite(v) ? v / 1073741824 : null;
}
const healthFile = () => path.join(HOME, 'state', 'health.json');
function writeHealth(h) { try { fs.writeFileSync(healthFile(), JSON.stringify({ at: new Date().toISOString(), ...h })); } catch {} }
export function healthLine(maxAgeMin = 15) {
  try { const h = JSON.parse(fs.readFileSync(healthFile(), 'utf8')); if (!h.issue || Date.now() - Date.parse(h.at) > maxAgeMin * 60000) return ''; return `HEALTH WARNING (${h.at.slice(11, 16)}Z): ${h.issue}`; } catch { return ''; }
}

// ---------- idle watcher (lc watch); decisions and Windows calls live in power.mjs ----------
const watchFiles = () => ({ pid: path.join(HOME, 'state', 'watch.pid'), status: path.join(HOME, 'state', 'watch.json'), log: path.join(HOME, 'logs', 'watch.log') });
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function watcherPid() { try { const p = +fs.readFileSync(watchFiles().pid, 'utf8'); return p && pidAlive(p) ? p : 0; } catch { return 0; } }

async function ensureWatcher(cfg, extra = []) {
  const o = pw.powerOpts(cfg);
  if (process.platform !== 'win32' || o.enabled === false || watcherPid()) return;
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'watch', 'run', ...extra], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  console.log(`idle watcher started (pid ${child.pid}): stops the model after ${o.serverIdleMin} min unused${o.sleepWhenIdle ? `, sleeps the PC after ${o.sleepIdleMin} min with nothing running` : ''} (lc watch status)`);
}

// headStartMin (test mode): every idle clock starts that many minutes in, so the full sleep path can be exercised
// in a minute instead of 30 (e.g. lc watch start --head-start 29.5 --tick 10).
// Private (committed) memory of llama-server in GB (0 when not running).
function llamaPrivateGB() {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', "(Get-Process llama-server -ErrorAction SilentlyContinue | Measure-Object PrivateMemorySize64 -Sum).Sum"], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return (+String(r.stdout || '').trim() || 0) / 1073741824;
}
// Restart the model server to give back RAM/VRAM, and tidy lc's own scratch state. lc run waits meanwhile.
async function recycleServer(cfg, log = console.log, why = 'manual') {
  const maint = path.join(HOME, 'state', 'maintenance.json');
  fs.writeFileSync(maint, JSON.stringify({ reason: `memory recycle: ${why}`, at: new Date().toISOString() }));
  try {
    log(`recycling the local model: ${why}`);
    stopServer(cfg);
    for (let i = 0; i < 30 && (llamaProcs(cfg) > 0 || await isUp(cfg)); i++) await new Promise(r => setTimeout(r, 1000));
    // scratch: stale sandbox deltas/stages and baselines older than 6 h
    for (const d of fs.readdirSync(path.join(HOME, 'state'))) if (/^(wsdelta|vmsrc)-/.test(d)) fs.rmSync(path.join(HOME, 'state', d), { recursive: true, force: true });
    const cb = path.join(HOME, 'state', 'checkbase');
    if (fs.existsSync(cb)) for (const f of fs.readdirSync(cb)) { const p = path.join(cb, f); if (Date.now() - fs.statSync(p).mtimeMs > 6 * 3600e3) fs.rmSync(p, { force: true }); }
    process.env.LC_MAINT_OK = '1';
    // restart from the CURRENT config (defaults + user.json): a long-lived watcher must not bring back the settings it started with
    let fresh = cfg; try { fresh = loadConfig(); } catch {}
    const ok = await startServer(fresh, true);
    log(ok ? `local model restarted; private memory now ${llamaPrivateGB().toFixed(1)} GB` : 'local model did NOT come back up (lc start shows why)');
    return ok;
  } finally { delete process.env.LC_MAINT_OK; fs.rmSync(maint, { force: true }); }
}
// ---------- graceful restart (lc server drain-restart | hold | release | status) ----------
// A DRAIN HOLD (state/drain.json, expires by itself) stops the queue from granting slots: running tasks finish, new
// and continuing tasks wait queued (no failure; lc wait/settle just keep waiting). Once nothing runs (no slot, server
// not processing) the server is restarted with the requested settings under maintenance.json (lc run and model calls
// wait it out), then the hold is released, or kept (--hold) for an exclusive window such as a benchmark.
export function parseEnvFlags(argv) {
  const env = {};
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--env' && argv[i + 1]) { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(argv[++i]); if (m) env[m[1]] = m[2]; else throw new Error('--env needs KEY=VALUE, got ' + argv[i]); }
  return env;
}
// Settings for the restarted server: the effective config overlaid with env/parallel/ctx replacements (not saved unless asked).
export function serverOverrides(cfg, { env = {}, parallel, ctx } = {}) {
  const c = JSON.parse(JSON.stringify(cfg));
  c.server.env = { ...(c.server.env || {}), ...env };
  if (parallel) c.server.parallel = +parallel;
  if (ctx) c.server.ctx = +ctx;
  return c;
}
async function drainWait(cfg, { maxWaitMin = 90, log = console.log, sleepMs = 5000, quietSec = 10, home = HOME } = {}) {
  const t0 = Date.now(); let quiet = 0, lastMsg = '', lastSay = 0;
  for (;;) {
    const running = coord.activeSlots(home, coordOpts(cfg).maxAgeMs);
    const up = await isUp(cfg);
    const act = up ? await serverActivity(cfg) : { busy: false };
    const idle = !running.length && act !== null && !act.busy;
    quiet = idle ? quiet + sleepMs / 1000 : 0;
    if (quiet >= quietSec) return true;
    if (Date.now() - t0 > maxWaitMin * 60000) return false;
    const msg = running.length ? `draining: ${running.length} task(s) still running (${running.map(e => e.agent + '/' + e.task).slice(0, 6).join(', ')})` : 'draining: waiting for the server to go quiet';
    if (msg !== lastMsg || Date.now() - lastSay > 300000) { log(msg); lastMsg = msg; lastSay = Date.now(); }
    await new Promise(r => setTimeout(r, sleepMs));
  }
}
export async function drainRestart(cfg, o = {}) {
  const log = o.log || console.log, home = o.home || HOME;
  const maint = path.join(home, 'state', 'maintenance.json');
  const reason = o.reason || 'drain-restart';
  const total = (o.maxWaitMin ?? 90) + (o.holdMin ?? 0) + 15;
  coord.setDrain(home, { reason, minutes: total, by: o.by || 'drain-restart' });
  log(`drain hold set (${reason}): new tasks queue, running tasks finish`);
  let ok = false, released = !o.keepHold;
  try {
    if (!(await drainWait(cfg, { maxWaitMin: o.maxWaitMin ?? 90, log, sleepMs: o.sleepMs ?? 5000, quietSec: o.quietSec ?? 10, home }))) { log('drain-restart: tasks did not finish in time; nothing restarted, hold released'); released = true; return false; }
    fs.writeFileSync(maint, JSON.stringify({ reason: 'drain-restart: ' + reason, at: new Date().toISOString() }));
    try {
      log('idle: restarting the local model' + (o.summary ? ' (' + o.summary + ')' : ''));
      (o.stopFn || stopServer)(cfg);
      for (let i = 0; i < 60 && (llamaProcs(cfg) > 0 || await isUp(cfg)); i++) await new Promise(r => setTimeout(r, 1000));
      process.env.LC_MAINT_OK = '1';
      ok = await (o.startFn ? o.startFn(cfg) : startServer(cfg, true));
      log(ok ? 'local model restarted and ready' : 'local model did NOT come back up (lc start shows why)');
    } finally { delete process.env.LC_MAINT_OK; fs.rmSync(maint, { force: true }); }
    if (ok && o.keepHold) { coord.setDrain(home, { reason: o.holdReason || reason + ' (exclusive window)', minutes: o.holdMin || 60, by: o.by || 'drain-restart' }); log(`exclusive window: hold kept for up to ${o.holdMin || 60} min; lc server release ends it`); released = false; }
    return ok;
  } finally { if (released) { coord.clearDrain(home); log('drain hold released: queued tasks start'); } }
}
async function watchLoop(cfg, { once = false, dry = false, headStartMin = 0, tickSec = 0 } = {}) {
  const o = pw.powerOpts(cfg), f = watchFiles();
  if (tickSec) o.tickSec = tickSec;
  let settings = savedSettings(HOME);
  const head = headStartMin * 60000;
  fs.mkdirSync(path.dirname(f.pid), { recursive: true }); fs.mkdirSync(path.dirname(f.log), { recursive: true });
  if (!once) {
    const other = watcherPid();
    if (other && other !== process.pid) { console.log(`watcher already running (pid ${other})`); return 0; }
    fs.writeFileSync(f.pid, String(process.pid));
  }
  const log = m => { try { fs.appendFileSync(f.log, `${new Date().toISOString()} ${m}\n`); } catch {} };
  const h = pw.startHelper(), cpu = pw.cpuSampler();
  let lastTaskAt = Date.now() - head, lastCpuBusyAt = once ? 0 : Date.now() - head, lastGpuBusyAt = once ? 0 : Date.now() - head, held = false, lastBlock = '', lastSig = null, lastRecycleAt = 0, lastVmIdleCheck = 0, lastPoolAt = 0, lastSampleAt = 0, prevSample = null;
  const vmSeenAt = new Map();
  let lastHealthAt = 0, lowGpuTicks = 0, lastBusySig = null, busySince = Date.now(), stallSince = 0;
  const issues = {};
  if (!once) log(`watcher started (pid ${process.pid})${head ? ` TEST MODE: idle clocks start at ${headStartMin} min` : ''} ${JSON.stringify(o)}`);
  try {
    const started = Date.now();
    for (;;) {
      await new Promise(r => setTimeout(r, once ? 2000 : o.tickSec * 1000)); // once: a short CPU sample
      if (head && Date.now() - started > 10 * 60000) { log('test mode ended after 10 min without sleeping; watcher exits (lc watch start for the normal one)'); return 0; }
      const now = Date.now();
      const latest = savedSettings(HOME);
      if (latest !== settings) {
        settings = latest;
        Object.assign(o, pw.powerOpts(loadConfig()));
        if (tickSec) o.tickSec = tickSec;
        if (o.enabled === false) { log('watcher disabled in settings'); return 0; }
      }
      const service = availability(cfg);
      const tasks = coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries.filter(e => e.prio !== 'fill').length + fleet.workerBusy(HOME) + (service.active ?? 1); // fleet-hooks: remote requests/jobs on this worker PC count as work
      if (tasks) lastTaskAt = now;
      try { sq.watchTick(cfg, HOME, { serverUp: await isUp(cfg) }); } catch {} // summaries: repo poll every 5 min + fill runner kick (no-op unless summaries.enabled)
      const cpuPct = cpu();
      if (cpuPct >= o.cpuBusyPct) lastCpuBusyAt = now;
      const gpuPct = await pw.gpuPercent();
      if (gpuPct != null && gpuPct >= o.gpuBusyPct) lastGpuBusyAt = now;
      const serverUp = await isUp(cfg);
      let act = null;
      if (serverUp) {
        act = await serverActivity(cfg);
        // Unknown counts as busy; a running request or any new request since the last check is model use.
        if (!act || ((act.busy || (lastSig !== null && act.sig !== lastSig)) && !sq.fillActive(HOME, o.tickSec * 2000 + 30000))) lastTaskAt = now; // summaries fill is not activity
        lastSig = act ? act.sig : null;
      }
      // health: config drift (every 5 min; restart from the config when idle) and GPU underuse while tasks run
      if (!once) {
        const before = JSON.stringify(issues);
        const set = (k, msg) => { if (msg) { if (issues[k] !== msg) log(`HEALTH ${k}: ${msg}`); issues[k] = msg; } else delete issues[k]; };
        if (serverUp && now - lastHealthAt > 5 * 60000) {
          lastHealthAt = now;
          let fresh = cfg; try { fresh = loadConfig(); } catch {}
          const drift = serverDrift(fresh, liveServerCmdline());
          set('drift', drift ? `server not running the configured settings (${drift}); restarts when idle` : '');
          if (drift && service.phase === 'open' && !tasks && !(act && act.busy) && !coord.readDrain(HOME) && !dry) { await recycleServer(fresh, log, `config drift: ${drift}`); set('drift', ''); }
          // VRAM spill: the server's shared (system) GPU memory beyond the pinned host buffers (~1-1.5 GB measured)
          const sh = llamaSharedGB();
          set('spill', sh != null && sh > 2.5 ? `llama-server uses ${sh.toFixed(1)} GB shared GPU memory (VRAM spill: lower ctx/slots or close GPU apps)` : '');
        }
        // VM pool: close idle pool VMs even when no task is polling (cheap: state file; a tick only when pool VMs exist)
        if (!dry && now - lastPoolAt > 60000) { lastPoolAt = now; if (Object.keys(vmpool.readState(HOME).vms).length) poolKick(cfg); }
        // 30 s server sample for lc stats (state/server-log.jsonl): queue + KV + generation rate, no new daemon
        if (!dry && serverUp && now - lastSampleAt >= lcstats.SAMPLE_SEC * 1000 - 2000) {
          lastSampleAt = now;
          try { const co = coordOpts(cfg), qs = coord.queueState(HOME, co.maxAgeMs); prevSample = lcstats.makeSample({ entries: qs.entries, cap: co.cap, admit: co.admit, drain: coord.readDrain(HOME), pst: vmpool.readState(HOME), metrics: await lcstats.fetchMetrics(cfg), busy: act ? act.busyCount : undefined, prev: prevSample, now }); lcstats.appendJsonl(lcstats.logFiles(HOME).server, prevSample); } catch {}
        }
        // GPU underuse while tasks run (model on the CPU, misconfigured server)
        if (serverUp && tasks >= 2 && gpuPct != null && gpuPct < 30) lowGpuTicks++; else if (gpuPct != null && gpuPct >= 50) lowGpuTicks = 0;
        set('gpu', lowGpuTicks >= 3 ? `GPU ${gpuPct}% while ${tasks} tasks run (${lowGpuTicks} checks): model may be on the CPU or the server misconfigured` : '');
        // stuck server: busy but no new request/progress signature for 10 min
        if (serverUp && act && act.busy) { if (act.sig !== lastBusySig) { lastBusySig = act.sig; busySince = now; } } else { lastBusySig = null; busySince = now; }
        set('stuck', serverUp && act && act.busy && now - busySince > 10 * 60000 ? `server busy with no progress for ${Math.round((now - busySince) / 60000)} min (stuck request?)` : '');
        // queue stall: tasks waiting but nothing running for 10 min
        const q = coord.queueState(HOME, coordOpts(cfg).maxAgeMs), running = q.entries.filter(e => e.state === 'running').length, waiting = q.entries.length - running;
        if (waiting > 0 && running === 0) { if (!stallSince) stallSince = now; } else stallSince = 0;
        set('stall', stallSince && now - stallSince > 10 * 60000 ? `${waiting} tasks queued, none running for ${Math.round((now - stallSince) / 60000)} min (drain hold? server down?)` : '');
        // low system RAM (the prompt cache and VMs share it)
        const freeGB = os.freemem() / 1073741824;
        set('ram', freeGB < 3 ? `only ${freeGB.toFixed(1)} GB system RAM free` : '');
        if (JSON.stringify(issues) !== before) writeHealth({ issue: Object.values(issues).join(' | '), issues });
      }
      const shells = pw.workingShells(await h.ask('shells'), o.ignoreShellPattern);
      const idleMs = Number(await h.ask('idle'));
      const chatAt = pw.lastChatActivity(o.activityDirs);
      const s = { now, serverUp, tasks: tasks + (act && act.busy ? 1 : 0), lastTaskAt, lastChatAt: chatAt ? chatAt - head : null, claudeShells: shells ? shells.length : 1,
        lastCpuBusyAt, lastGpuBusyAt: gpuPct == null && !lastGpuBusyAt ? null : lastGpuBusyAt,
        usageHold: usg.activeHold(HOME, usg.usageOpts(cfg)),
        userIdleMin: Number.isFinite(idleMs) ? (idleMs + head) / 60000 : 0, vmsRunning: null, lcVmsRunning: 0,
        leasedVms: Object.values(vmm.readLeases(HOME)).filter(l => l && Date.now() - Date.parse(l.since) < (cfg.vm?.leaseTtlMin ?? vmm.VM_DEFAULTS.leaseTtlMin) * 60000).length };
      let d = pw.decide(s, o), vms = [];
      if (d.wantVmInfo || once) {
        try {
          vms = [].concat(JSON.parse(await h.ask('vms')).vms || []).filter(Boolean);
          // Which running VMs are lc's: only the broker can tell (this user cannot query Hyper-V).
          const lcRun = vms.length && vmb.installed() ? ((await vmb.status()).vms || []).filter(v => v.state === 'Running') : [];
          s.vmsRunning = Math.max(vms.length, lcRun.length); s.lcVmsRunning = lcRun.length;
          vms = [...lcRun.map(v => ({ name: v.name, state: v.state, lc: true })), ...vms.slice(lcRun.length)];
        } catch {}
        d = pw.decide(s, o);
      }
      // Living library: idle (no tasks, no chat for 5 min) and enough new finished chats -> one unattended cloud review.
      if (!dry && !once && !s.tasks && (!s.lastChatAt || now - s.lastChatAt > 300000) && now - (globalThis.__lcImproveAt || 0) > 600000) {
        globalThis.__lcImproveAt = now;
        try { const im = await import('./improve.mjs'), sr = im.shouldReview(HOME, loadConfig()); if (sr.go) im.reviewRun(HOME, loadConfig(), { chats: sr.chats }).catch(() => {}); } catch {}
      }
      // Monitor: read-only health checks (cheap probes each tick, model pass gated by monitor.modelMaxPerDay).
      if (!dry && !once) {
        try {
          const mr = await import('./monitor-run.mjs'), mon = await import('./monitor.mjs'), mcfg = loadConfig();
          await mr.tick({ home: HOME, cfg: mcfg, now: Date.now, busy: !!s.tasks, dtMs: o.tickSec * 1000, repos: mon.readRepos(HOME),
            setHold: (reason) => coord.setDrain(HOME, { reason, by: 'monitor' }), readHold: () => coord.readDrain(HOME), clearHold: () => coord.clearDrain(HOME),
            improveAdd: async (e) => (await import('./improve.mjs')).addSuggestion(HOME, { from: 'checker', agent: 'monitor', target: 'lesson', kind: 'friction', text: e.text, evidence: '' }) });
        } catch (e) { log(`monitor tick failed: ${e.message}`); }
      }
      // Memory recycle: llama-server keeps the RAM it grew into (prompt cache, long contexts). After a wave, when no
      // lc task has run for recycleIdleMin and its private memory is above recycleAboveGB, restart it (frees RAM and
      // VRAM; lc run waits during the maintenance window instead of failing). At most once per 30 min.
      // Idle check/live VMs: stopped after check.idleStopMin without use (no checks, commands or browser calls, no
      // slot in use); the next check or live browser task starts them again (ensureVmRunning).
      if (!dry && now - lastVmIdleCheck > 60000) {
        lastVmIdleCheck = now;
        try {
          const idleMin = cfg.check?.idleStopMin ?? 5;
          const pool = new Set([...(readCheckPool().vms || []).map(v => v.name), ...fs.readdirSync(path.join(HOME, 'state')).filter(f => /^live-.+\.json$/.test(f)).map(f => f.slice(5, -5))]);
          if (pool.size && idleMin > 0 && vmb.installed()) {
            const running = ((await vmb.status()).vms || []).filter(v => v.state === 'Running' && pool.has(v.name)).map(v => v.name);
            for (const vm of running) {
              if (!vmSeenAt.has(vm)) vmSeenAt.set(vm, now);
              const busy = ['checkslots', 'checkruns'].some(d => { try { return fs.readdirSync(path.join(HOME, 'state', d)).some(f => f.startsWith(vm + '-') && f.endsWith('.lock')); } catch { return false; } });
              const last = Math.max(vmLastUse(vm), vmSeenAt.get(vm));
              if (!busy && now - last > idleMin * 60000) { log(`stopping idle VM ${vm} (${Math.round((now - last) / 60000)} min unused; the next check or live browser task starts it again)`); await vmb.op({ op: 'stop', name: vm }, 300e3); vmSeenAt.delete(vm); }
            }
            for (const vm of [...vmSeenAt.keys()]) if (!running.includes(vm)) vmSeenAt.delete(vm);
          }
        } catch {}
      }
      if (!dry && service.phase === 'open' && serverUp && !tasks && act && !act.busy && now - lastTaskAt >= (o.recycleIdleMin ?? 3) * 60000 && now - lastRecycleAt > 15 * 60000) {
        lastRecycleAt = now;
        if (await maybeRecycle(cfg, `${Math.round((now - lastTaskAt) / 60000)} min without tasks`, log)) lastSig = null;
      }
      // Use the model-only stop path. shutdownAll also kills *queued* LC processes.
      // The ten-minute drain can clear early; unload at cutoff or exhausted budget.
      if (service.phase === 'closed' || service.phase === 'budget') {
        d.stopServer = false;
        if (!dry && serverUp && act && !act.busy && service.active === 0 && !fleet.workerBusy(HOME) &&
            !coord.activeSlots(HOME, 12 * 3600 * 1000).length && !coord.readDrain(HOME)) {
          const last = await serverActivity(cfg);
          const current = availability(cfg);
          if (last && !last.busy && last.sig === act.sig && current.phase === service.phase && current.active === 0 &&
              !fleet.workerBusy(HOME) && !coord.activeSlots(HOME, 12 * 3600 * 1000).length) {
            log('unloading idle LC model: ' + current.reason);
            stopServer(cfg);
          }
        }
      }
      if (coord.readDrain(HOME)) { d.stopServer = false; d.sleep = false; d.blockers = [...(d.blockers || []), 'drain hold active']; d.holdAwake = true; }
      if (!dry && d.holdAwake !== held) { await h.ask(d.holdAwake ? 'hold' : 'release'); held = d.holdAwake; log(held ? 'holding Windows awake (work in progress)' : 'released the keep-awake request'); }
      if (!dry && d.stopServer) { log(`stopping the local model: ${d.why.join('; ')}`); await shutdownAll(cfg, { vms: false, log }); }
      if (!dry && d.stopLcVms) await stopLcVms(cfg, log);
      const status = { at: new Date(now).toISOString(), pid: process.pid, serverUp, serverBusy: act ? act.busy : null, lcTasks: tasks, modelIdleMin: Math.round((now - lastTaskAt) / 60000), cpuPct: Math.round(cpuPct), gpuPct: gpuPct == null ? null : Math.round(gpuPct), userIdleMin: Math.round(s.userIdleMin),
        chatIdleMin: s.lastChatAt ? Math.round((now - s.lastChatAt) / 60000) : null, claudeShells: (shells || []).map(k => `${k.pid} ${k.name}`),
        vms: vms.map(v => `${v.name}${v.lc ? ' (lc)' : ''} ${v.state}`), usageHold: s.usageHold ? `${s.usageHold.source} until ${new Date(s.usageHold.until).toISOString()}${s.usageHold.note ? ' (' + s.usageHold.note + ')' : ''}` : null, holdingAwake: held, sleepBlockers: d.sleep ? [] : d.blockers };
      if (once) { console.log(JSON.stringify(status, null, 2)); console.log(d.sleep ? 'would sleep now (dry run: nothing done)' : `would not sleep: ${d.blockers.join('; ')}`); return 0; }
      try { fs.writeFileSync(f.status, JSON.stringify(status, null, 2)); } catch {}
      const block = d.sleep ? 'all idle' : `not sleeping: ${d.blockers.join('; ')}`;
      if (block !== lastBlock) { log(block); lastBlock = block; }
      if (d.sleep) {
        // Close everything first: lc task processes, the model (killing llama-server frees its VRAM and RAM), test
        // browsers, lc VMs; then confirm the model is really gone, release the keep-awake request, stop the helper,
        // hand the sleep call to a detached one-shot and exit. Nothing of lc is left running across the sleep.
        // Last look right before closing anything: the server must have nothing running and nothing new.
        const last = (await isUp(cfg)) ? await serverActivity(cfg) : { busy: false, sig: lastSig };
        if (!last || last.busy || (lastSig !== null && last.sig !== lastSig) || availability(cfg).active !== 0 || fleet.workerBusy(HOME) || coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries.length) {
          log('the model got a request just before sleep; not sleeping'); lastTaskAt = Date.now(); lastBlock = ''; continue;
        }
        log('everything idle (server idle, no tasks, chats, shells, VMs, input, CPU): closing everything lc started before sleep');
        await shutdownAll(cfg, { vms: true, log });
        if (await isUp(cfg) || llamaProcs(cfg) > 0) { stopServer(cfg); }
        if (await isUp(cfg) || llamaProcs(cfg) > 0) { log('the model is still running after stop; not sleeping this time'); lastBlock = ''; continue; }
        if (held) { await h.ask('release'); held = false; }
        h.close();
        const { spawn } = await import('node:child_process');
        spawn(process.execPath, ['-e', pw.sleepRelayJs(f.log)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        log('model stopped and unloaded, lc VMs off, watcher exiting; PC sleeps in ~30 s unless there is input (the next lc start launches the watcher again)');
        return 0;
      }
      if (!serverUp && !tasks && !o.sleepWhenIdle) { log('server down and sleepWhenIdle off: watcher exits'); return 0; }
    }
  } finally {
    h.close();
    if (!once) { try { if (+fs.readFileSync(f.pid, 'utf8') === process.pid) fs.rmSync(f.pid, { force: true }); } catch {} }
  }
}

async function health(cfg, gen) {
  const h = await fetch(cfg.baseUrl + '/health', { signal: AbortSignal.timeout(3000) }).then(r => r.status).catch(() => 0);
  if (h !== 200) { console.log(`DOWN: no server at ${cfg.baseUrl} (start it with: lc start)`); return false; }
  const m = await fetch(cfg.baseUrl + '/v1/models', { headers: { authorization: 'Bearer ' + cfg.apiKey } }).then(r => r.json()).catch(() => null);
  console.log(`UP: ${cfg.baseUrl}  model ${m?.data?.[0]?.id ?? '?'}  slots ${cfg.server.parallel}  ${cfg.server.extraArgs.includes('--kv-unified') ? `shared context pool ${cfg.server.ctx} (one task may use most of it)` : `ctx/slot ~${Math.floor(cfg.server.ctx / cfg.server.parallel)}`}`);
  if (gen) {
    const r = await chat(cfg, [{ role: 'user', content: 'Write a JavaScript function isPrime(n). Code only.' }], cfg.roles.coder, {});
    console.log(`gen test: ${r.tokens} tokens at ${r.tps.toFixed(1)} tok/s (prompt ${r.promptTokens})`);
  }
  return true;
}

const USAGE = `lc: local coding worker
  lc health [--gen]                 server status (--gen: quick speed test)
  lc start | lc stop [--keep-vms]  start the local model server in the background (waits until ready) / stop it and
                                    everything lc started (task processes, test browsers; running lc VMs are turned off)
  lc watch [status|start|stop|once] idle watcher (lc start launches it): keeps Windows awake while work runs, stops
                                    the model after power.serverIdleMin unused, sleeps the PC when nothing is running
                                    (once = one dry-run check that prints why it would or would not sleep)
  lc usage [--json]                 Claude 5h/7d usage gauge (from the status line; says unknown/stale, never guesses)
  lc usage hold --until <time> [--note T] | release   keep the PC awake while a Claude session waits for the usage reset
                                    (--until: ISO time, HH:MM today/tomorrow, or "resets" = the gauge's 5h reset)
  lc run <task.md|dir|glob>... [--jobs N] [--root DIR]
                                    send tasks to the local model in parallel (starts the server if needed);
                                    stages diffs, never writes code
  lc show <task.md> [--out]         print the staged diff (--out: raw model output)
  lc where <regex> [path...]        instant locate: path:line + matching line (max 25); use instead of reading source
  lc sum <path> | --map <dir> | --pack <brief.md>   orientation: one-liner + section index (deterministic unless summaries.enabled); sum status|fill|poll
  lc brief "<need>" [--edit p,..]   context broker prototype (OFF unless broker.enabled): verbatim excerpts + pointers under a token budget
  lc settle <wave> [--agent A]   apply every task that passed all gates (not spot-checks), then print the digest of the rest; or add --settle to lc run --review
  lc apply <task.md|dir>... [--force] [--accept-spec-fail "<reason>"] [--accept-check-fail "<evidence>"]  (refuses spec-review FAIL / new sandbox-check FAIL without a reason)
                                    write verified changes into the project (re-checks every block)
  lc status <dir>                   one line per task in a wave
  lc run <wave>... [--detach|--chain] [--fill]  --fill (or task front matter "priority: fill"): low-priority class, granted a slot only while no normal task waits machine-wide; --detach: submit in the background and return at once; --chain: several independent waves back to back in one process
  lc wait <wave...> [--settle] [--idle [--agent A]] [--steering [file]] [--any]
                                    ONE blocking command, works for ANY wave however it was started (foreground, plain background, --detach, another agent):
                                    done = every task has a result, nothing of the wave queued/running, review/triage/report steps finished.
                                    --settle: then apply ready tasks, one line "WAIT DONE: w: 3 OK | SETTLE ... | FOR YOU: ..."; --any: first wave; --idle: queue idle 30 s
                                    (with --agent A only A's tasks, else the whole machine; other agents' tasks never hold up a wave); --steering: STEERING.md changed;
                                    waits at most 1800 s (30 min) then "WAIT TIMEOUT after Ns ..." exit 4: just run the same wait again; "RUNNER DIED" if the runner vanished
  lc server drain-restart [--env K=V ...] [--parallel N] [--ctx N] [--save] [--hold [min]] [--reason t] [--max-wait min]
                                    graceful model restart: new tasks QUEUE (drain hold), running tasks finish, server restarts with the settings
                                    (temporary unless --save), hold released (or kept --hold for an exclusive window); lc wait/settle just keep waiting
  lc server hold|release|status     manual drain hold (queue grants nothing; expires by itself) / end it / show it; set one with hold --reason "<why>" (a bare word after hold is refused)
  lc run <wave> --park [--detach]   park mode (low usage): no apply at settle, no checker pass, claims pinned; review later
  lc park [list] | lc unpark <wave> list the parked review backlog / end a park after reviewing (lc show + lc apply per task)
  lc config [get|set|unset|lock|unlock|profile|path|validate|import]   view/edit settings (user.json); plain = summary with sources
  lc capacity                            how many leads / parallel waves / tasks per wave this machine supports, with sources
  lc calibrate [--quick] [--minutes N] [--measure]   tune server settings (parallel, ctx, batch, KV cache, threads) for this GPU/RAM; or use lc gui
  lc gui | lc ui [--no-open] [--detach] [--shortcut]   persistent live activity, availability, settings and calibration in the browser (local only)
  lc setup skills                   render the harness skill files (setup.ps1 does the rest of the setup)
  lc stats --draft [--since 7d] [--by type|role] [--backfill] [--json]  draft ledger (state/draft-ledger.jsonl): per task type acceptance, kept ratio, Claude tokens and local seconds per kept line; written at lc release --all
  lc stats [--since 2h] [--by agent|role|kind] [--json]  utilisation (busy-slot share, tok/s), idle gaps by cause (no tickets / VM wait / KV / writer cap), pass/fail rates per task kind, Claude $ per landed local line (from state/task-log.jsonl + state/server-log.jsonl)
  lc load [--json]                    machine-wide queue: running / queued / wait; per agent in flight + "LOW" flag for <2 in flight + idle slots (manager view; leads never check load)
  lc run ... --review               after the wave, two local reviewers (spec + bugs lenses) check every staged diff
  lc digest <wave>                  one screen: status, review verdicts, high/medium findings, which diffs to READ FULLY
  lc fix <task.md> [--note "..."] [--run] [--review]
                                    new attempt with the reviewers' findings attached (staged in <wave>/retry/); --attempts N raises the task's attempt budget (also on lc reply)
  lc reply <task.md> "<feedback>" [--run] [--review]
                                    continue that worker's own conversation with your feedback (it keeps what it read)
  lc ask "<question>"               the local model reads the repo and answers briefly with path:line references
  lc plan "<goal>" --wave <dir>     the local model drafts the task files for a goal (you review/edit, then run)
  lc sh [--explain] -- "<command>"  run a test/build: exit code, key error lines, short tail; full log on disk;
                                    --explain: on failure the local model finds the cause in the code
  lc vm status                      host CPU/RAM, Hyper-V readiness, lc VMs, whether a new VM may start now
                                    (every VM command goes through the VM broker; this user has no Hyper-V rights)
  lc vm create|start|stop|reset|destroy <name>   (Claude only) isolated test VMs: no network, no GPU, no devices,
                                    CPU/RAM capped by the broker's protected config, differencing disk, clean checkpoint
  lc vm snapshot <name>             (Claude only) make the VM's current state its new reset point (prepared target)
  lc vm pool [status|tick]            the adaptive browser VM pool (browser cards use "vm: pool")
  lc vm open|close|release <name> --agent N lease a VM to an agent: its tasks with "vm: <name>" (role vmtest) get in-VM tools
  lc vm base --iso <vmRoot>\\iso\\x.iso | --log | --delete   (once) the broker builds the read-only base image
  lc vm copy-in <name> <hostPath> [guestPath] | copy-out <name> <guestPath> <hostPath>   move files (no network)
  lc vm log [name] [--tail N]       audit trail: every command the local model ran inside VMs
  lc vm broker-log [--tail N]       the broker's own audit log (every VM operation any client asked for)
  lc vm exec <name> -- "<cmd>"      run a command inside the VM yourself
  lc vm browser-prep <name> [--repo <project>]   (Claude only) browser kit + npm (+ the project's node_modules)
                                    into a VM, self-test; then tasks with "role: browsertest", "vm: <name>",
                                    "serve: dist" [+ "build: build" to build the working tree in the VM, + "with:
                                    <task.md>" to include staged edits]: the local model drives headless Edge INSIDE
                                    the VM (never on the host); the VM is reset after each task
  lc ui-audit <url> [--viewport 390x844] [--mobile] [--root sel] [--axe] [--wait <text|ms>] [--steps check.json] [--json]
                                    UI measurements (overlap, covered, overflow, clipped/small text, small targets,
                                    contrast, unnamed controls, a11y text tree) as compact text; no model needed
  lc vdiff <a.png> <b.png> [--out diff.png] [--threshold 0.1] | --baseline <name> <png> | --accept <name> <png>
                                    pixel diff: % changed, up to 8 changed regions + before|after crops
  lc crop <img> <x,y,w,h> [--scale 2] [--out f.png] [--marks <audit.json>]   zoomed crop, audit boxes numbered
  lc browse <check.json|dir> [--url http://localhost:5173]
                                    declarative browser checks in headless Edge/Chrome (localhost-only network):
                                    steps, console/page errors, failed requests, screenshots, optional vision 'look'
  lc vision on|off                  load/unload the vision projector (~0.9 GB VRAM); restarts only when idle
  lc look <image> "<question>"      ask the local model a YES/NO question about a screenshot/photo
  lc junit <file.xml|dir>           compact summary of JUnit XML (GoogleTest, ctest, pytest, jest, dotnet, ...)
  lc sarif <file.sarif>...          compact summary of SARIF (CodeQL, MSVC /analyze, Static Driver Verifier, linters)
  lc sh ... --junit <xml> | --sarif <file>   add that summary to a test/analysis run
  lc mock <spec.json> [--port N]    local mock of a remote API (routes, status sequences, delays); logs requests
  lc changes [--since <ref>] [paths...] [--analyze] [--max-lines N]
                                    everything changed since a git ref, split into groups; --analyze: local analysts
                                    report per group (summary, bugs, perf hotspots, readability, test gaps) -> REPORT.md
  lc learn <wave> [--force]         distil lessons from a finished wave into .lcmem/ (automatic after lc run;
                                    skipped when the wave went cleanly)
  lc library [status|search|show|review|import-episodes|migrate|measure|recall|audit-builder]
                                    rule library v2 (memory.version 2): shelves, librarian, importer, offline measurements
  lc mem [stats|show <f>|search ..] the repo memory (.lcmem/), injected into worker prompts (~1k tokens, relevant only)
  lc outline <file>                 functions/classes/types/sections with line numbers (cheap map of a big file)
  lc know [add "<fact>" --agent N]  per-repo shared notes (.lc/KNOWLEDGE.md), prepended to every worker prompt
  lc chats [repo[/agent[/session/wave]]]   central archive of local task chats (<local-coder>/chats, 50 GB cap, oldest repo deleted first)
  lc chats show <file> [--full] | lc chats import (backfill this repo's .lc) | lc chats prune
  lc improve add|list|show|status|proposals|review|apply|revert   skill/lc suggestion ledger + periodic cloud review
  lc lessons [--role lead|architect|checker] [--topic "<brief title>"]   top relevant lessons for cloud agents (<=1.5 KB)
  lc chatlog <agent-id|file.jsonl> [--out F]  compact digest of an agent transcript (stats + timeline) for chat review
  lc audit [--agent NAME] [--json]  delegation audit: lines written via the local model vs by hand since each claim
                                    (exit 5 = an agent ran no local tasks for a while, or hand-wrote too much)
  lc board                          show this repo's living WORKBOARD (.lc/WORKBOARD.md): claims, running and queued tasks
  lc claim <file|folder/|file#region>... --agent NAME [--note "..."] [--quiet]
                                    reserve files/regions for an agent; refused if another agent holds an overlap
  lc release [paths...|--all] --agent NAME [--quiet]
  --agent NAME on run/apply: tasks may only edit files that no OTHER agent holds (free ones are auto-claimed).
  At most coordination.maxActiveTasks local tasks run at once machine-wide. Extra tasks queue first-come first-served;
  while other agents wait, one agent gets at most coordination.maxPerAgentWhenBusy running slots.
  lc rt init | scope                red-team scope file (.lc/redteam/SCOPE.md, written by the owner); hunter/attacker
                                    tasks are refused without a valid, unexpired scope; attackers need "vm: <name>"
  lc rt add <job> "<idea>"...       hypothesis ledger: add ideas (H1, H2, ...); attacker tasks with "job:" + "hyp:"
  lc rt ledger <job> [status]       record their verdict automatically;  lc rt set <job> <H#> <status> [note]
  lc show <task> --out [--raw]      red-team reports are shown without code blocks unless --raw
  lc lockdown [--check]             print the elevated PowerShell that blocks outbound network for the model runtime
                                    (+ lockdown.extraPrograms) and its crash-dump uploads; --check verifies
  lc new <dir> <name> [role]        create a task file skeleton
Tasks live under <project>/.lc/ (auto-excluded from git).`;

async function main(argv) {
  // Flags that take a value consume the next argument; everything else that is not --x is positional.
  const VALUE_FLAGS = new Set(['detail', 'session', 'out', 'jobs', 'root', 'agent', 'note', 'marker', 'timeout', 'max', 'steering', 'since', 'max-lines', 'wave', 'url', 'junit', 'sarif', 'port', 'tag', 'iso', 'tail', 'head-start', 'tick', 'repo', 'script', 'with', 'accept-spec-fail', 'accept-check-fail', 'parallel', 'ctx', 'reason', 'minutes', 'max-wait', 'hold', 'cut', 'n', 'synthetic', 'loop', 'viewport', 'wait', 'steps', 'scale', 'marks', 'crop', 'threshold', 'baseline', 'accept', 'until', 'by', 'edit', 'budget', 'more', 'model', 'base-url', 'claude-ref']);
  for (const f of ['on', 'pull']) VALUE_FLAGS.add(f); // fleet-hooks
  const dd = argv.indexOf('--');
  const tail = dd >= 0 ? argv.slice(dd + 1) : [];
  if (dd >= 0) argv = argv.slice(0, dd);
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args.push(a); continue; }
    const n = a.slice(2);
    if (VALUE_FLAGS.has(n) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[n] = argv[++i];
    else flags[n] = true;
  }
  const flag = (n, d) => (n in flags ? flags[n] : d);
  const cmd = args.shift();
  if (cmd === 'config') return (await import('./configcmd.mjs')).main(argv.slice(argv.indexOf('config') + 1)); // before loadConfig: must work to repair a broken user.json
  if (cmd === 'capacity') return (await import('./configcmd.mjs')).capacityMain(argv.slice(argv.indexOf('capacity') + 1));

  // Load config early so it's available for commands that need it (like monitor)
  const cfg = loadConfig();
  ARCH_CFG = cfg;

  // Wire monitor command
  if (cmd === 'monitor') {
    const mon = await import('./monitor.mjs');
    const im = await import('./improve.mjs');
    return (await import('./monitor-cli.mjs')).main(argv.slice(argv.indexOf('monitor') + 1), { home: HOME, cfg, now: Date.now, repos: mon.readRepos(HOME), setHold: (reason) => coord.setDrain(HOME, { reason, by: 'monitor' }), readHold: () => coord.readDrain(HOME), clearHold: () => coord.clearDrain(HOME), improveAdd: (e) => im.addSuggestion(HOME, { from: 'checker', agent: 'monitor', target: 'lesson', kind: 'friction', text: e.text, evidence: '', repo: process.cwd() }), drift: serverDrift });
  }
  // Monitor banner: one line on stderr when open alerts exist (cheap: one small file read).
  if (cmd === 'run') { try { (await import('./monitor.mjs')).registerRepo(HOME, repoRoot(process.cwd())); } catch {} }
  if (cmd) { try { const line = (await import('./monitor.mjs')).bannerLine(HOME); if (line) console.error(line); } catch {} }
  if (!cmd || cmd === 'help') { console.log(USAGE); return 0; }
  // --help / -h on ANY command only prints help (2026-11-09: `lc stop --help` stopped the server for everyone).
  if (flag('help') || args.includes('-h') || args.includes('/?')) {
    const lines = USAGE.split('\n').filter(l => new RegExp(`^\\s*lc ${cmd}\\b`).test(l));
    console.log(lines.length ? lines.join('\n') : USAGE);
    return 0;
  }
  if (cmd === 'server') {
    let sub = args[0];
    if (sub === 'hold') { const hw = serverHoldWord(args); if (hw.act === 'refuse') { console.log(hw.msg); return 1; } if (hw.act !== 'hold') { console.log(hw.note); sub = hw.act; } }
    if (sub === 'release') { const had = coord.readDrain(HOME); coord.clearDrain(HOME); console.log(had ? 'drain hold released: queued tasks start' : 'no drain hold was set'); return 0; }
    if (sub === 'hold') { const d = coord.setDrain(HOME, { reason: String(flag('reason', 'manual hold')), minutes: +flag('minutes', 60), by: String(flag('agent', 'manual')) }); console.log(`drain hold set until ${d.until}: new tasks queue; lc server release ends it`); return 0; }
    if (sub === 'status') { const l = coord.loadSummary(HOME, coordOpts(cfg)); console.log(l.text); console.log(`server: ${(await isUp(cfg)) ? 'up' : 'down'}; maintenance: ${fs.existsSync(path.join(HOME, 'state', 'maintenance.json')) ? 'yes' : 'no'}`); return 0; }
    if (sub === 'drain-restart') {
      let env; try { env = parseEnvFlags(argv); } catch (e) { console.log(e.message); return 1; }
      const c2 = serverOverrides(cfg, { env, parallel: flag('parallel'), ctx: flag('ctx') });
      if (flag('save') && !saveServerSettings(cfg, c2)) return 1;
      const summary = [...Object.entries(env).map(([k, v]) => k + '=' + v), flag('parallel') ? 'slots ' + flag('parallel') : '', flag('ctx') ? 'ctx ' + flag('ctx') : ''].filter(Boolean).join(', ');
      const hold = flag('hold');
      const ok = await drainRestart(c2, { reason: String(flag('reason', 'drain-restart')), keepHold: !!hold, holdMin: hold ? (+hold || 60) : 0, maxWaitMin: +flag('max-wait', 90), by: String(flag('agent', 'drain-restart')), summary });
      return ok ? 0 : 1;
    }
    console.log('usage: lc server drain-restart [--env K=V ...] [--parallel N] [--ctx N] [--save] [--hold [minutes]] [--reason text] [--max-wait minutes]\n       lc server hold [--minutes N] [--reason text] | release | status');
    return sub ? 1 : 0;
  }
  if (cmd === 'calibrate') { const m = await lazyModule('calibrate', 'lc calibrate'); return m ? m.main(argv.slice(argv.indexOf('calibrate') + 1)) : 1; }
  if (cmd === 'gui' || cmd === 'ui') { const m = await lazyModule('gui', 'lc gui'); return m ? m.main(argv.slice(argv.indexOf(cmd) + 1)) : 1; }
  if (cmd === 'setup') {
    if (args[0] === 'skills') { const m = await lazyModule('render-skills', 'lc setup skills'); return m ? m.main(argv.slice(argv.indexOf('skills') + 1)) : 1; }
    console.log('lc setup only renders the skills (lc setup skills). Installing prerequisites, llama.cpp and the model is done by setup.ps1 in the repo root (re-run it; every step is skippable).');
    return args[0] ? 1 : 0;
  }
  // fleet-hooks: lc fleet ... (orchestrator) / lc worker ... (GPU/CPU PCs); health also lists the fleet
  if (cmd === 'fleet' || cmd === 'worker' || (cmd === 'health' && fleet.enabled(cfg))) {
    const r = await fcli.run(cmd === 'health' ? 'fleet' : cmd, cmd === 'health' ? ['status'] : args, flag, cfg, HOME, { startServer, stopServer, isUp, serverActivity, ensureWatcher, lcPath: fileURLToPath(import.meta.url) });
    if (cmd !== 'health') return r;
    if (fleet.fleetOpts(cfg).useLocal === false) return r;
  }
  if (cmd === 'health') { const ok = await health(cfg, !!flag('gen')); if (!ok) calibrationHint(cfg); return ok ? 0 : 1; }
  if (cmd === 'start') {
    const wasUp = await isUp(cfg);
    if (!wasUp) calibrationHint(cfg);
    const ok = await startServer(cfg, false);
    if (ok && !wasUp) await openGuiOnce();
    return ok ? 0 : 1;
  }
  if (cmd === 'dashboard-server' && ['start','stop','restart'].includes(args[0])) {
    if (cfg.fleet?.enabled && cfg.fleet.useLocal === false) { console.log('This orchestrator uses remote models'); return 1; }
    if (args[0] !== 'start') stopServer(cfg);
    if (args[0] === 'stop') return 0;
    return await startServer(cfg, false) ? 0 : 1;
  }
  if (cmd === 'stop') { await shutdownAll(cfg, { vms: !flag('keep-vms') }); try { (await import('./guilaunch.mjs')).stopStarted(HOME); } catch {} return 0; }
  if (cmd === 'usage') {
    const uo = usg.usageOpts(cfg), sub = args[0];
    const rec = usg.readJson(usg.usageFiles(HOME).state);
    if (sub === 'hold') {
      let until = null; const u = flag('until');
      if (u === 'resets') until = rec && rec.five_hour && rec.five_hour.resetsAt;
      else if (typeof u === 'string') {
        const m = /^(\d{1,2}):(\d{2})$/.exec(u);
        if (m) { const d = new Date(); d.setHours(+m[1], +m[2], 0, 0); if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1); until = d.getTime(); }
        else until = usg.toMs(u);
      }
      if (!until || until <= Date.now()) { console.log('lc usage hold: needs a future reset time. Fix: lc usage hold --until 21:50 [--note "waiting for cap reset"]  (or --until resets once the gauge has data; ISO time also works)'); return 2; }
      usg.writeHold(HOME, { until, note: typeof flag('note') === 'string' ? flag('note') : '' });
      console.log(`usage hold set until ${new Date(until).toLocaleString()} + ${uo.holdMarginMin} min margin: the idle watcher will not sleep the PC (lc usage release to end it early)`);
      return 0;
    }
    if (sub === 'release') { const had = usg.readHold(HOME); usg.clearHold(HOME); console.log(had ? 'usage hold released' : 'no usage hold was set'); return 0; }
    if (sub) { console.log('usage: lc usage [--json] | lc usage hold --until <time> [--note T] | lc usage release'); return 2; }
    const g = usg.gauge(rec, uo), h = usg.activeHold(HOME, uo);
    if (flag('json')) { console.log(JSON.stringify({ ...g, source: usg.usageFiles(HOME).state, hold: h }, null, 2)); return 0; }
    console.log(usg.gaugeLine(g, usg.usageFiles(HOME).state));
    if (h) console.log(`usage hold ACTIVE (${h.source}) until ${new Date(h.until).toLocaleString()}${h.note ? ': ' + h.note : ''}: the idle watcher will not sleep the PC`);
    if (g.tier === 'hold') console.log('rule: write the HANDOFF resume point, record lead IDs in .lc/<job>/MANAGER.md, then lc usage hold --until resets and end the turn');
    return 0;
  }
  if (cmd === 'watch') {
    const sub = args[0] || 'status';
    const test = { headStartMin: +flag('head-start', 0) || 0, tickSec: +flag('tick', 0) || 0 };
    if (sub === 'run') return watchLoop(cfg, test);
    if (sub === 'once') return watchLoop(cfg, { once: true, dry: true });
    if (sub === 'start') { await ensureWatcher(cfg, [...(test.headStartMin ? ['--head-start', String(test.headStartMin)] : []), ...(test.tickSec ? ['--tick', String(test.tickSec)] : [])]); return 0; }
    if (sub === 'stop') { const p = watcherPid(); if (p) spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { stdio: 'ignore' }); fs.rmSync(watchFiles().pid, { force: true }); console.log(p ? `watcher stopped (pid ${p})` : 'watcher not running'); return 0; }
    if (sub === 'status') {
      const p = watcherPid();
      console.log(p ? `watcher running (pid ${p}); log: ${watchFiles().log}` : 'watcher not running (lc start launches it, or lc watch start)');
      try { if (p) console.log(fs.readFileSync(watchFiles().status, 'utf8')); } catch {}
      { const h = usg.activeHold(HOME, usg.usageOpts(cfg)); console.log(h ? `Claude usage hold ACTIVE (${h.source}) until ${new Date(h.until).toLocaleString()}${h.note ? ': ' + h.note : ''}: the PC will not sleep (lc usage release to end)` : 'Claude usage hold: none'); }
      return 0;
    }
    console.log('usage: lc watch [status|start|stop|once]'); return 2;
  }
  if (cmd === 'run') {
    // Always the git top level of the given folder: @include, allow and explore paths are repo-root relative.
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    // Longest-first: the server packs every running request's prompt into shared 8k-token chunks; starting the
    // biggest tasks first keeps all slots busy and avoids one long task running alone at the end of a wave.
    const sizeOf = t => { try { const { body } = parseTask(fs.readFileSync(t, 'utf8')); return expandBody(body, root, path.dirname(t)).text.length + (/explore:\s*on/i.test(fs.readFileSync(t, 'utf8')) ? 40000 : 0); } catch { return 0; } };
    const tasks = expandArgs(args, flag('session')).map(t => [t, sizeOf(t)]).sort((x, y) => y[1] - x[1]).map(x => x[0]);
    if (!tasks.length) { console.log('no task files'); return 1; }
    // browsertest `live: on` in a VM leased to this agent: start the live dev server if it is not running
    // (fac a5ee 2026-11-10 submitted a wave twice because the server had to be started by hand first).
    for (const t of tasks) {
      let meta; try { meta = parseTask(fs.readFileSync(t, 'utf8')).meta; } catch { continue; }
      if (meta.role !== 'browsertest' || !meta.vm || !/^(on|true|yes)$/i.test(String(meta.live || ''))) continue;
      let vn; try { vn = vmm.vmName(meta.vm); } catch { continue; }
      const lease = (vmm.readLeases(HOME) || {})[vn];
      if (readLive(vn) || !lease || lease.agent !== (flag('agent') || meta.agent || 'main')) continue;
      console.log(`live: starting the dev server in ${vn} for ${path.basename(t)} ...`);
      try { await ensureVmRunning(vn); await liveStart(vn, root); console.log(`live: ${vn} ready`); } catch (e) { console.log(`live: could not start in ${vn}: ${String(e.message || e).slice(0, 160)}`); }
    }
    // Tasks refused by a gate fail now, without starting the model.
    const refused = [];
    for (const t of [...tasks]) {
      let meta; try { meta = parseTask(fs.readFileSync(t, 'utf8')).meta; } catch { continue; }
      const g = gateError(cfg, meta, root, flag('agent') || 'main');
      if (g) { refused.push(save(paths(t), { task: t, role: meta.role, status: 'ERROR', error: g })); tasks.splice(tasks.indexOf(t), 1); }
    }
    for (const r of refused) console.log(line(r));
    if (!tasks.length) return 2;
    { // routing warning (warning only) + park mode (D50: low-usage bulk queue, review later)
      const metas = tasks.map(t => { try { return { ...parseTask(fs.readFileSync(t, 'utf8')).meta, name: path.basename(t, '.md') }; } catch { return null; } }).filter(Boolean);
      const rw = park.routingWarning(metas, cfg.routing?.testPaths || []);
      if (rw) console.log(rw);
      try { for (const w of dledger.lintTypes(metas.map(m => ({ name: m.name, meta: m })))) console.log('warning: ' + w); } catch {}
      const dirs =[...new Set(tasks.map(t => path.dirname(t)))];
      if (flag('park') && !dirs.every(park.isParked)) {
        const refuse = park.parkRefusal(root, dirs, +(cfg.park?.maxWaves ?? 6));
        if (refuse) { console.log(refuse); return 1; }
        let base = ''; try { base = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim(); } catch {}
        const byDir = {}; for (const t of tasks) (byDir[path.dirname(t)] ||= []).push(path.basename(t, '.md'));
        park.parkWaves(root, dirs, { agent: flag('agent') || 'main', base, tasks: byDir });
        await coord.updateBoard(root, HOME, coordOpts(cfg), b => { for (const d of dirs) park.pinClaims(b, flag('agent') || 'main', path.relative(root, d).split(path.sep).join('/')); });
        console.log(`PARKED ${dirs.map(d => path.relative(root, d).split(path.sep).join('/')).join(', ')}: results stay unapplied, no checker pass, claims of ${flag('agent') || 'main'} pinned. Review later: lc park list`);
      }
    }
    // Maintenance (e.g. another model temporarily owns the GPU): wait instead of failing or auto-starting.
    const maint = path.join(HOME, 'state', 'maintenance.json');
    let saidMaint = false;
    while (fs.existsSync(maint)) {
      if (!saidMaint) { let why = ''; try { why = JSON.parse(fs.readFileSync(maint, 'utf8')).reason || ''; } catch {} console.log(`local model under maintenance (${why}); tasks will start when it ends`); saidMaint = true; }
      await new Promise(r => setTimeout(r, 15000));
    }
    const service = availability(cfg);
    cfg._startAfterWindow = cfg.autoStart !== false && (fleet.enabled(cfg) ? fleet.allModelWindowsClosed(cfg, HOME) : service.phase !== 'open');
    if (cfg._startAfterWindow) console.log(`LC tasks will queue: ${service.reason || 'all model PCs are outside their availability policy'}`);
    else if (!(await isUp(cfg))) {
      if (cfg.autoStart !== true) { console.log(serverDownMsg(cfg)); return 1; }
      if (!(await startServer(cfg, true))) { await health(cfg, false); return 1; }
      await openGuiOnce(); // this command started the model server: the dashboard opens like with `lc start`
    }
    if (flag('chain') && args.length > 1) {
      // run several dependency-free waves back to back in ONE process (one background command, one wake-up)
      // --chain --detach: every wave is handed to its OWN detached runner (marker + log in the wave folder) before this command returns, so
      // all tickets are queued while the lead is between turns (lead think time cannot idle the server); `lc wait <w1> <w2> --settle` collects.
      const plan = chainPlan(process.argv.slice(2), args);
      const codes = [], detached = plan.detach;
      for (const c of plan.children) {
        console.log('=== chain: ' + c.wave);
        const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...c.argv], { stdio: 'inherit' });
        codes.push(`${path.basename(c.wave)}=${r.status}`);
        if (r.status === 1) break; // hard error (server down, no tasks): later waves would fail the same way
      }
      if (detached) console.log(`CHAIN SUBMITTED: ${codes.join(', ')}; all waves are queued in the background. collect with: lc wait ${args.map(w => path.relative(process.cwd(), path.resolve(w)).split(path.sep).join('/') || '.').join(' ')} --settle`);
      else console.log('CHAIN DONE: ' + codes.join(', '));
      return codes.some(c => !c.endsWith('=0')) ? 2 : 0;
    }
    RUN_FILL = !!flag('fill');
    if (flag('detach')) {
      // Submit and return at once; a background runner does the work, `lc wait <dir>` collects the results.
      const marker = path.join(path.dirname(tasks[0]), '.lc-run.json');
      const log = path.join(path.dirname(tasks[0]), '.lc-run.log');
      const childArgs = [fileURLToPath(import.meta.url), 'run', ...tasks, '--root', root, '--marker', marker];
      for (const f of ['agent', 'jobs', 'loop', 'session']) if (typeof flag(f) === 'string') childArgs.push('--' + f, flag(f));
      if (flag('review')) childArgs.push('--review');
      if (flag('no-review')) childArgs.push('--no-review');
      if (flag('settle')) childArgs.push('--settle');
      if (flag('fill')) childArgs.push('--fill');
      const { spawn } = await import('node:child_process');
      const fd = fs.openSync(log, 'w');
      const child = spawn(process.execPath, childArgs, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
      child.unref();
      fs.writeFileSync(marker, JSON.stringify({ pid: child.pid, started: new Date().toISOString(), tasks, done: false }, null, 2));
      console.log(`submitted ${tasks.length} task(s) in the background (runner pid ${child.pid}). ${coord.loadSummary(HOME, coordOpts(cfg)).text}`);
      console.log(`collect with: lc wait ${path.relative(process.cwd(), path.dirname(tasks[0])) || '.'}`);
      return 0;
    }
    const jobs = +flag('jobs', cfg.server.parallel);
    const t0 = Date.now();
    // phase marker per wave folder: lets `lc wait` (any caller) see that review/triage/report steps are still in flight
    const waveDirs = [...new Set(tasks.map(t => path.dirname(t)))];
    const setPhase = ph => { for (const d of waveDirs) ws.writePhase(d, ph); };
    process.once('exit', () => { for (const d of waveDirs) ws.clearPhase(d); });
    setPhase('running tasks');
    const loopKind = String(flag('loop') || cfg.loop || 'v4');
    const loopV5 = loopKind === 'v5'; // lean loop (brief 190): one writer with leeway, own checks, ONE checker pass per group of diffs
    const loopV4 = loopKind === 'v4';
    const loopV3 = loopKind === 'v3' || loopV4 || loopV5; // chain loops: no review/triage/report stages
    let results, c4P = null;
    if (loopV3) {
      // loop v3 (2026-11-11): one pipelined chain per task, Qwen writer -> checker verifier/fixer in a scratch copy; no review/triage/report stages
      await v3.loadRunnerFromEnv();
      const CH = loopV5 ? c5 : loopV4 ? c4 : c3;
      const P = CH.makeProcessState(cfg, root, HOME);
      c4P = loopV4 ? P : null;
      process.once('exit', () => CH.cleanupProcess(P));
      setPhase(loopV4 ? 'writers + review + judge' : 'writers + verifiers');
      const D = makeV3Deps(cfg);
      const gs = loopV5 ? c5.groupStream(D, cfg, P, root, flag('agent'), console.log) : null; // v5: checker passes start as tasks finish (no wave barrier)
      results = await pool(tasks, tasks.length, t => CH.runChain(D, cfg, t, root, flag('agent'), P, { history: readAttempts(t) }).catch(e => save(paths(t), { task: t, status: 'ERROR', error: String(e.stack || e.message || e).slice(0, 400) })).then(r => { const a = r && recordAttempt(t, r, cfg); if (a) { try { const rp = paths(t).result, cur = JSON.parse(fs.readFileSync(rp, 'utf8')); fs.writeFileSync(rp, JSON.stringify({ ...cur, chainId: a.chainId, attempts: { n: a.n, max: a.max, runs: a.total } }, null, 2)); r.attempts = { n: a.n, max: a.max, runs: a.total }; } catch {} } if (gs && r) try { gs.add(r); } catch {} return r; }));
      if (loopV5) { setPhase('checker group pass'); try { await gs.drain(); } catch (e) { console.log('checker group pass failed: ' + String(e.message || e).slice(0, 200)); } }
      CH.cleanupProcess(P);
    } else results = await pool(tasks, jobs, t => runTask(cfg, t, root, flag('agent')).catch(e => save(paths(t), { task: t, status: 'ERROR', error: String(e.message || e) })));
    const reviewing = !loopV3 && (flag('review') || (cfg.reviewByDefault && !flag('no-review')));
    if (reviewing) { setPhase('reviewing'); await reviewResults(cfg, results, root, flag('agent'), jobs); }
    setPhase('triage/autofix');
    if (reviewing && !flag('autofix') && !flag('no-triage') && lv2.triageOpts(cfg).enabled) await triageResults(cfg, results, root, flag('agent'), jobs);
    else if (reviewing && (flag('autofix') || (cfg.autofix && !flag('no-autofix')))) await autofixResults(cfg, results, root, flag('agent'), jobs);
    setPhase('report/learn');
    if (reviewing && (flag('report') || (cfg.report && !flag('no-report')))) await reportResults(cfg, results, root, flag('agent'), jobs);
    const memCfgRun = { ...mem.MEM_DEFAULTS, ...(cfg.memory || {}) };
    if (!loopV3 && memCfgRun.enabled && memCfgRun.autoLearn && !flag('no-learn') && tasks.length) {
      try { const l = await learnWave(cfg, path.dirname(tasks[0]), root, flag('agent'), false); console.log('memory: ' + l.summary); } catch (e) { console.log('memory: learn failed: ' + e.message); }
    }
    try { await maybeRecycle(cfg, 'wave end', m => console.log('memory: ' + m)); } catch {}
    for (const d of waveDirs) ws.clearPhase(d);
    if (!(loopV3 && flag('settle'))) for (const r of [...results].sort((x, y) => String(x.task).localeCompare(String(y.task)))) console.log(line(r));
    if (flag('settle') && (reviewing || loopV3) && tasks.length) { try { console.log('\n' + await settleWave(cfg, path.dirname(tasks[0]), flag('agent'))); } catch (e) { console.log('settle failed: ' + e.message); } }
    const tok = results.reduce((s, r) => s + (r.tokens || 0), 0);
    const summary = [...results].sort((x, y) => String(x.task).localeCompare(String(y.task))).map(line).join('\n') +
      `\n-- ${results.length} task(s), ${tok} tokens, ${((Date.now() - t0) / 1000).toFixed(0)}s wall`;
    const hk = results.reduce((a, r) => { const h = r.v3?.haiku; if (h) { a.cost += h.cost || 0; a.tok += (h.input || 0) + (h.cacheRead || 0) + (h.cacheWrite || 0) + (h.output || 0); } return a; }, { cost: 0, tok: 0 });
    const vt = v4.v4Totals(results), v5t = v5.v5Totals(results);
    console.log(`-- ${results.length} task(s), ${tok} local tokens${loopV3 ? `, checker ${hk.tok} tokens ~${hk.cost.toFixed(3)}` : ''}${vt.tasks ? `, candidates ${vt.candidates}, rounds ${vt.rounds}, judge patches ${vt.judgePatches}, checker calls ${vt.haikuCalls}` : ''}${v5t.tasks ? `, v5: ${v5t.groups} checker group(s), checker pass ${v5t.haikuPass} / fixed ${v5t.haikuFixed} / escalate ${v5t.haikuEscalate}, own fix rounds ${v5t.fixRounds}${v5t.formatRetries ? ', format retries ' + v5t.formatRetries : ''}${v5t.noop ? ', noop ' + v5t.noop : ''}` : ''}, ${((Date.now() - t0) / 1000).toFixed(0)}s wall`);
    if (c4P) { try { await c4.drainLearning(c4P); } catch {} }
    const code = results.every(r => ['OK', 'PASS'].includes(r.status)) ? 0 : 2;
    if (typeof flag('marker') === 'string') {
      const m = JSON.parse(fs.readFileSync(flag('marker'), 'utf8'));
      fs.writeFileSync(flag('marker'), JSON.stringify({ ...m, done: true, finished: new Date().toISOString(), code, summary }, null, 2));
    }
    return code;
  }
  if (cmd === 'show') {
    const p = paths(path.resolve(args[0]));
    const f = flag('out') ? p.out : p.diff;
    let text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : `(nothing at ${f})`;
    // Red-team reports reach Claude without code unless --raw is given (the owner's choice per task).
    let role = ''; try { role = JSON.parse(fs.readFileSync(p.result, 'utf8')).role; } catch {}
    if (rt.RT_ROLES.has(role) && cfg.redteam?.redactForClaude !== false && !flag('raw')) text = rt.redact(text, cfg.redteam?.maxLineChars || 200);
    console.log(text);
    return 0;
  }
  if (cmd === 'qa') { // qa-dispatch
    const qi = argv.indexOf('qa');
    return qa.cli(argv.slice(qi + 1), { HOME, cfg, rootOf: p => repoRoot(path.resolve(p)), isUp, runTask: (c, tf, rt0, ag, ro) => runTask(c, tf, rt0, ag, ro), outOf: tf => { try { return fs.readFileSync(paths(tf).out, 'utf8'); } catch { return ''; } }, rolePrompt: role => lv2.rolePrompt(HOME, cfg, role) });
  }
  if (cmd === 'rt') {
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    const sub = args.shift();
    if (sub === 'init') {
      ensureLcDir(root);
      const f = rt.scopeFile(root);
      if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rt.SCOPE_TEMPLATE); }
      const sc = rt.scopeOk(root);
      console.log(sc.ok ? `scope OK: authorised by ${sc.scope.authorizedBy} until ${sc.scope.expires}; targets: ${sc.scope.targets.join('; ')}` : `${path.relative(process.cwd(), f)}: the OWNER fills it in (${sc.reason})`);
      return sc.ok ? 0 : 1;
    }
    if (sub === 'scope') { const sc = rt.scopeOk(root); console.log(sc.ok ? `scope OK until ${sc.scope.expires}: ${sc.scope.targets.join('; ')}` : `no valid scope: ${sc.reason}`); return sc.ok ? 0 : 1; }
    const job = args.shift();
    if (sub === 'add') {
      for (const idea of args) { const r = rt.addHyp(root, job, idea, typeof flag('tag') === 'string' ? flag('tag').split(',') : []); console.log(`${r.id}${r.duplicate ? ' (already in the ledger)' : ''}  ${idea.slice(0, 100)}`); }
      return 0;
    }
    if (sub === 'set') { const [id, status, ...note] = args; const h = rt.setHyp(root, job, id, { status, ...(note.length ? { evidence: note.join(' ') } : {}) }); console.log(`${h.id} ${h.status}`); return 0; }
    if (sub === 'ledger') { console.log(rt.renderLedger(rt.readLedger(root, job), args[0])); return 0; }
    console.log('usage: lc rt init | scope | add <job> "<idea>"... [--tag a,b] | set <job> <H#> <status> [note] | ledger <job> [status]');
    return 1;
  }
  if (cmd === 'lockdown') {
    const progs = rt.lockdownPrograms(HOME, cfg);
    if (!flag('check')) { console.log(rt.lockdownScript(progs)); return 0; }
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', rt.lockdownCheckScript(progs)], { encoding: 'utf8', windowsHide: true });
    const rows = rt.parseLockdownCheck(r.stdout);
    for (const x of rows) console.log(`${x.firewall ? 'blocked ' : 'OPEN    '} ${x.wer ? 'wer-off' : 'wer-ON '}  ${path.relative(HOME, x.program)}`);
    const ok = rows.length === progs.length && rows.every(x => x.firewall && x.wer);
    console.log(ok ? 'lockdown complete' : 'lockdown incomplete: run the output of "lc lockdown" in an elevated PowerShell');
    return ok ? 0 : 1;
  }
  if (cmd === 'apply') {
    for (const t of expandArgs(args)) {
      if (!fs.existsSync(paths(t).result)) continue;
      console.log(await applyTask(cfg, t, !!flag('force'), flag('agent'), flag('accept-spec-fail'), flag('accept-check-fail')));
    }
    return 0;
  }
  if (cmd === 'sum') return (await import('./summaries.mjs')).main({ cfg, root: repoRoot(path.resolve(flag('root', process.cwd()))), flag, args, home: HOME, coordOpts, isUp }); // orientation summaries (deterministic unless summaries.enabled)
  if (cmd === 'state') return (await import('./statecompact.mjs')).main({ cfg, flag, args }); // state-file compaction (check/archive/shrink/apply; brief 305)
  if (cmd === 'brief') return (await import('./broker.mjs')).main({ cfg, root: repoRoot(path.resolve(flag('root', process.cwd()))), flag, args }); // context broker prototype (off by default)
  if (cmd === 'where') {
    // Synchronous locate (replaces source reads by leads): path:line + the matching line, max 25 hits.
    const re = args[0]; if (!re) { console.log('usage: lc where <regex> [path...]'); return 2; }
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    const r = spawnSync('git', ['grep', '-n', '-I', '-E', re, '--', ...(args.slice(1).length ? args.slice(1) : ['.']), ':(exclude)*.before-*', ':(exclude)*.bak*', ':(exclude)*.orig'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
    const hits = (r.stdout || '').split('\n').filter(Boolean);
    for (const h of hits.slice(0, 25)) { const m = /^([^:]+):(\d+):(.*)$/.exec(h); console.log(m ? `${m[1]}:${m[2]}  ${m[3].trim().slice(0, 140)}` : h.slice(0, 160)); }
    console.log(hits.length > 25 ? `... ${hits.length - 25} more (narrow the regex or add paths)` : `-- ${hits.length} hit(s)`);
    return hits.length ? 0 : 1;
  }
  if (cmd === 'park' || cmd === 'unpark') {
    // D50 park mode: `lc park [list]` shows the review backlog; `lc unpark <wave>` ends the park after the review.
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    if (cmd === 'park') {
      if (args[0] && args[0] !== 'list') { console.log(`lc park: unknown word "${args[0]}". Park a wave with: lc run <wave> --park --detach --agent <name>; show the backlog with: lc park list`); return 1; }
      console.log(park.parkListText(root)); return 0;
    }
    if (!args[0]) { console.log('usage: lc unpark <wave folder> --agent <name>   (after reviewing and applying/rejecting each task)'); return 1; }
    const dir = path.resolve(args[0]);
    if (!park.isParked(dir)) { console.log(`${args[0]} is not parked. Parked waves:\n${park.parkListText(root)}`); return 1; }
    const hit = park.unparkWave(root, dir);
    await coord.updateBoard(root, HOME, coordOpts(cfg), b => park.unpinClaims(b, hit?.wave || path.relative(root, dir).split(path.sep).join('/')));
    const left = fs.readdirSync(dir).filter(f => f.endsWith('.result.json')).map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
      .filter(r => r && r.status === 'OK' && Array.isArray(r.edits) && r.edits.length && !r.applied).map(r => path.basename(r.task || '', '.md'));
    console.log(`unparked ${hit?.wave || args[0]}; claims unpinned (release them after the gate: lc release --all --agent <name>).${left.length ? `\n  ${left.length} PASS task(s) were never applied (rejected or forgotten): ${left.join(', ')}` : ''}`);
    return 0;
  }
  if (cmd === 'settle') {
    const dir = path.resolve(args[0] || '.');
    console.log(await settleWave(cfg, fs.statSync(dir).isDirectory() ? dir : path.dirname(dir), flag('agent')));
    return 0;
  }
  if (cmd === 'digest') {
    let dir = path.resolve(args[0] || '.');
    if (!fs.existsSync(dir) && args[0] && !/[\/]/.test(args[0])) { // bare wave name: newest .lc/<session>/<name>
      const lcd = path.join(repoRoot(process.cwd()), '.lc');
      const c2 = fs.existsSync(lcd) ? fs.readdirSync(lcd).map(s => path.join(lcd, s, args[0])).filter(p => fs.existsSync(p)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs) : [];
      if (!c2.length) { process.stderr.write(`lc digest: no wave '${args[0]}' (give .lc/<session>/<wave>)
`); return 2; }
      dir = c2[0]; console.log(`(${path.relative(process.cwd(), dir)})`);
    }
    console.log(digestWave(fs.statSync(dir).isDirectory() ? dir : path.dirname(dir)));
    return 0;
  }
  if (cmd === 'fix') {
    // New attempt of a task with the reviewers' findings (and optional --note) attached; staged in <wave>/retry/.
    const t = path.resolve(args[0]);
    const r = JSON.parse(fs.readFileSync(paths(t).result, 'utf8'));
    const findings = Object.entries(r.checks || {}).flatMap(([k, v]) => v.findings.filter(x => !/^\[low\]/i.test(x)).map(x => `- (${k}) ${x}`));
    const extra = typeof flag('note') === 'string' ? `- (orchestrator) ${flag('note')}` : '';
    if (!findings.length && !extra) { console.log('no high/medium findings and no --note: nothing to fix'); return 1; }
    const src = fs.readFileSync(t, 'utf8');
    const dir = path.join(path.dirname(t), 'retry');
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(t).replace(/\.md$/, '');
    const n = fs.readdirSync(dir).filter(f => f.startsWith(base + '.v') && f.endsWith('.md') && !f.endsWith('.out.md')).length + 2;
    const out = path.join(dir, `${base}.v${n}.md`);
    const front = (/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(src) || [''])[0].replace(/^think:.*$/m, '').replace(/\n---\s*$/, '\nthink: on\n---\n');
    fs.writeFileSync(out, `${front}${stripFront(src)}\n\n## A previous attempt was reviewed and must be corrected\nWrite the complete change again against the CURRENT files, fixing these problems:\n${[...findings, extra].filter(Boolean).join('\n')}\n\nPrevious attempt (for reference, NOT applied):\n@diff ../${base}.md\n`);
    if (flag('attempts')) setFrontKey(out, 'attempts', +flag('attempts'));
    console.log(out);
    if (flag('run')) return main(['run', out, ...(typeof flag('agent') === 'string' ? ['--agent', flag('agent')] : []), ...(flag('review') ? ['--review'] : [])]);
    return 0;
  }
  if (cmd === 'ask' || cmd === 'plan') {
    // the local model as the lead's draft: it reads the code so the lead does not. ask -> short answer; plan -> draft task files.
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    if (!(await isUp(cfg)) && cfg.autoStart !== true) { console.log(serverDownMsg(cfg)); return 1; }
    const text = args.join(' ').trim();
    if (!text) { console.log(cmd === 'ask' ? 'usage: lc ask "<question about the repo>" [--agent N]' : 'usage: lc plan "<goal>" --wave <dir> [--agent N]'); return 1; }
    const dir = path.join(root, '.lc', cmd === 'ask' ? 'asks' : 'plans');
    fs.mkdirSync(dir, { recursive: true });
    if (cmd === 'plan') {
      try {
        const { notLocalLine } = await import('./improve-distill.mjs');
        const nl = notLocalLine(HOME);
        if (nl) console.log(nl);
      } catch {
        // skip if improve-distill not available
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const f = path.join(dir, `${stamp}-${text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}.md`);
    fs.writeFileSync(f, `---\nrole: ${cmd === 'ask' ? 'scout' : 'planner'}\nexplore: on\nthink: on\n---\n${cmd === 'ask' ? '# Question\n' : '# Goal\n'}${text}\n`);
    const ah = coord.resolveAgent(flag('agent'));
    const r = await runTask(cfg, f, root, flag('agent'));
    if (ah.hint) console.error(ah.hint);
    const answer = fs.existsSync(paths(f).out) ? fs.readFileSync(paths(f).out, 'utf8').trim() : '';
    if (!answer) { console.log(`no answer (${r.status}${r.error ? ': ' + r.error : ''})`); return 1; }
    if (cmd === 'ask') { console.log(answer + `\n-- local: ${r.tokens || 0} tokens, ${Math.round(r.seconds || 0)}s`); return 0; }
    const wave = typeof flag('wave') === 'string' ? path.resolve(flag('wave')) : path.join(root, '.lc', 'plans', stamp);
    fs.mkdirSync(wave, { recursive: true });
    const parts = answer.split(/^===\s*(TASK\s+[\w.-]+|NOTES)\s*===\s*$/m);
    const written = [];
    let notes = '';
    for (let i = 1; i < parts.length; i += 2) {
      const head = parts[i], body = (parts[i + 1] || '').trim();
      if (/^NOTES$/i.test(head)) { notes = body; continue; }
      const name = head.replace(/^TASK\s+/i, '').replace(/[^\w.-]/g, '-');
      const out = path.join(wave, name.endsWith('.md') ? name : name + '.md');
      fs.writeFileSync(out, body.startsWith('---') ? body + '\n' : `---\nrole: coder\n---\n${body}\n`);
      written.push(path.relative(process.cwd(), out));
    }
    if (!written.length) { console.log('planner gave no task blocks; raw answer:\n' + answer.slice(0, 3000)); return 1; }
    console.log(`draft tasks (review/edit, then lc run ${path.relative(process.cwd(), wave) || '.'}):\n  ${written.join('\n  ')}` + (notes ? `\nNOTES:\n${notes}` : '') + `\n-- local: ${r.tokens || 0} tokens, ${Math.round(r.seconds || 0)}s`);
    return 0;
  }
  if (cmd === 'sh') {
    // Run a test/build command; print only what matters and keep the full log on disk.
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    if (!tail.length) { console.log('usage: lc sh [--explain] [--timeout S] -- <command ...>'); return 1; }
    // Best passed as ONE quoted string (lc sh -- "npm run typecheck"); several words are joined with spaces.
    const command = tail.length === 1 ? tail[0] : tail.map(a => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
    const t0 = Date.now();
    // fleet-hooks: CPU jobs run on the best awake worker PC (synced working tree); --on <pc>|local picks one
    let res = null, ranOn = '';
    if (fleet.enabled(cfg) && flag('on') !== 'local') {
      try {
        const target = await fleet.routeJob(cfg, HOME, command, { on: typeof flag('on') === 'string' ? flag('on') : null });
        if (target) {
          const pull = [flag('pull'), flag('junit'), flag('sarif')].filter(x => typeof x === 'string').flatMap(x => x.split(',')).map(x => x.trim()).filter(Boolean);
          const r = await fleet.runJob(cfg, HOME, target, { root, command, timeoutSec: +flag('timeout', 1800), pull });
          res = { status: r.code, stdout: r.out, stderr: '', error: r.error ? new Error(r.error) : undefined }; ranOn = ` on ${r.machine}`;
          if (r.changed.length) console.log(`fleet: the job changed ${r.changed.length} file(s) on ${r.machine} (not copied back; --pull <path> to fetch): ${r.changed.slice(0, 8).join(', ')}${r.changed.length > 8 ? ', ...' : ''}`);
        }
      } catch (e) {
        if (typeof flag('on') === 'string' || fleet.fleetOpts(cfg).jobs.route === 'remote') { console.log(`fleet: ${e.message}`); return 1; }
        console.log(`fleet: remote run failed (${e.message}); running here instead`);
      }
    }
    if (!res) res = await withWork(HOME, localPolicy(cfg, HOME), () =>
      spawnSync(command, { cwd: root, shell: true, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: +flag('timeout', 1800) * 1000 }));
    const out = `${res.stdout || ''}${res.stderr || ''}`;
    const logDir = path.join(root, '.lc', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const log = path.join(logDir, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.log`);
    fs.writeFileSync(log, `$ ${command}\n${out}`);
    const lines = out.split(/\r?\n/);
    const key = [...new Set(lines.filter(l => /(error|fail|✖|✗|exception|assert|panic|not ok|cannot find|undefined is not)/i.test(l) && !/^\s*$/.test(l)).map(l => l.trim().slice(0, 220)))].slice(0, 25);
    const code = res.status ?? (res.error ? 1 : 0);
    { const ah = coord.resolveAgent(flag('agent')); if (ah.hint) console.error(ah.hint); }
    console.log(`exit ${code}${ranOn}${res.error ? ' (' + res.error.message + ')' : ''}, ${Math.round((Date.now() - t0) / 1000)}s, ${lines.length} lines, full log: ${path.relative(process.cwd(), log)}`);
    if (key.length) console.log('key lines:\n  ' + key.join('\n  '));
    console.log('last lines:\n  ' + lines.filter(l => l.trim()).slice(-12).map(l => l.slice(0, 220)).join('\n  '));
    if (typeof flag('junit') === 'string') { try { console.log('junit: ' + kit.junitSummary(junitFrom(path.resolve(root, flag('junit'))))); } catch (e) { console.log('junit: ' + e.message); } }
    if (typeof flag('sarif') === 'string') { try { console.log('sarif: ' + kit.sarifSummary(kit.parseSarif(fs.readFileSync(path.resolve(root, flag('sarif')), 'utf8')))); } catch (e) { console.log('sarif: ' + e.message); } }
    if (flag('explain') && code !== 0 && !(await isUp(cfg)) && cfg.autoStart !== true) console.log('\n' + serverDownMsg(cfg).replace('ERROR: ', 'no local explanation: ')); // the command itself ran; only the explanation needs the server
    else if (flag('explain') && code !== 0) {
      const dir = path.join(root, '.lc', 'asks');
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, `${path.basename(log, '.log')}-explain.md`);
      fs.writeFileSync(f, `---\nrole: scout\nexplore: on\nthink: on\n---\n# Why did this command fail, and what is the fix?\nCommand: \`${command}\` (exit ${code})\n\nKey lines:\n${key.join('\n')}\n\nEnd of the output:\n\`\`\`\n${lines.slice(-150).join('\n')}\n\`\`\`\nFind the cause in the code. Answer: the root cause in one or two sentences, the exact place(s) (path:line), and the fix in plain words. If several independent failures, list each briefly.\n`);
      const r = await runTask(cfg, f, root, flag('agent'));
      const ans = fs.existsSync(paths(f).out) ? fs.readFileSync(paths(f).out, 'utf8').trim() : '(no explanation)';
      console.log(`\nlocal explanation:\n${ans}\n-- local: ${r.tokens || 0} tokens, ${Math.round(r.seconds || 0)}s`);
    }
    return code;
  }
  if (cmd === 'vm') {
    // VM lifecycle: for agents with a shell (Claude) only; the local model never gets these. Every Hyper-V action
    // goes through the VM broker (vm/broker/): this user has no Hyper-V rights, and the broker alone decides the
    // isolation settings and limits.
    const sub = args[0] === 'release' ? 'close' : args[0], o = vmOpts(cfg); // release = alias of close
    const name = args[1] ? vmm.vmName(args[1]) : null;
    // start/stop/reset/prep/exec never drop an existing lease, whatever else touches the lease file meanwhile
    if (name && /^(create|start|stop|reset|snapshot|restore|exec|copy-in|copy-out|browser-prep|check-prep)$/.test(sub)) process.on('exit', vmm.keepLease(HOME, name));
    // Any lc vm command on a VM counts as use, for as long as it runs (browser-prep and live start take minutes):
    // the watcher must not stop the VM under it.
    if (name && /^(create|start|reset|exec|copy-in|copy-out|browser-prep|check-prep|snapshot|open)$/.test(sub)) { touchVm(name); setInterval(() => touchVm(name), 30000).unref(); }
    if (sub === 'live' && args[2]) { const ln = vmm.vmName(args[2]); touchVm(ln); setInterval(() => touchVm(ln), 30000).unref(); }
    const show = r => { console.log(r.ok ? (r.out || 'ok') : `${r.refused ? '' : 'failed: '}${r.err || r.out || 'unknown error'}`); return r.ok ? 0 : r.refused ? 3 : 1; };
    if (sub === 'pool') {
      // lc vm pool [status] | tick: the adaptive browser VM pool (bin/vmpool.mjs); config "vmPool": max, openAfterSec, idleStopMin, minUpMin, destroyAfterMin
      const st = vmpool.readState(HOME), pc = vmpool.poolCfg(cfg);
      if (args[1] === 'tick') { if (!vmb.installed()) { console.log('VM broker not installed'); return 1; } const r = await vmpool.tick(HOME, { ...poolDeps(cfg), gapMs: 0 }); console.log(r.error ? 'tick failed: ' + r.error : (r.done || []).join('; ') || 'nothing to do'); return r.error ? 1 : 0; }
      console.log(vmpool.poolLine(st) + `  (open after ${pc.openAfterSec}s wait; idle stop ${pc.idleStopMin} min; min up ${pc.minUpMin} min; destroy after ${pc.destroyAfterMin} min stopped)`);
      for (const [n, m] of Object.entries(st.vms)) console.log(`  ${n}: ${m.running ? (m.busy ? 'busy' : 'idle') : 'stopped'}, key ${m.key || '-'}`);
      if (st.opening) console.log(`  opening ${st.opening.name}`);
      if (st.reason) console.log(`  note: ${st.reason}`);
      return 0;
    }
    if (!sub || sub === 'status') {
      const h = await vmb.status();
      if (h.error) { console.log('VM broker: ' + h.error); return 1; }
      const leases = vmm.readLeases(HOME);
      console.log(`host: ${h.logicalCpus} logical CPUs at ${h.cpuLoadPct}% load, ${h.freeMB} MB RAM free of ${h.totalMB} MB`);
      console.log(`hyper-v (via broker): ${h.hyperv.available ? 'available' : 'NOT available: ' + h.hyperv.reason}`);
      console.log(`base image: ${h.baseExists ? 'ready' : h.base?.state === 'running' ? 'building (lc vm base --log)' : 'missing (lc vm base --iso <file in C:\\lc-vms\\iso>)'}${h.enhancedSession ? '; WARNING: enhanced session mode is on (the broker turns it off)' : ''}`);
      for (const v of h.vms) console.log(`  ${v.name}: ${v.state}, ${v.count} vCPU @ ${v.limit}% (= ${(v.share * 100).toFixed(0)}% of host), ${v.memoryMB} MB, cpu now ${v.cpuUsage}%${leases[v.name] ? `, leased to ${leases[v.name].agent}` : ''}${v.violations.length ? `, ISOLATION VIOLATION: ${v.violations.join('; ')}` : ''}`);
      const a = h.admission;
      console.log(`a new VM (${(a.cpu.hostShare * 100).toFixed(0)}% CPU, ${h.limits.memoryMB} MB): ${a.ok ? 'can start now' : 'NOT now: ' + a.reasons.join('; ')}`);
      if (h.headroom) console.log(`admission: ${h.limits.admission || 'nominal'}; measured CPU share ${(h.headroom.measuredShare * 100).toFixed(0)}% of the host; ${h.headroom.vmsThatFit} more VM(s) fit now`);
      { const ps = vmpool.readState(HOME); if (Object.keys(ps.vms).length) console.log(vmpool.poolLine(ps, h.limits?.maxVms)); }
      return 0;
    }
    if (sub === 'base') {
      // One-time, unattended base image build, run BY THE BROKER (it alone holds the guest login).
      if (flag('log')) { const r = await vmb.baseLog(); if (!r.ok) return show(r); console.log(`base build: ${r.state}${r.started ? ` (started ${r.started})` : ''}\n${r.log || ''}`); return 0; }
      if (flag('delete')) return show(await vmb.baseDelete());
      const iso = flag('iso');
      if (typeof iso !== 'string') { console.log('usage: lc vm base --iso <vmRoot>\\iso\\windows.iso | --log | --delete   (Windows 11 Enterprise / LTSC evaluation ISO, x64; the ISO must be in ${vmIsoDir(cfg)})'); return 1; }
      return show(await vmb.base(iso));
    }
    if (sub === 'broker-log') {
      // The broker's own audit log (every operation any client asked for; written by the broker account).
      const f = path.join(vmb.BROKER_ROOT, 'log', 'audit.jsonl');
      const rows = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : [];
      for (const l of rows.slice(-(+flag('tail', 30)))) { try { const r = JSON.parse(l); console.log(`${r.t.slice(0, 19)} ${r.op}${r.name ? ' ' + r.name : ''}${r.ok === false ? ' FAILED' : ''}${r.cmd ? ': ' + r.cmd.slice(0, 120) : ''}${r.err ? ' -> ' + r.err.slice(0, 160) : ''}${r.out ? ' -> ' + String(r.out).slice(0, 160) : ''}`); } catch {} }
      console.log(`-- ${Math.min(rows.length, +flag('tail', 30))} of ${rows.length} entries; full log: ${f}`);
      return 0;
    }
    if (!name && sub !== 'log' && sub !== 'check-status') { console.log('usage: lc vm status | base --iso <iso> | base --log | create|start|stop|reset|snapshot|destroy|open|close|release <name> [--agent N] | exec <name> -- "<cmd>" | copy-in|copy-out | log [name] | broker-log'); return 1; }
    if (['create', 'start', 'stop', 'reset', 'snapshot', 'destroy'].includes(sub)) {
      const r = await vmb.op({ op: sub, name }, 1200e3);
      if (r.ok && sub === 'destroy') { const l = vmm.readLeases(HOME); delete l[name]; vmm.writeLeases(HOME, l); }
      // a destroyed/new VM has no live dev server and no check workspaces any more
      if (r.ok && (sub === 'destroy' || sub === 'create')) {
        fs.rmSync(livePath(name), { force: true });
        try { for (const f of fs.readdirSync(path.join(HOME, 'state', 'checkslots'))) if (f.startsWith(name + '-') && f.endsWith('.manifest.json')) fs.rmSync(path.join(HOME, 'state', 'checkslots', f), { force: true }); } catch {}
      }
      if (r.ok && sub === 'start') { const w = await vmReady(name); if (!w) { console.log(`${r.out}\nbut the guest did not answer within 5 minutes (try lc vm reset ${args[1]})`); return 1; } r.out += ' (guest ready)'; }
      return show(r);
    }
    if (sub === 'open') {
      if (vmpool.isPoolName(name)) { console.log(`refused: ${name} is an lc pool VM, lent by the scheduler to browser cards with "vm: pool"; lease another VM`); return 3; }
      const agent = flag('agent') || process.env.LC_AGENT || 'main';
      const l = vmm.readLeases(HOME);
      if (l[name] && l[name].agent !== agent && Date.now() - Date.parse(l[name].since) < o.leaseTtlMin * 60000) { console.log(`refused: ${name} is leased to ${l[name].agent}`); return 3; }
      l[name] = { agent, since: new Date().toISOString() };
      vmm.writeLeases(HOME, l);
      console.log(`${name} leased to ${agent} for ${o.leaseTtlMin} min: its tasks may use "vm: ${name.replace(/^lc-/, '')}" (role: vmtest)`);
      return 0;
    }
    if (sub === 'close') { const l = vmm.readLeases(HOME); delete l[name]; vmm.writeLeases(HOME, l); console.log(`${name} lease released`); return 0; }
    if (sub === 'live') {
      // lc vm live start <vm> --repo <path> [--script dev] [--port 5173] | sync <vm> [--with <task.md>] | status <vm> | stop <vm>
      const act = args[1], vn = args[2] ? vmm.vmName(args[2]) : null;
      if (!vn || !['start', 'sync', 'status', 'stop'].includes(act)) { console.log('usage: lc vm live start <vm> --repo <path> [--script dev] [--port 5173] | sync <vm> [--with <task.md>] | status <vm> | stop <vm>'); return 1; }
      try {
        if (act === 'start') {
          const repo = flag('repo'); if (typeof repo !== 'string') { console.log('--repo <path> is required'); return 1; }
          const r = await liveStart(vn, repo, typeof flag('script') === 'string' ? flag('script') : 'dev', +flag('port', 5173) || 5173);
          console.log(`live dev server running in ${vn} on its own http://127.0.0.1:${r.port} (hot reload). Browser tasks: "live: on"; push changes: lc vm live sync ${args[2]}`);
          return 0;
        }
        if (act === 'sync') { const s = await liveSync(vn, typeof flag('with') === 'string' ? flag('with') : ''); console.log(`synced: ${s.changed} changed, ${s.removed} removed${s.overlaid.length ? `, staged changes of ${s.overlaid.join(', ')}` : ''}`); return 0; }
        if (act === 'status') {
          const s = readLive(vn); if (!s) { console.log(`no live server recorded for ${vn}`); return 1; }
          const r = await vmb.exec(vn, `try { (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:${s.port}/ -TimeoutSec 5).StatusCode } catch { 'DOWN' }; Get-Content C:\\lc\\live.log -Tail 8 -ErrorAction SilentlyContinue`, 60);
          console.log(`${s.repo} -> ${vn} port ${s.port}, started ${s.startedAt}, last sync ${s.syncedAt || '-'}${s.overlay?.length ? `, overlay: ${s.overlay.join(', ')}` : ''}\n${(r.out || r.err || '').replace(/__EXIT__=.*$/s, '').trim()}`);
          return 0;
        }
        if (act === 'stop') { fs.rmSync(livePath(vn), { force: true }); const r = await vmb.op({ op: 'reset', name: vn }, 600e3); console.log(r.ok ? `live server stopped (${vn} reset to its prepared checkpoint)` : r.err); return r.ok ? 0 : 1; }
      } catch (e) { console.log(String(e.message || e)); return 1; }
    }
    if (sub === 'check-prep' || sub === 'check-status') {
      // lc vm check-prep <vm> --repo <path> [--remove]: register a browser-prepped VM as a check sandbox for that repo
      // (coder/fixer/tester tasks then run their checks there, in per-slot workspaces). lc vm check-status: the pool.
      const pool = readCheckPool();
      if (sub === 'check-status') {
        const o = checkOpts(cfg);
        if (!pool.vms?.length) { console.log('check pool: empty (lc vm check-prep <vm> --repo <path>)'); return 0; }
        const dir = path.join(HOME, 'state', 'checkslots');
        for (const v of pool.vms) {
          const busy = [];
          for (let n = 1; n <= o.slotsPerVm; n++) { const l = path.join(dir, `${v.name}-${n}.lock`); if (fs.existsSync(l)) { let w = ''; try { w = fs.readFileSync(path.join(l, 'owner'), 'utf8'); } catch {} busy.push(`#${n} ${w}`); } }
          console.log(`${v.name}: repos ${v.repos.join(', ')} | slots ${o.slotsPerVm}, busy ${busy.length}${busy.length ? ': ' + busy.join(', ') : ''}`);
        }
        return 0;
      }
      if (!args[1]) { console.log('usage: lc vm check-prep <vm> --repo <path> [--remove]'); return 1; }
      const vn = vmm.vmName(args[1]);
      const repo = typeof flag('repo') === 'string' ? path.resolve(flag('repo')) : null;
      if (flag('remove')) {
        pool.vms = (pool.vms || []).map(v => ({ ...v, repos: repo ? v.repos.filter(r => path.resolve(r).toLowerCase() !== repo.toLowerCase()) : [] })).filter(v => v.repos.length);
        writeCheckPool(pool); console.log(`${vn} ${repo ? 'no longer checks ' + repo : 'removed from the check pool'}`); return 0;
      }
      if (!repo) { console.log('--repo <path> is required'); return 1; }
      const key = depsKey(repo);
      const r = await vmb.exec(vn, [`if (-not (Test-Path '${GB}\\node.exe')) { 'LC-NO-KIT' }`, `if (-not (Test-Path 'C:\\lc\\deps\\${key}\\node_modules')) { 'LC-NO-DEPS' }`,
        `Set-Content '${GB}\\npm.cmd' -Encoding ascii -Value '@"${GB}\\node.exe" "${GB}\\npm\\bin\\npm-cli.js" %*'`,
        `Set-Content '${GB}\\npx.cmd' -Encoding ascii -Value '@"${GB}\\node.exe" "${GB}\\npm\\bin\\npx-cli.js" %*'`,
        `New-Item -ItemType Directory -Force C:\\lc\\ws | Out-Null`, `'LC-OK'`].join('\n'), 120);
      if (!r.ok) { console.log(r.err || 'VM not reachable (lc vm start first)'); return 1; }
      if (/LC-NO-KIT|LC-NO-DEPS/.test(r.out)) { console.log(`${vn} is not prepared for this repo: lc vm browser-prep ${args[1]} --repo "${repo}"`); return 1; }
      const v = (pool.vms || []).find(x => x.name === vn) || { name: vn, repos: [] };
      if (!v.repos.some(x => path.resolve(x).toLowerCase() === repo.toLowerCase())) v.repos.push(repo);
      pool.vms = [...(pool.vms || []).filter(x => x.name !== vn), v];
      writeCheckPool(pool);
      // Warm slot 1 so the first task does not pay the full copy.
      const o = checkOpts(cfg);
      const slot = await acquireCheckSlot([vn], o, 'check-prep', 5000);
      if (slot) { try { const s = await syncCheckSlot(slot, repo, o, {}); console.log(`  slot 1 workspace: ${s.changed} files copied`); } finally { slot.release(); } }
      console.log(`${vn} is a check sandbox for ${repo} (${o.slotsPerVm} slots). coder/fixer/tester tasks run "${checkCommands({}, repo).join('; ') || '(no default check: add check: <cmd>)'}" there by default.`);
      console.log('Keep it running while tasks run; do not reset it (lc vm reset/live stop) during a wave.');
      return 0;
    }
    if (sub === 'browser-prep') {
      // Put the browser kit (node, puppeteer-core, browsertools, driver, static server) into the VM, make that the
      // clean checkpoint, then self-test it (load, click, read, blocked internet, screenshot); the test resets the VM.
      const mods = path.join(HOME, 'runtime', 'browser', 'node_modules');
      if (!fs.existsSync(path.join(mods, 'puppeteer-core'))) { console.log('browser runtime missing: cd runtime/browser; npm install puppeteer-core'); return 1; }
      const kit = [[process.execPath, `${GB}\\node.exe`], [mods, `${GB}\\node_modules`], [path.join(HOME, 'bin', 'browsertools.mjs'), `${GB}\\browsertools.mjs`],
        [path.join(HOME, 'bin', 'uiaudit.mjs'), `${GB}\\uiaudit.mjs`], [path.join(HOME, 'vm', 'guest', 'drive.mjs'), `${GB}\\drive.mjs`], [path.join(HOME, 'vm', 'guest', 'serve.mjs'), `${GB}\\serve.mjs`]];
      // npm (offline "npm run <script>" for build mode) from next to this node.exe
      const npmDir = [path.join(path.dirname(process.execPath), 'node_modules', 'npm'), path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm')].find(d => fs.existsSync(path.join(d, 'bin', 'npm-cli.js')));
      if (npmDir) kit.push([npmDir, `${GB}\\npm`]); else console.log('  note: npm not found next to node.exe; build: tasks will not work in this VM');
      // --repo <path>: also store that project's node_modules (keyed by its lockfile) so build: tasks can run offline
      const repo = flag('repo');
      if (typeof repo === 'string') {
        const rr = path.resolve(repo);
        if (!fs.existsSync(path.join(rr, 'node_modules'))) { console.log(`no node_modules in ${rr}: run npm install there first`); return 1; }
        kit.push([path.join(rr, 'node_modules'), `C:\\lc\\deps\\${depsKey(rr)}\\node_modules`]);
      }
      await ensureVmRunning(name); // 2026-11-09: on a stopped VM every copy "succeeded" with a not-running message and exit 0
      // A live dev server / check run holds C:\lc\browser\node.exe open: stop the kit's node processes first (the
      // live server is not part of the checkpoint anyway; start it again with lc vm live start).
      // A locked node.exe (open handle not visible from this session) cannot be overwritten but can be renamed.
      await vmb.exec(name, [`Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${GB}\\*' } | Stop-Process -Force -ErrorAction SilentlyContinue`,
        `Remove-Item '${GB}\\node.old-*.exe' -Force -ErrorAction SilentlyContinue`,
        `if (Test-Path '${GB}\\node.exe') { Rename-Item '${GB}\\node.exe' ('node.old-' + [DateTime]::Now.Ticks + '.exe') -ErrorAction SilentlyContinue }`].join('\n'), 60);
      try { fs.rmSync(path.join(HOME, 'state', `live-${name}.json`), { force: true }); } catch {}
      for (const [h, g] of kit) { const r = await vmb.copyIn(name, h, g); const bad = !r.ok || /not in running state|cannot find|cannot access|being used by another process|failed/i.test(r.out || ''); console.log(`  ${path.basename(h)}: ${r.ok ? r.out : r.err}`); if (bad) return 1; }
      let r = await vmb.exec(name, `Set-Content '${GB}\\READY' 'lc browser kit'; & '${GB}\\node.exe' --version`, 60);
      if (!r.ok) return show(r);
      r = await vmb.op({ op: 'snapshot', name }, 600e3);
      console.log(`  ${r.ok ? r.out : r.err}`); if (!r.ok) return 1;
      const tmpRoot = path.join(HOME, 'state', `browser-prep-${Date.now()}`);
      fs.mkdirSync(path.join(tmpRoot, 'site'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'site', 'index.html'), '<title>selftest</title><h1>lc browser self-test</h1><button id="b" onclick="this.textContent=\'clicked\'">press</button>');
      const t = makeVmBrowserTools(cfg, name, tmpRoot, { serve: 'site' }, null, 'selftest');
      const res = [];
      try {
        for (const [tool, a] of [['browser_goto', { path: '/' }], ['browser_click', { selector: '#b' }], ['browser_text', {}],
          ['browser_eval', { expression: "fetch('http://example.com/').then(() => 'REACHED').catch(() => 'blocked')" }], ['browser_screenshot', { name: 'selftest' }]]) {
          const out = await t.call(tool, JSON.stringify(a)); res.push(out); console.log(`  ${tool}: ${out.split('\n')[0].slice(0, 120)}`);
        }
      } finally { await t.close(); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
      const ok = /HTTP 200/.test(res[0]) && /clicked/.test(res[2]) && /blocked/.test(res[3]) && /saved/.test(res[4]);
      console.log(ok ? `browser kit ready in ${name} (VM reset to the prepared checkpoint)` : 'browser self-test FAILED (see lines above)');
      return ok ? 0 : 1;
    }
    if (sub === 'exec') {
      const r = await vmb.exec(name, tail.join(' '), o.execTimeoutSec);
      console.log(r.out || r.err);
      return r.ok ? 0 : 1;
    }
    if (sub === 'log') {
      // lc vm log [name] [--tail N]: what the local model ran inside VMs (time, VM, agent, task, tool, command, result).
      const f = vmm.auditPath(HOME);
      const rows = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
      const sel = rows.filter(r => !name || r.vm === name).slice(-(+flag('tail', 30)));
      for (const r of sel) console.log(`${r.t.slice(0, 19)} ${r.vm} ${r.agent} ${r.tool}${r.ok ? '' : ' FAILED'}: ${String(r.args.command || r.args.path || '').slice(0, 140)}\n    -> ${String(r.result).split('\n')[0].slice(0, 140)}`);
      console.log(`-- ${sel.length} of ${rows.length} entries; full log: ${f}`);
      return 0;
    }
    if (sub === 'copy-in' || sub === 'copy-out') {
      // copy-in <name> <hostPath> [guestPath]  /  copy-out <name> <guestPath> <hostPath>  (host-guest channel; no network)
      const [, , a1, a2] = args;
      if (!a1 || (sub === 'copy-out' && !a2)) { console.log('usage: lc vm copy-in <name> <hostPath> [guestPath] | copy-out <name> <guestPath> <hostPath>'); return 1; }
      const r = sub === 'copy-in' ? await vmb.copyIn(name, path.resolve(a1), a2 || `C:\\lc\\in\\${path.basename(a1)}`) : await vmb.copyOut(name, a1, path.resolve(a2));
      console.log(r.out || r.err);
      return r.ok ? 0 : 1;
    }
    console.log(`unknown vm command ${sub}`); return 1;
  }
  if (cmd === 'browse') {
    // Declarative browser checks (JSON) in headless Edge/Chrome; network limited to localhost.
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    const files = expandArgs(args).filter(f => f.endsWith('.json'));
    if (!files.length) { console.log('usage: lc browse <check.json|dir>... [--url http://localhost:5173]'); return 1; }
    const visionUp = await visionReady(cfg);
    if (cfg.server.vision && !visionUp) console.log('note: vision is configured but the running server has no vision projector (restart when idle: lc stop; lc start); look steps are skipped');
    const lookFn = visionUp ? (img, q) => kit.look(postJson, cfg, img, q) : null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let allOk = true;
    for (const f of files) {
      let check; try { check = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { console.log(`FAIL ${f}: bad JSON: ${e.message}`); allOk = false; continue; }
      const out = path.join(root, '.lc', 'browser', stamp, path.basename(f, '.json'));
      const r = await kit.runBrowserCheck(check, { baseUrl: typeof flag('url') === 'string' ? flag('url') : check.baseUrl, outDir: out, lookFn, repo: root });
      fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(r, null, 2));
      console.log(kit.browserSummary(r));
      allOk = allOk && r.ok;
    }
    return allOk ? 0 : 1;
  }
  // ui-dispatch (qa-ui): UI measurements and image tools; logic in uiqa.mjs / uiaudit.mjs
  if (cmd === 'ui-audit') return (await import('./uiqa.mjs')).uiAuditCli(args, flag, { root: repoRoot(path.resolve(flag('root-dir', process.cwd()))) });
  if (cmd === 'vdiff') return (await import('./uiqa.mjs')).vdiffCli(args, flag);
  if (cmd === 'crop') return (await import('./uiqa.mjs')).cropCli(args, flag);
  if (cmd === 'look') {
    if (!(await visionReady(cfg))) { console.log('vision is off: lc vision on (restarts the server with the vision projector, ~0.9 GB VRAM)'); return 1; }
    const lookImg = (await import('./uiqa.mjs')).prepareLookImage(path.resolve(args[0]), flag); // --crop x,y,w,h [--marks audit.json]: zoomed, labelled crop
    let a; try { a = await kit.look(postJson, cfg, lookImg.file, lookImg.note + (args.slice(1).join(' ') || 'Does this screen look correct and complete?')); } finally { if (lookImg.temp) try { fs.rmSync(lookImg.file, { force: true }); } catch {} }
    console.log(`${a.verdict}: ${a.text}`);
    return a.verdict === 'YES' ? 0 : 1;
  }
  if (cmd === 'vision') {
    const want = args[0] === 'on' ? true : args[0] === 'off' ? false : null;
    if (want === null) { console.log(`vision is ${cfg.server.vision ? 'on' : 'off'}; usage: lc vision on|off`); return 0; }
    if (cfg.locked.includes('server.vision')) { console.log(lockedMsg('server.vision')); return 1; }
    { const u = cfgm.readUser(HOME); cfgm.setKey(u, 'server.vision', want); cfgm.writeUser(u, HOME); }
    const busy = coord.activeSlots(HOME, coordOpts(cfg).maxAgeMs).length;
    if (!(await isUp(cfg))) { console.log(`vision ${want ? 'on' : 'off'}; applies at the next lc start`); return 0; }
    if (busy && !flag('force')) { console.log(`vision ${want ? 'on' : 'off'} saved; ${busy} task(s) are running, so the server was NOT restarted (lc vision ${args[0]} --force, or lc stop; lc start when idle)`); return 0; }
    stopServer(cfg);
    return (await startServer(loadConfig(), false)) ? 0 : 1;
  }
  if (cmd === 'junit') {
    const f = path.resolve(args[0] || '.');
    console.log(kit.junitSummary(junitFrom(f)));
    return 0;
  }
  if (cmd === 'sarif') {
    const all = expandArgs(args).flatMap(f => kit.parseSarif(fs.readFileSync(f, 'utf8')));
    console.log(kit.sarifSummary(all));
    return all.some(r => r.level === 'error') ? 1 : 0;
  }
  if (cmd === 'mock') {
    // Local mock of a remote API: serve routes from a JSON spec and log every request (run it in the background).
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    const spec = JSON.parse(fs.readFileSync(path.resolve(args[0]), 'utf8'));
    if (typeof flag('port') === 'string') spec.port = +flag('port');
    fs.mkdirSync(path.join(root, '.lc', 'mock'), { recursive: true });
    const log = path.join(root, '.lc', 'mock', `${path.basename(args[0], '.json')}.jsonl`);
    const server = await kit.startMock(spec, log);
    console.log(`mock listening on http://127.0.0.1:${server.address().port} (${(spec.routes || []).length} routes); request log: ${path.relative(process.cwd(), log)}`);
    await new Promise(() => {});
  }
  if (cmd === 'changes') {
    // Map (and optionally analyse) everything changed since a git ref, split into groups the local model can digest.
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    const since = typeof flag('since') === 'string' ? flag('since') : 'HEAD';
    const groups = changeGroups(root, since, args, +flag('max-lines', 500));
    if (!groups.length) { console.log(`no changes since ${since}${args.length ? ' in ' + args.join(', ') : ''}`); return 0; }
    for (const [i, g] of groups.entries()) console.log(`group ${String(i + 1).padStart(2, '0')}: +${g.add} -${g.del}  ${g.label}`);
    if (!flag('analyze')) { console.log(`-- ${groups.length} group(s); add --analyze to have the local model report on each`); return 0; }
    const dir = path.join(root, '.lc', 'changes', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
    fs.mkdirSync(dir, { recursive: true });
    const tasks = groups.map((g, i) => {
      const f = path.join(dir, `${String(i + 1).padStart(2, '0')}-group.md`);
      fs.writeFileSync(f, `---\nrole: analyst\nexplore: on\nthink: on\n---\n# Change group ${i + 1} of ${groups.length} (since ${since})\nFiles: ${g.label}\n\n\`\`\`diff\n${g.diff}\n\`\`\`\n`);
      return f;
    });
    const results = await pool(tasks, +flag('jobs', cfg.server.parallel), t => runTask(cfg, t, root, flag('agent')).catch(e => save(paths(t), { task: t, status: 'ERROR', error: String(e.message || e) })));
    const report = [`# Change analysis since ${since} (${groups.length} groups)`, ''];
    const top = [];
    results.forEach((r, i) => {
      const out = fs.existsSync(paths(tasks[i]).out) ? fs.readFileSync(paths(tasks[i]).out, 'utf8').trim() : `(no report: ${r.status} ${r.error || ''})`;
      report.push(`## Group ${i + 1}: ${groups[i].label} (+${groups[i].add} -${groups[i].del})`, out, '');
      for (const l of out.split('\n')) if (/^\s*-\s*\[(high|medium)\]/i.test(l)) top.push(`g${i + 1} ${l.trim().replace(/^-\s*/, '')}`.slice(0, 240));
    });
    const reportFile = path.join(dir, 'REPORT.md');
    fs.writeFileSync(reportFile, report.join('\n'));
    const tok = results.reduce((a, r) => a + (r.tokens || 0), 0);
    console.log(`\nhigh/medium findings (${top.length}):\n  ${top.slice(0, 40).join('\n  ') || 'none'}${top.length > 40 ? `\n  ... ${top.length - 40} more in the report` : ''}`);
    console.log(`full report (summaries, all findings, performance notes): ${path.relative(process.cwd(), reportFile)}\n-- local: ${tok} tokens`);
    return 0;
  }
  if (cmd === 'learn') {
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    const l = await learnWave(cfg, path.resolve(args[0] || '.'), root, flag('agent'), !!flag('force'));
    console.log('memory: ' + l.summary);
    return 0;
  }
  if (cmd === 'library') {
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    const sub = args[0] || 'status';
    const j = o => console.log(JSON.stringify(o, null, 1));
    if (sub === 'status') { const l = lib.loadLib(root, HOME); const cnt = (sh, st) => l.rules.filter(r => r.shelf === sh && r.status === st).length; console.log(`library (memory.version ${lib.memoryVersion(cfg)}): global ${cnt('global', 'active')} active / ${cnt('global', 'retired')} retired; repo ${cnt('repo', 'active')} active / ${cnt('repo', 'retired')} retired; pending ${l.pending.length}; flagged ${l.rules.filter(r => r.status === 'active' && r.flags?.length).length}; episodes applied ${Object.keys(l.applied).length}, imported ${libt.loadEpisodes(root).length}`); return 0; }
    if (sub === 'search') { const l = lib.loadLib(root, HOME); const q = args.slice(1).join(' '); const act = l.active(); const sc = lib.bm25(act.map(r => ({ id: r.id, f: [{ text: r.when, w: 2 }, { text: r.rule, w: 1 }] })), q); const top = act.map(r => [sc.get(r.id) || 0, r]).filter(x => x[0] > 0).sort((a, b) => b[0] - a[0]).slice(0, 8); console.log(top.length ? top.map(([s, r]) => `${r.id} [${r.shelf}] ${s.toFixed(2)} ${r.when} -> ${r.rule}`).join('\n') : 'no matching rules'); return 0; }
    if (sub === 'show') { const l = lib.loadLib(root, HOME); const x = l.get(args[1]) || l.pending.find(p => p.pid === args[1]); console.log(x ? JSON.stringify(x, null, 1) : `no rule or pending item ${args[1]}`); return x ? 0 : 1; }
    if (sub === 'review') { j(await lib.runLibrarian(root, cfg, { home: HOME })); return 0; }
    if (sub === 'organize') { j(await lib.runLibrarian(root, cfg, { home: HOME, organize: true, maxBatches: 1 })); return 0; }
    if (sub === 'learn-imported') {
      // builder over imported episodes (with exchanges, not yet applied), up to 6 in parallel, then one librarian review
      const eps = libt.loadEpisodes(root).filter(x => x.ep.exchanges?.length);
      const n = Math.min(+flag('n', eps.length), eps.length), list = eps.slice(0, n), out = { episodes: n, proposals: 0, skipped: 0, errors: 0 };
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(6, n) }, async () => { for (let x; (x = list[i++]);) { const r = await lib.learnFromEpisode(root, x.file, cfg, { home: HOME, autoReview: false }); if (r.skipped) out.skipped++; else if (r.error) out.errors++; else out.proposals += (r.proposals?.added || 0) + (r.proposals?.mergedPending || 0) + (r.proposals?.mergedActive || 0); } }));
      if (!flag('no-review')) out.review = await lib.runLibrarian(root, cfg, { home: HOME });
      j(out); return 0;
    }
    if (sub === 'import-episodes') { const s = libt.importEpisodes(root, { home: HOME }); delete s.files; j(s); return 0; }
    if (sub === 'migrate') { j(libt.migrateMemory(root, { home: HOME })); return 0; }
    if (sub === 'measure' && flag('synthetic') === undefined) { j(libt.citationMeasure(root, { home: HOME })); return 0; }
    if (sub === 'measure') { j(libt.measureRetrieval(root, { home: HOME, synthetic: flag('synthetic') === undefined ? 2000 : +flag('synthetic') })); return 0; }
    if (sub === 'recall') { j(libt.recallReplay(root, { home: HOME, cut: flag('cut') })); return 0; }
    if (sub === 'audit-builder') { j(await libt.auditBuilder(root, cfg, { home: HOME, n: +flag('n', 30), haiku: !!flag('haiku') })); return 0; }
    console.log('usage: lc library [status | search <text> | show <id> | review | organize | learn-imported [--n N] [--no-review] | import-episodes | migrate | measure [--synthetic N: offline retrieval test; plain = shown/followed/violated per rule and topic] | recall --cut <date> | audit-builder --n 30 [--haiku]]'); return 1;
  }
  if (cmd === 'mem') {
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    const sub = args[0] || 'stats';
    if (sub === 'stats') { const s = mem.stats(root); console.log(`memory: ${s.entries} entries in ${s.files} files; uses ${s.uses}, helpful ${s.helpful}, harmful ${s.harmful} (${mem.MEM_DIR}/INDEX.md)`); return 0; }
    if (sub === 'show') { const f = path.join(mem.memRoot(root), args[1] || 'INDEX.md'); console.log(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : `no ${f}`); return 0; }
    if (sub === 'search') { const r = mem.retrieve(root, { allow: [], text: args.slice(1).join(' ') }, 3000); console.log(r.text || 'no matching entries'); return 0; }
    console.log('usage: lc mem [stats | show <file> | search <words>]'); return 1;
  }
  if (cmd === 'reply') {
    // Continue the worker's conversation with free-form feedback; staged as <wave>/retry/<task>.rN.md.
    const t = path.resolve(args[0]);
    const text = typeof flag('note') === 'string' ? flag('note') : args.slice(1).join(' ').trim();
    const conv = paths(t).conv;
    if (!text) { console.log('usage: lc reply <task.md> "<feedback>" [--run] [--review] [--attempts N] [--agent NAME]'); return 1; }
    if (!fs.existsSync(conv)) { console.log(`no saved conversation for ${path.basename(t)} (run before this version?): use lc fix instead`); return 1; }
    const out = makeReplyTask(t, text);
    if (flag('attempts')) setFrontKey(out, 'attempts', +flag('attempts'));
    console.log(out);
    if (flag('run')) return main(['run', out, ...(typeof flag('agent') === 'string' ? ['--agent', flag('agent')] : []), ...(flag('review') ? ['--review'] : [])]);
    return 0;
  }
  if (cmd === 'recycle') {
    // lc recycle [--force]: restart the model server to give back RAM/VRAM (refused while lc tasks run, unless --force)
    const running = coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries.length;
    if (running && !flag('force')) { console.log(`${running} lc task(s) running: not recycling now (the watcher does it after the wave, or use --force)`); return 1; }
    const before = llamaPrivateGB();
    const ok = await recycleServer(cfg, console.log, `manual (was ${before.toFixed(1)} GB)`);
    return ok ? 0 : 1;
  }
  if (cmd === 'sections') {
    // lc sections [file...]            which big files need labeled sections (default: all code files in the repo)
    // lc sections show <file>          the sections of one file
    // lc sections fix <file...>|--pending   run the sectioner now (the local model inserts #region markers)
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    const o = secOpts(cfg);
    if (args[0] === 'show') { const t = normEol(fs.readFileSync(path.resolve(args[1]), 'utf8')); console.log(sectionList(t) || '(no sections)'); return 0; }
    if (args[0] === 'fix') {
      let rels = args.slice(1).map(f => path.relative(root, path.resolve(f)).replace(/\\/g, '/'));
      const q = secQueuePath(root);
      if (flag('pending')) { try { rels = [...rels, ...JSON.parse(fs.readFileSync(q, 'utf8'))]; } catch {} }
      if (!rels.length) { console.log('nothing to do'); return 0; }
      if (!(await isUp(cfg)) && (cfg.autoStart !== true || !(await startServer(cfg, true)))) { console.log(serverDownMsg(cfg)); return 1; }
      const done = await runSectioner(cfg, root, [...new Set(rels)]);
      if (flag('pending')) { let cur = []; try { cur = JSON.parse(fs.readFileSync(q, 'utf8')); } catch {} fs.writeFileSync(q, JSON.stringify(cur.filter(x => !done.includes(x) && fs.existsSync(path.join(root, x)) && sectionNeeds(normEol(fs.readFileSync(path.join(root, x), 'utf8')), o).need))); }
      return 0;
    }
    const ext = new RegExp(o.exts, 'i');
    const files = args.length ? args.map(f => path.relative(root, path.resolve(f)).replace(/\\/g, '/')) : [...buildFileIndex(root)].filter(f => ext.test(f));
    let any = 0;
    for (const rel of files.sort()) {
      let t; try { t = normEol(fs.readFileSync(path.join(root, rel), 'utf8')); } catch { continue; }
      const n = sectionNeeds(t, o);
      if (n.lines <= o.maxFileLines) continue;
      any++;
      console.log(`${rel}: ${n.lines} lines, ${regionsOf(t).length} sections${n.need ? `  -> needs ${n.need}${n.oversized.length ? ` (${n.oversized.length} oversized: ${n.oversized.slice(0, 4).map(r => `${r.name} ${r.lines}`).join(', ')})` : ''}` : '  ok'}`);
    }
    if (!any) console.log(`no code file over ${o.maxFileLines} lines`);
    return 0;
  }
  if (cmd === 'outline') {
    const f = path.resolve(args[0]);
    const text = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
    console.log(`${path.basename(f)} (${text.split('\n').length} lines)\n` + outlineOf(text).join('\n'));
    return 0;
  }
  if (cmd === 'know') {
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    const f = path.join(root, '.lc', 'KNOWLEDGE.md');
    if (args[0] === 'add') {
      const text = args.slice(1).join(' ').trim();
      if (!text) { console.log('usage: lc know add "<fact>" --agent NAME'); return 1; }
      await coord.withLock(path.join(root, '.lc', 'knowledge.lock'), () => {
        if (!fs.existsSync(f)) fs.writeFileSync(f, '');
        fs.appendFileSync(f, `- ${text} (${flag('agent') || 'main'}, ${new Date().toISOString().slice(0, 10)})\n`);
      });
    }
    console.log(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '(no project knowledge yet; add with: lc know add "<fact>")');
    return 0;
  }
  if (cmd === 'guard') {
    // Claude Code PreToolUse hook for Edit|Write|MultiEdit (reads the hook JSON on stdin).
    // Blocks (exit 2, reason on stderr) a direct edit to a file claimed by a section lead (`lead-*`) when it
    // would take that lead past the glue allowance of hand-written lines in that file. Everything else passes.
    let input = {};
    try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return 0; }
    const ti = input.tool_input || {};
    const file = ti.file_path || ti.path;
    if (!file) return 0;
    const abs = path.resolve(input.cwd || process.cwd(), file);
    let root;
    try { root = repoRoot(fs.existsSync(abs) ? path.dirname(abs) : path.dirname(abs).split(path.sep).reduce((acc, part) => { const n = acc ? path.join(acc, part) : part + path.sep; return fs.existsSync(n) ? n : acc; }, '')); } catch { return 0; }
    const bp = coord.boardPaths(root);
    if (!fs.existsSync(bp.json)) return 0; // repo does not use lc coordination
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    if (rel.startsWith('..')) return 0;
    let board;
    try { board = JSON.parse(fs.readFileSync(bp.json, 'utf8')); } catch { return 0; }
    // Files claimed by SECTION (App.tsx#tax handlers): a direct edit must stay inside one section (it may not cross or
    // change #region/#endregion lines), and whole-file writes are refused, so agents cannot spill into others' sections.
    const secClaims = (board.claims || []).filter(c => c.region && c.file.toLowerCase() === rel.toLowerCase());
    if (secClaims.length && fs.existsSync(abs)) {
      const cur = normEol(fs.readFileSync(abs, 'utf8'));
      const deny = m => { process.stderr.write(`BLOCKED by local-coder: ${rel} is claimed by section (${secClaims.map(c => `${c.agent}: ${c.region}`).join('; ')}). ${m} Use lc board to see who holds which section; edit only inside your own claimed section.\n`); return 2; };
      if (typeof ti.content === 'string' && !Array.isArray(ti.edits) && ti.old_string === undefined) return deny('Whole-file writes are not allowed while sections are claimed; use small edits inside your section.');
      const lines = cur.split('\n');
      for (const e of (Array.isArray(ti.edits) ? ti.edits : [{ old_string: ti.old_string, new_string: ti.new_string }])) {
        const old = normEol(String(e.old_string || ''));
        if (!old) continue;
        const at = cur.indexOf(old);
        if (at < 0) continue; // Edit itself will fail
        const s = cur.slice(0, at).split('\n').length, en = s + old.split('\n').length - 1;
        for (let i = s; i <= en; i++) if (MARKER_LINE.test(lines[i - 1] || '')) return deny(`This edit touches a section marker (line ${i}).`);
        if (/#(end)?region\b/.test(String(e.new_string || ''))) return deny('Edits may not add or change #region/#endregion markers (the sectioner owns them).');
        const inner = l => regionsOf(cur).filter(r => r.start < l && r.end > l).pop()?.name || '';
        if (inner(s) !== inner(en)) return deny(`This edit crosses a section boundary (lines ${s}-${en}).`);
      }
    }
    const owner = (board.claims || []).find(c => coord.overlaps(coord.normClaim(rel), c));
    if (!owner || !/^lead-/i.test(owner.agent)) return 0;
    const glue = cfg.coordination?.handLinesAllowance ?? 15;
    // lines this edit changes
    let add = 0;
    if (Array.isArray(ti.edits)) for (const e of ti.edits) add += coord.lineDelta(e.old_string || '', e.new_string || '').total;
    else if (typeof ti.new_string === 'string') add = coord.lineDelta(ti.old_string || '', ti.new_string).total;
    else if (typeof ti.content === 'string') add = coord.lineDelta(fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '', ti.content).total;
    // hand lines this lead already has in this file
    const row = auditAgent(root, board, owner.agent).rows.find(r => r.rel === rel);
    const already = row && !row.shared ? row.hand : 0; // shared files: judge this edit alone
    if (already + add <= glue) return 0;
    process.stderr.write(
      `BLOCKED by local-coder: ${rel} belongs to ${owner.agent}, and this direct edit would make ~${already + add} hand-written lines in it ` +
      `(allowance ${glue} lines of glue). Implementation code must go through the local model: write an lc task for it ` +
      `(allow: ${rel}), run \`lc run <wave> --agent ${owner.agent}\`, read the diff, then \`lc apply --agent ${owner.agent}\`. ` +
      `Only imports, one-line wiring, renames and constants may be hand-written, or a piece whose lc task failed twice ` +
      `(then ask the architect to raise coordination.handLinesAllowance or release the claim).\n`);
    return 2;
  }
  if (cmd === 'chats') {
    // Central archive of local task chats: lc chats [repo[/agent[/session...]]] | lc chats show <file> [--full] | lc chats import | lc chats prune
    const dir = arch.archiveDir(HOME, cfg);
    const sub = args[0];
    if (sub === 'import') { const root = repoRoot(path.resolve(flag('root', process.cwd()))); console.log(`archived ${arch.importRepo(HOME, cfg, root)} task(s) of ${root} into ${dir}`); return 0; }
    if (sub === 'prune') { const d = arch.maybeEnforceCap(dir, cfg, true); console.log(d.length ? 'deleted ' + d.join(', ') : 'under the cap, nothing deleted'); return 0; }
    if (sub === 'show') {
      const f = path.isAbsolute(args[1] || '') ? args[1] : path.join(dir, args[1] || '');
      if (!fs.existsSync(f)) { process.stderr.write(`lc chats show: no such archive file ${f}
`); return 2; }
      console.log(arch.renderChat(arch.readArchive(f), !!flag('full'))); return 0;
    }
    if (!sub) {
      const st = arch.repoStats(dir).sort((a, b) => b.newest - a.newest);
      const tot = st.reduce((a, r) => a + r.bytes, 0);
      console.log(`${dir}  total ${(tot / 1048576).toFixed(1)} MB of ${cfg.chatArchive?.capGB ?? 50} GB cap`);
      for (const r of st) console.log(`  ${r.repo.padEnd(40)} ${(r.bytes / 1048576).toFixed(1).padStart(8)} MB  updated ${new Date(r.newest).toISOString().slice(0, 16)}`);
      return 0;
    }
    const d = path.join(dir, sub);
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) { process.stderr.write(`lc chats: no folder ${d}
`); return 2; }
    for (const e of fs.readdirSync(d, { withFileTypes: true })) console.log(`  ${e.name}${e.isDirectory() ? '/' : ''}`);
    return 0;
  }
  if (cmd === 'improve' || cmd === 'lessons') {
    const im = await import('./improve.mjs');
    return cmd === 'improve' ? im.main(process.argv.slice(process.argv.indexOf(cmd) + 1), { home: HOME, cfg: loadConfig() }) : im.lessonsCmd(process.argv.slice(process.argv.indexOf(cmd) + 1), { home: HOME, cfg: loadConfig(), root: process.cwd() });
  }
  if (cmd === 'chatlog') {
    const { digest, findTranscript } = await import('./chatlog.mjs');
    const id = args[0];
    const f = id && findTranscript(id);
    if (!f) { process.stderr.write(`lc chatlog: transcript not found for "${id || ''}" (agent id or .jsonl path)\n`); return 2; }
    const d = digest(f);
    const out = flag('out', '');
    if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, d.text); process.stdout.write(`${out}: ${d.text.length} chars\n${d.text.split('\n').slice(0, 6).join('\n')}\n`); }
    else process.stdout.write(d.text + '\n');
    return 0;
  }
  if (cmd === 'audit') {
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    const opts = coordOpts(cfg);
    const warnShare = cfg.coordination?.handShareWarn ?? 0.25, glue = cfg.coordination?.handLinesAllowance ?? 15, idleMin = cfg.coordination?.noTaskWarnMin ?? 5;
    const board = await coord.updateBoard(root, HOME, opts, b => b);
    const agents = typeof flag('agent') === 'string' ? [flag('agent')] : [...new Set([...(board.claims || []).map(c => c.agent), ...Object.keys(board.ledger || {})])].sort();
    let warn = false;
    const out = [];
    try { const mon = await import('./monitor.mjs'), al = mon.openAlerts(HOME); if (al.length) { out.push(`MONITOR: ${al.length} open alert(s) (lc monitor ack <id> when handled)`); for (const a of al) out.push(mon.formatAlert(a)); out.push(''); } } catch {}
    for (const a of agents) {
      const r = auditAgent(root, board, a);
      const flags = [];
      if (r.run === 0 && r.minutesSinceClaim >= idleMin) flags.push(`NO LOCAL TASKS ${r.minutesSinceClaim} min after claiming`);
      if (r.handLines > glue && r.handShare > warnShare) flags.push(`HAND-WRITTEN ${Math.round(r.handShare * 100)}% (> ${Math.round(warnShare * 100)}%)`);
      flags.push(...r.warnings);
      if (flags.length) warn = true;
      out.push({ ...r, warnings: flags });
      if (!flag('json')) {
        console.log(`${a}: lc tasks run ${r.run}, applied ${r.applied} | lines via local model ~${r.lcLines} | claude triage patches ~${r.claudePatchLines || 0} | hand-written ~${r.handLines} (${Math.round(r.handShare * 100)}%)${flags.length ? '  !! ' + flags.join('; ') : ''}`);
        for (const row of r.rows.filter(x => x.hand > 0)) console.log(`    hand: ${row.rel} ~${row.hand} lines`);
        for (const row of r.rows.filter(x => x.shared && x.unattributed > 0)) console.log(`    shared file ${row.rel}: ~${row.unattributed} changed lines not from any lc task (any agent; not counted in the share)`);
      }
    }
    if (flag('json')) console.log(JSON.stringify(out, null, 2));
    if (!agents.length) console.log('no agents on this workboard');
    return warn ? 5 : 0;
  }
  if (cmd === 'stats' && flag('draft')) return dledger.draftCli({ home: HOME, flag, parse: parseTask });
  if (cmd === 'stats') return lcstats.statsCli({ home: HOME, flag, cap: coordOpts(cfg).cap });
  if (cmd === 'load') {
    const l = coord.loadSummary(HOME, coordOpts(cfg));
    const hl = healthLine();
    console.log(flag('json') ? JSON.stringify({ ...l, health: hl }) : l.text + (hl ? '\n' + hl : ''));
    return 0;
  }
  // lc wait <wave...> [--settle] [--idle] [--steering [file]] [--any]: ONE blocking command that exits only when the
  // awaited final condition holds (or after a built-in 1800 s cap), printing a SHORT result so the caller needs no digest call.
  if (cmd === 'wait' && (args.length !== 1 || (fs.existsSync(path.resolve(args[0])) && fs.statSync(path.resolve(args[0])).isFile() && /.md$/i.test(args[0])) || flag('settle') || flag('idle') || flag('steering') || flag('any') || flag('max') || !fs.existsSync(path.join(fs.existsSync(path.resolve(args[0])) && fs.statSync(path.resolve(args[0])).isDirectory() ? path.resolve(args[0]) : path.dirname(path.resolve(args[0])), '.lc-run.json')))) {
    const repo = repoRoot(path.resolve(flag('root', process.cwd())));
    const plain = args.length === 1 && !flag('settle') && !flag('idle') && !flag('steering') && !flag('any');
    const limit = +(flag('max') || flag('timeout') || 1800) * 1000, t0 = Date.now(), anyMode = !!flag('any');
    // A bare wave name ("w1") that is not a folder here resolves to the ONE matching .lc/<job>/<name>; before this, a
    // missing name fell back to its parent folder (the repo root, whose README etc. looked like never-started tasks)
    // and the wait sat out its whole timeout.
    const waveArg = a => {
      const t = path.resolve(a);
      if (fs.existsSync(t)) return { dir: t };
      const lcd = path.join(repo, '.lc');
      let hits = [];
      if (!/[\/]/.test(a)) { try { hits = fs.readdirSync(lcd).map(d => path.join(lcd, d, a)).filter(x => fs.existsSync(x) && fs.statSync(x).isDirectory()); } catch {} }
      if (hits.length > 1) { const rr = v5.resolveWaveName(a, { cwd: process.cwd(), repo, session: typeof flag('session') === 'string' && flag('session') ? flag('session') : process.env.LC_SESSION || '' }); if (rr.path && fs.existsSync(rr.path) && hits.map(h => path.resolve(h)).includes(path.resolve(rr.path))) return { dir: rr.path }; }
      if (hits.length === 1) return { dir: hits[0] };
      const rel = x => path.relative(process.cwd(), x).split(path.sep).join('/');
      return { err: hits.length ? `WAIT ERROR: wave name "${a}" is ambiguous (in ${hits.length} sessions); use the full path: ${hits.map(x => 'lc wait ' + rel(x) + ' --settle').join('  or  ')}  (or run from inside .lc/<session>/ or pass --session <name>)` : `WAIT ERROR: no wave folder "${a}" (looked in ${rel(t) || '.'} and .lc/*/${a}); pass the wave folder path, e.g. lc wait .lc/<job>/${a} --settle` };
    };
    for (const a of args) { const r = waveArg(a); if (r.err) { console.log(r.err); return 1; } }
    const waves = args.map(a => { const target = waveArg(a).dir; const only = fs.existsSync(target) && fs.statSync(target).isFile() ? target : null; const dir = fs.existsSync(target) && fs.statSync(target).isDirectory() ? target : path.dirname(target); return { dir, only, name: only ? path.basename(only, '.md') : path.basename(dir), marker: path.join(dir, '.lc-run.json'), done: false, line: '' }; });
    for (const w of waves.filter(x => !x.only)) if (!fs.existsSync(w.dir) || !ws.waveTasks(w.dir).top.length) { console.log(`WAIT ERROR: no task files in ${w.dir}`); return 1; }
    for (const w of waves.filter(x => !x.only)) {
      const st0 = ws.waveState(w.dir, { entries: coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries, repo });
      const anySub = ws.waveTasks(w.dir).sub.some(f => fs.existsSync(f.replace(/\.md$/i, '.result.json')));
      if (st0.why === 'not started' && !st0.detached && !st0.finished && !st0.running && !st0.queued && !anySub) { console.log('WAIT ERROR: wave not started; run it with lc run ' + path.relative(process.cwd(), w.dir).split(path.sep).join('/') + ' --settle'); return 1; }
    }
    const agentScope = typeof flag('agent') === 'string' ? flag('agent') : '';
    let steerFile = typeof flag('steering') === 'string' ? path.resolve(flag('steering')) : '';
    if (flag('steering') && !steerFile) { const lcd = path.join(repo, '.lc'); try { for (const d of fs.readdirSync(lcd)) { const f = path.join(lcd, d, 'STEERING.md'); if (fs.existsSync(f) && (!steerFile || fs.statSync(f).mtimeMs > fs.statSync(steerFile).mtimeMs)) steerFile = f; } } catch {} }
    const steerAt = () => { try { return fs.statSync(steerFile).mtimeMs; } catch { return 0; } };
    const steer0 = steerAt();
    let idleSince = 0;
    const compact = (text, head) => { const L = String(text).split('\n'); const i = L.findIndex(l => /^FOR YOU/.test(l)); return [head || L[0], ...(i >= 0 ? L.slice(i) : [])].filter(Boolean).join(' | ').replace(/\s+/g, ' '); };
    const cnt = w => { const c = {}; for (const t of ws.waveTasks(w.dir).top) { try { const r = JSON.parse(fs.readFileSync(paths(t).result, 'utf8')); const st = ws.effStatus(r); c[st] = (c[st] || 0) + 1; } catch { c.MISSING = (c.MISSING || 0) + 1; } } return Object.entries(c).map(([k, v]) => `${v} ${k}`).join(' '); };
    const settledOf = w => { try { return JSON.parse(fs.readFileSync(w.marker, 'utf8')); } catch { return null; } };
        for (;;) {
      const conds = [];
      for (const w of waves) {
        if (!w.done && w.only) {
          // a single task file: wait for just that task's result (before, the whole wave dir was awaited)
          let r = null; try { r = JSON.parse(fs.readFileSync(paths(w.only).result, 'utf8')); } catch {}
          if (r) { w.done = true; w.line = `${w.name}: ${ws.effStatus(r) || 'done'}`; } else w.line = `${w.name}: waiting for this task's result`;
        } else if (!w.done) {
          const st = ws.waveState(w.dir, { entries: coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries, repo, settle: !!flag('settle'), needsTriage: lv2.needsTriage });
          if (st.died) { w.done = true; w.line = `${w.name}: RUNNER DIED at ${st.finished}/${st.total} (log ${path.join(w.dir, '.lc-run.log')})`; }
          else if (st.done) {
            let sum = '';
            const m = settledOf(w);
            if (flag('settle') && !(m && m.settled)) { try { sum = compact(await settleWave(cfg, w.dir, flag('agent'))); } catch (e) { sum = 'settle failed: ' + e.message; } if (m) fs.writeFileSync(w.marker, JSON.stringify({ ...m, settled: true, settleLine: sum }, null, 2)); }
            else if (m?.settleLine) sum = m.settleLine;
            w.done = true; w.line = `${w.name}: ${cnt(w) || "no tasks"}${sum ? ' | ' + sum : ''}`;
          } else w.line = `${w.name}: ${st.finished}/${st.total} done, ${st.why}`;
        }
        conds.push(w.done);
      }
      if (flag('idle')) { const l = ws.idleState(coord.queueState(HOME, coordOpts(cfg).maxAgeMs).entries, agentScope); if (l.idle) idleSince ||= Date.now(); else idleSince = 0; conds.push(!!idleSince && Date.now() - idleSince >= 30000); }
      const steered = !!steerFile && steerAt() > steer0;
      const met = steered || (conds.length ? (anyMode ? conds.some(Boolean) : conds.every(Boolean)) : false);
      if (met) { const hl = healthLine(); console.log(`WAIT DONE${steered ? ' (STEERING.md changed: re-read it)' : ''}: ${waves.map(w => w.line).join(' ; ')}${hl ? '\n' + hl + ' (tell the architect in your report)' : ''}`); return 0; }
      if (Date.now() - t0 > limit) { const hl = healthLine(); console.log(`WAIT TIMEOUT after ${Math.round((Date.now() - t0) / 1000)}s: ${waves.map(w => w.line).join(' ; ')} | ${coord.loadSummary(HOME, coordOpts(cfg)).text}${hl ? '\n' + hl : ''}`); return 4; }
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  if (cmd === 'wait') {
    const target = path.resolve(args[0] || '.');
    const dir = fs.existsSync(target) && fs.statSync(target).isDirectory() ? target : path.dirname(target);
    const markerFile = path.join(dir, '.lc-run.json');
    if (!fs.existsSync(markerFile)) { console.log(`no background run found in ${dir}`); return 1; }
    const limit = +flag('timeout', 1800) * 1000, t0 = Date.now();
    const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
    for (;;) {
      const m = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      if (m.done) { console.log(m.summary); return m.code; }
      const finished = m.tasks.filter(t => { try { return fs.statSync(paths(t).result).mtimeMs >= Date.parse(m.started); } catch { return false; } });
      if (!alive(m.pid)) {
        console.log(`background runner (pid ${m.pid}) stopped before finishing; ${finished.length}/${m.tasks.length} done. Log: ${path.join(dir, '.lc-run.log')}`);
        for (const t of finished) console.log(line(JSON.parse(fs.readFileSync(paths(t).result, 'utf8'))));
        return 1;
      }
      if (Date.now() - t0 > limit) {
        console.log(`STILL RUNNING: ${finished.length}/${m.tasks.length} done. ${coord.loadSummary(HOME, coordOpts(cfg)).text}`);
        for (const t of finished) console.log(line(JSON.parse(fs.readFileSync(paths(t).result, 'utf8'))));
        console.log(`call \`lc wait ${path.relative(process.cwd(), dir) || '.'}\` again (finished diffs can already be reviewed with lc show)`);
        return 4;
      }
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  if (cmd === 'tier') {
    const { activeTier, tierReadLine } = await import('./tier.mjs'); const t = activeTier(cfg, cfgm.readCatalog(HOME));
    console.log(`capability: ${t.tier} (${t.from})\n${tierReadLine(t.tier)}\nmeasure a running model: lc model measure [--model id] [--force] [--no-judge] [--judge sonnet|haiku|opus]`); return 0;
  }
  if (cmd === 'model' && args[0] === 'measure') { const { measure } = await import('./modelcap.mjs'); return measure({ home: HOME, cfg, flags, node: process.execPath }); }
  if (cmd === 'claim' || cmd === 'release' || cmd === 'board') {
    const root = repoRoot(path.resolve(flag('root', process.cwd())));
    ensureLcDir(root);
    const agent = flag('agent') || process.env.LC_AGENT || 'main';
    const opts = coordOpts(cfg);
    if (cmd === 'claim') {
      if (!args.length) { console.log('usage: lc claim <file | folder/ | file#region>... --agent NAME [--note "what"]'); return 1; }
      const note = typeof flag('note') === 'string' ? flag('note') : '';
      const r = await coord.updateBoard(root, HOME, opts, b => coord.claimIn(b, agent, args, note));
      if (!r.ok) { console.log('REFUSED (nothing claimed):\n  ! ' + r.conflicts.join('\n  ! ')); return 3; }
      snapshotClaims(root, agent, args);
      console.log(`${agent} now holds: ${args.join(', ')}`);
    } else if (cmd === 'release') {
      let relAudit = null; // draft ledger (brief 304): audit BEFORE the ledger/baseline are deleted below
      if (flag('all')) { try { relAudit = auditAgent(root, await coord.updateBoard(root, HOME, opts, b => b), agent); } catch {} }
      const n = await coord.updateBoard(root, HOME, opts, b => {
        const k = coord.releaseIn(b, agent, flag('all') ? null : args);
        if (flag('all') && b.ledger) delete b.ledger[agent];
        return k;
      });
      if (flag('all')) dledger.recordRelease(HOME, root, agent, relAudit, parseTask);
      if (flag('all')) fs.rmSync(coord.baselineDir(root, agent), { recursive: true, force: true });
      console.log(`${agent} released ${n} claim(s)`);
    } else {
      await coord.updateBoard(root, HOME, opts, () => {});
    }
    if (!flag('quiet')) console.log(fs.readFileSync(coord.boardPaths(root).md, 'utf8'));
    return 0;
  }
  if (cmd === 'status') {
    for (const t of expandArgs(args)) {
      const p = paths(t);
      if (!fs.existsSync(p.result)) { console.log(`${path.basename(t).padEnd(28)}  (not run)`); continue; }
      const r = JSON.parse(fs.readFileSync(p.result, 'utf8'));
      console.log(line(r) + (r.applied ? '  [applied]' : ''));
    }
    return 0;
  }
  if (cmd === 'new') {
    const [dir, name, role = 'coder'] = args;
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name.endsWith('.md') ? name : name + '.md');
    fs.writeFileSync(f, `---\nrole: ${role}\nallow: \n---\n# Task\n\n## Goal\n\n## Exact requirements\n\n## Context\n@include path/to/file.ts:1-40\n\n## Done when\n`);
    console.log(f);
    return 0;
  }
  console.log(USAGE);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(e); process.exit(1); });
}
