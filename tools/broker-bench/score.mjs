// Offline replay + scorer for the context broker (CONTEXT-BROKER.md section 6, Phase A).
// Usage: node tools/broker-bench/score.mjs [--set test|dev] [--limit N] [--no-model] [--tag name] [--episodes F] [--out F]
// Replays each mined episode request through bin/broker.mjs (cwd = the episode repo) and scores against the episode's needed
// facts (tokens the agent really used later, still present in the repo now), edit-target pointers, size, anchors and latency.
// Needs the local server up unless --no-model. Writes state/broker-bench/<tag>-<set>.json and prints the summary.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as cfgm from '../../bin/config.mjs';
import { brief } from '../../bin/broker.mjs';

const argv = process.argv.slice(2);
const flag = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : (i >= 0 ? true : d); };
const HOME = cfgm.HOME;
const epFile = flag('episodes', path.join(HOME, 'state', 'broker-bench', 'episodes.json'));
const E = JSON.parse(fs.readFileSync(epFile, 'utf8'));
const set = flag('set', 'test'), tag = flag('tag', 'run'), noModel = !!flag('no-model');
let eps = E[set].slice(0, +flag('limit', 999));
const ROOTS = E.roots; const ctxs = {};
const ctxOf = rk => ctxs[rk] ||= (() => { const root = ROOTS[rk], gitIn = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8' }).stdout.trim() === 'true';
  const vocab = new Set(spawnSync('git', ['grep', ...(gitIn ? [] : ['--no-index']), '-h', '-I', '-o', '-E', '[A-Za-z_][A-Za-z0-9_]{5,}', '--', ...(gitIn ? [] : ['bin', 'prompts', 'test', 'skill', 'tools', 'config', 'docs', '*.md'])], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 29 }).stdout.split(String.fromCharCode(10)));
  return { root, vocab }; })();

const cfg = cfgm.resolveConfig({ home: HOME });
const keyFile = path.resolve(HOME, cfg.apiKeyFile);
cfg.apiKey = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '';
cfg.baseUrl = `http://${cfg.server.host}:${cfg.server.port}`;

const factLive = (f, c) => /\.(tsx?|mjs|md|json|js)$/.test(f) ? fs.existsSync(path.join(c.root, f)) || c.vocab.has(f.replace(/^.*\//, '').replace(/\.\w+$/, '')) : c.vocab.has(f);
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };

function anchorsInvalid(text, root) {
  let bad = 0, all = 0;
  text = text.split('\n').filter(l => !/^\d+\| /.test(l) && !/^\s+(?:at|\/\/)/.test(l)).join('\n'); // excerpt bodies are verbatim source, not broker anchors
  for (const m of text.matchAll(/(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|mjs|md|json|js|css)):(\d+)(?:-(\d+))?/g)) {
    all++;
    try { const n = fs.readFileSync(path.join(root, m[1]), 'utf8').split('\n').length; if (+m[2] > n || (m[3] && +m[3] > n)) bad++; } catch { bad++; }
  }
  return { bad, all };
}

