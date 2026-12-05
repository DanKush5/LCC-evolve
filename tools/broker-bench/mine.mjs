// Replay-set miner for the context broker (CONTEXT-BROKER.md section 6). Reads Claude transcripts READ-ONLY and writes
// state/broker-bench/episodes.json. Stores only: repo paths, token sets (identifiers/paths), request text (clipped, scrubbed).
// Usage: node tools/broker-bench/mine.mjs [--project <dir>] [--since 2026-11-20] [--repo <repoRoot>] [--out F]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME } from '../../bin/config.mjs';

const argv = process.argv.slice(2);
const flag = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };

export const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p.text ?? (typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? textOf(p.content) : '')).join(' ') : '';
const scrub = s => String(s).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>').replace(/\b(?:sk|ghp|AKIA)[-_A-Za-z0-9]{16,}\b/g, '<key>').replace(/C:\\Users\\[^\\\s]+/gi, 'C:\\Users\\<u>');
export const tokensOf = s => {
  const out = new Set();
  for (const m of String(s).matchAll(/[A-Za-z_][A-Za-z0-9_]{5,}/g)) {
    const t = m[0];
    if (/[a-z][A-Z]/.test(t) || t.includes('_') || /\d/.test(t) || t.length >= 10) out.add(t);
  }
  for (const m of String(s).matchAll(/[\w./-]+\.(?:tsx?|mjs|md|json|js)\b/g)) out.add(m[0].replace(/^\.\//, ''));
  return out;
};
export const ROOTS = { ch: process.env.BENCH_REPO || process.cwd(), lc: process.env.LC_HOME || process.cwd() }; // set BENCH_REPO / LC_HOME
const normPath = p => {
  let q = String(p || '').replace(/\\/g, '/');
  for (const r of Object.values(ROOTS)) if (q.toLowerCase().startsWith(r.toLowerCase() + '/')) q = q.slice(r.length + 1);
  return q;
};
const repoKeyOf = s => /local-coder/i.test(s) ? 'lc' : 'ch';
const stripCd = c => c.replace(/^\s*cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*/, '');
const BASH_LOOKUP = /^\s*(?:rg|grep|git\s+grep|sed\s+-n|cat|head|tail|ls|wc|lc\s+(?:where|ask|outline)|awk)\b/;
export function classifyCall(name, input, laterEdited, repo) {
  if (name === 'Grep' || name === 'Glob') return 'lookup';
  if (name === 'Read') { const p = normPath(input.file_path); return laterEdited.has(p) ? 'neutral' : 'lookup'; }
  if (name === 'Bash') { const c = stripCd(String(input.command || '')); return BASH_LOOKUP.test(c) && !/>\s*[\w.\/]/.test(c.replace(/2>&1|2>\/dev\/null/g, '')) ? 'lookup' : 'other'; }
  return 'other';
}

export function mineFile(file, repo, since) {
  const rows = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch {} }
  const results = new Map();
  for (const r of rows) if (r.type === 'user' && Array.isArray(r.message?.content))
    for (const p of r.message.content) if (p.type === 'tool_result') results.set(p.tool_use_id, textOf(p.content));
  const msgs = rows.filter(r => r.type === 'assistant' && Array.isArray(r.message?.content));
  if (!msgs.length || (msgs[0].timestamp || '') < since) return [];
  const calls = [];
  msgs.forEach((m, mi) => { for (const p of m.message.content) if (p.type === 'tool_use') calls.push({ id: p.id, name: p.name, input: p.input || {}, mi }); });
  const edited = new Set(); const editAt = [];
  for (const c of calls) if (c.name === 'Edit' || c.name === 'Write' || c.name === 'MultiEdit') { const p = normPath(c.input.file_path); edited.add(p); editAt.push({ p, mi: c.mi, rk: repoKeyOf(String(c.input.file_path)) }); }
  const textsBefore = mi => {
    for (let k = mi; k >= Math.max(0, mi - 3); k--) { const t = msgs[k].message.content.filter(p => p.type === 'text').map(p => p.text).join(' ').trim(); if (t.length >= 25) return { t, src: 'agent-text' }; }
    return null;
  };
  const usage = (from, to) => { let s = ''; for (let k = from; k <= Math.min(msgs.length - 1, to); k++) for (const p of msgs[k].message.content) { if (p.type === 'text') s += ' ' + p.text; else if (p.type === 'tool_use') s += ' ' + JSON.stringify(p.input); } return s; };
  const eps = []; let run = [];
  const flush = () => {
    if (run.length >= 2) {
      const first = run[0], last = run[run.length - 1];
      const req = textsBefore(first.mi);
      if (req) {
        const resText = run.map(c => results.get(c.id) || '').join('\n');
        const cmdText = run.map(c => JSON.stringify(c.input)).join(' ');
        const later = tokensOf(usage(last.mi + 1, last.mi + 8));
        const resTok = tokensOf(resText), reqTok = tokensOf(req.t + ' ' + cmdText);
        const facts = [...later].filter(t => resTok.has(t) && !reqTok.has(t));
        const near = editAt.filter(e => e.mi > last.mi && e.mi <= last.mi + 10);
        const mention = /local-coder/i.test(run.map(c => JSON.stringify(c.input)).join(' ')) || (near.length && near.every(e => e.rk === 'lc'));
        const rps = [...new Set([...resText.matchAll(/[\w.\/-]+\.(?:tsx?|mjs|md|json)\b/g)].map(m => normPath(m[0])))].slice(0, 40);
        const have = k => rps.filter(p => fs.existsSync(path.join(ROOTS[k], p))).length;
        const rk = mention ? 'lc' : have('lc') > have('ch') ? 'lc' : 'ch';
        const query = scrub(run.slice(0, 3).map(c => c.name === 'Bash' ? stripCd(String(c.input.command || '')) : c.name === 'Read' ? 'read ' + normPath(c.input.file_path) : JSON.stringify(c.input)).join(' ; ')).slice(0, 400);
        const targets = [...new Set(near.filter(e => e.rk === rk).map(e => e.p))];
        const resPaths = [...resText.matchAll(/(?:^|\s)([\w./-]+\.(?:tsx?|mjs|md|json))(?::\d+)?/gm)].map(m => m[1]);
        const mdShare = resPaths.length ? resPaths.filter(p => p.endsWith('.md')).length / resPaths.length : 0;
        const bigRead = run.some(c => c.name === 'Read' && (results.get(c.id) || '').length > 12000);
        const kind = bigRead ? 'bigfile' : mdShare >= 0.6 || run.every(c => c.name === 'Read' && /\.md$/.test(c.input.file_path || '')) ? 'doc' : 'code';
        if (facts.length >= 3) eps.push({
          id: crypto.createHash('sha1').update(file + first.id).digest('hex').slice(0, 10), kind, repo: rk, query, requestSrc: req.src,
          request: scrub(req.t).slice(0, 500), lookups: run.length, resultTokens: Math.round(resText.length / 4),
          facts: facts.slice(0, 60), editTargets: targets, readPaths: [...new Set(run.filter(c => c.name === 'Read').map(c => normPath(c.input.file_path)))],
        });
      }
    }
    run = [];
  };
  for (const c of calls) { const k = classifyCall(c.name, c.input, edited, repo); if (k === 'lookup') run.push(c); else if (k === 'other') flush(); }
  flush();
  return eps;
}

export function split(eps, nDev = 20, nTest = 40) {
  const h = e => parseInt(crypto.createHash('sha1').update('split' + e.id).digest('hex').slice(0, 8), 16);
  const kinds = ['code', 'doc', 'bigfile'], by = Object.fromEntries(kinds.map(k => [k, eps.filter(e => e.kind === k).sort((a, b) => h(a) - h(b))]));
  const quota = { code: [0.55, 0.7], doc: [0.3, 0.3], bigfile: [0.15, 0] }; // test/dev share per kind
  const take = (n, which) => { const out = []; for (const k of kinds) { const q = Math.round(n * (which === 'test' ? quota[k][0] : quota[k][1])); out.push(...by[k].splice(0, Math.min(q, by[k].length))); } return out; };
  const dev = take(nDev, 'dev'), test = take(nTest, 'test');
  const rest = kinds.flatMap(k => by[k]).sort((a, b) => h(a) - h(b));
  while (test.length < nTest && rest.length) test.push(rest.shift());
  while (dev.length < nDev && rest.length) dev.push(rest.shift());
  return { dev, test };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = flag('repo', process.cwd());
  const proj = flag('project', path.join(os.homedir(), '.claude', 'projects', 'PROJECT-DIR')); // pass --project <claude projects dir>
  const since = flag('since', '2026-11-20');
  const files = [];
  for (const f of fs.readdirSync(proj)) {
    const p = path.join(proj, f);
    if (f.endsWith('.jsonl')) files.push(p);
    else if (fs.existsSync(path.join(p, 'subagents'))) for (const s of fs.readdirSync(path.join(p, 'subagents'))) if (s.endsWith('.jsonl')) files.push(path.join(p, 'subagents', s));
  }
  let all = [];
  for (const f of files) { try { all.push(...mineFile(f, repo, since)); } catch (e) { console.error('skip', path.basename(f), e.message); } }
  const seen = new Set();
  all = all.filter(e => { const k = e.request.slice(0, 80); if (seen.has(k)) return false; seen.add(k); return true; })
    .map(e => ({ ...e, editTargets: e.editTargets.filter(p => fs.existsSync(path.join(ROOTS[e.repo], p))) }));
  const { dev, test } = split(all);
  const out = flag('out', path.join(HOME, 'state', 'broker-bench', 'episodes.json'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ roots: ROOTS, since, mined: all.length, files: files.length, dev, test }, null, 1));
  const cnt = a => a.reduce((o, e) => (o[e.kind] = (o[e.kind] || 0) + 1, o), {});
  console.log(`files ${files.length}, episodes ${all.length} (${JSON.stringify(cnt(all))}); dev ${dev.length} ${JSON.stringify(cnt(dev))}; test ${test.length} ${JSON.stringify(cnt(test))} -> ${out}`);
}