// request TYPE x DIFFICULTY cells (owner decision 2026-12-03). Derived from the mined episode, not hand-labelled.
const typeOf = e => /\b(usages?|references?|callers?|every|all places|where .* used)\b/i.test(e.query + ' ' + e.request) && e.lookups >= 3 ? 'find-usages'
  : e.kind === 'bigfile' ? 'summarize-large' : e.kind === 'doc' ? 'doc-lookup' : e.editTargets.length ? 'pre-edit' : e.lookups >= 5 || new Set(e.facts.filter(f => /\//.test(f))).size >= 3 ? 'cross-file' : 'locate-explain';
const diffOf = e => e.lookups <= 2 && e.resultTokens < 1500 ? 'easy' : e.lookups >= 5 || e.resultTokens > 5000 ? 'hard' : 'medium';
const rows = [];
for (const e of eps) {
  const c = ctxOf(e.repo), root = c.root, facts = e.facts.filter(f => factLive(f, c));
  const targets = e.editTargets;
  let r, err = '';
  try { r = await brief({ root, request: flag('variant', 'text') === 'query' ? `${e.request.slice(0, 200)} Need: ${e.query}` : e.request, budget: 1500, docs: e.kind === 'doc', timeoutS: 120, cfg, noModel }); } catch (x) { err = String(x.message || x); }
  if (!r) { rows.push({ id: e.id, kind: e.kind, err }); console.log(e.id, e.kind, 'ERROR', err); continue; }
  const text = r.text;
  const hit = facts.filter(f => text.includes(f)).length;
  // selection quality apart from packing: fact present anywhere in a file the brief pointed at
  const shownText = [...new Set(r.shown.map(i => i.c.file))].map(f => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } }).join('\n');
  const inFile = facts.filter(f => shownText.includes(f)).length;
  const tHit = targets.filter(t => text.includes(t)).length;
  const an = anchorsInvalid(text, root);
  const type = typeOf(e), diff = diffOf(e);
  const row = { id: e.id, kind: e.kind, type, diff, facts: facts.length, factHit: hit, factInFile: inFile, targets: targets.length, targetHit: tHit, origTok: e.resultTokens, tok: r.stats.tokens, lookups: e.lookups,
    sec: r.stats.seconds, slotSec: r.stats.slotSec, calls: r.stats.modelCalls, dropped: r.stats.anchors ? r.stats.invalid : 0, anchors: r.stats.anchors, outBad: an.bad, outAnchors: an.all, note: r.stats.note, files: r.shown.map(i => i.c.file) };
  rows.push(row);
  console.log(`${e.id} ${e.kind.padEnd(7)} facts ${hit}/${facts.length} targets ${tHit}/${targets.length} tok ${row.tok}/${row.origTok} ${row.sec.toFixed(1)}s ${row.note ? '[' + row.note + ']' : ''}`);
}
const ok = rows.filter(r => !r.err);
const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
const withF = ok.filter(r => r.facts > 0), withT = ok.filter(r => r.targets > 0);
const sumary = {
  tag, set, episodes: rows.length, errors: rows.length - ok.length, noModel,
  factRecallMicro: sum(withF, r => r.factHit) / Math.max(1, sum(withF, r => r.facts)),
  factInFileRecall: sum(withF, r => r.factInFile) / Math.max(1, sum(withF, r => r.facts)),
  factRecallMacro: sum(withF, r => r.factHit / r.facts) / Math.max(1, withF.length),
  pointerRecallMicro: sum(withT, r => r.targetHit) / Math.max(1, sum(withT, r => r.targets)), pointerEpisodes: withT.length,
  tokensRatio: sum(ok, r => r.tok) / Math.max(1, sum(ok, r => r.origTok)), tokensRatioMedian: pct(ok.map(r => r.tok / Math.max(1, r.origTok)), 0.5),
  lookupsReplaced: sum(ok, r => Math.max(0, r.lookups - 1)),
  invalidAnchorsOut: sum(ok, r => r.outBad) / Math.max(1, sum(ok, r => r.outAnchors)), droppedAnchors: sum(ok, r => r.dropped), summaryAnchors: sum(ok, r => r.anchors),
  latencyP50: pct(ok.map(r => r.sec), 0.5), latencyP90: pct(ok.map(r => r.sec), 0.9), slotSecTotal: sum(ok, r => r.slotSec), fallbacks: ok.filter(r => r.note).length,
  cells: (() => { const o = {}; for (const r of ok) { const k = `${r.type}|${r.diff}`; (o[k] ||= []).push(r); }
    return Object.fromEntries(Object.entries(o).sort().map(([k, a]) => { const f = a.filter(r => r.facts > 0); return [k, { n: a.length, factRecall: +(sum(f, r => r.factHit) / Math.max(1, sum(f, r => r.facts))).toFixed(2), tokRatio: +(sum(a, r => r.tok) / Math.max(1, sum(a, r => r.origTok))).toFixed(2) }]; })); })(),
  byKind: Object.fromEntries(['code', 'doc', 'bigfile'].map(k => { const a = ok.filter(r => r.kind === k && r.facts > 0); return [k, { n: ok.filter(r => r.kind === k).length, factRecall: sum(a, r => r.factHit) / Math.max(1, sum(a, r => r.facts)) }]; })),
};
const out = flag('out', path.join(HOME, 'state', 'broker-bench', `${tag}-${set}.json`));
fs.writeFileSync(out, JSON.stringify({ summary: sumary, rows }, null, 1));
console.log(JSON.stringify(sumary, null, 1));
