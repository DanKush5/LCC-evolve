// Explore v2 integration: explore tools on a fixture repo, sectioner comment styles, scout fork and prompt order against a MOCK chat server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildFileIndex, makeExploreTools, regionsOf, applySectionPlan, markersOnly } from '../bin/lc.mjs';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const clean = (...d) => d.forEach(x => fs.rmSync(x, { recursive: true, force: true }));
const git = (root, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root });

function toolRepo() {
  const root = tmp('lcx2-');
  fs.mkdirSync(path.join(root, 'src'));
  const big = Array.from({ length: 300 }, (_, i) => `// filler line ${i}`);
  fs.writeFileSync(path.join(root, 'src', 'big.ts'), ['export function taxRate(region: string): number {', '  return 0.2;', '}', ...big, '// #region ledger entries: records every gold change in the ledger', 'export function addEntry(a: number): void {', '  console.log(a);', '}', '// #endregion', ''].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'mod.py'), 'class Foo:\n    def bar(self):\n        return 1\n\ndef helper(x):\n    return x\n');
  fs.writeFileSync(path.join(root, 'src', 'small.ts'), 'export const a = 1;\n');
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'i');
  return root;
}
const LIM2 = { maxCalls: 50, maxReadLines: 400, maxChars: 200000, maxGrepHits: 50, bigFileLines: 600, bigReadLines: 200, defaultReadLines: 120, maxSymbolLines: 200 };

test('read_file: no range on a >120-line file returns the first 120 lines plus structure; explicit ranges are unchanged', () => {
  const root = toolRepo();
  try {
    const t = makeExploreTools(root, buildFileIndex(root), LIM2);
    const r = t.call('read_file', { path: 'src/big.ts' });
    assert.match(r, /src\/big\.ts lines 1-120 of 309:/); assert.match(r, /showing the first 120 of 309 lines/); assert.match(r, /taxRate/); assert.ok(!/filler line 150/.test(r));
    const r2 = t.call('read_file', { path: 'src/big.ts', start_line: 121, end_line: 300 });
    assert.match(r2, /lines 121-300 of 309:/); assert.ok(!/showing the first/.test(r2));
    assert.ok(!/showing the first/.test(t.call('read_file', { path: 'src/small.ts' })));
  } finally { clean(root); }
});
test('find_symbol / read_symbol / find_section / outline on a fixture repo', () => {
  const root = toolRepo();
  try {
    const t = makeExploreTools(root, buildFileIndex(root), LIM2);
    assert.match(t.call('find_symbol', { name: 'addEntry' }), /src\/big\.ts:\d+-\d+ {2}function {2}export function addEntry\(a: number\): void/);
    assert.match(t.call('find_symbol', { name: 'Foo.bar' }), /src\/mod\.py:2-3 {2}function/);
    assert.match(t.call('find_symbol', { name: 'nonesuch' }), /no definition/);
    const rs = t.call('read_symbol', { path: 'src/big.ts', name: 'taxRate' });
    assert.match(rs, /^src\/big\.ts lines 1-3 of 309:\nexport function taxRate/); assert.ok(!/filler/.test(rs));
    assert.match(t.call('read_symbol', { path: 'src/mod.py', name: 'helper' }), /lines 5-6 of 7:\ndef helper/);
    assert.match(t.call('read_symbol', { path: 'src/mod.py', name: 'zzz' }), /Symbols: Foo, bar, helper/);
    const fs1 = t.call('find_section', { query: 'where is the gold ledger recorded' });
    assert.match(fs1, /^src\/big\.ts#ledger entries {2}lines 304-308 {2}records every gold change/);
    assert.match(t.call('find_section', { query: 'ledger', path_glob: 'docs/**' }), /no labeled sections/);
    const ol = t.call('outline', { path: 'src/big.ts' });
    assert.match(ol, /taxRate\(region: string\): number/); assert.match(ol, /addEntry\(a: number\): void/);
  } finally { clean(root); }
});
test('sectioner writes the comment style of the file language; regionsOf/markersOnly accept every style', () => {
  const py = Array.from({ length: 60 }, (_, i) => `def f${i}():\n    return ${i}\n`).join('\n');
  const r = applySectionPlan(py, [{ start: 1, end: 60, label: 'first half', desc: 'early functions' }, { start: 61, end: 120, label: 'second half', desc: 'late functions' }], { rel: 'a.py' });
  assert.match(r.text, /^# #region first half: early functions$/m); assert.match(r.text, /^# #endregion$/m);
  assert.equal(regionsOf(r.text).length, 2); assert.ok(markersOnly(py, r.text));
  assert.equal(regionsOf('<!-- #region nav: top bar -->\n<nav></nav>\n<!-- #endregion -->\n')[0].name, 'nav');
  assert.equal(regionsOf('-- #region q: sql part\nselect 1;\n-- #endregion\n')[0].desc, 'sql part');
  assert.equal(regionsOf('# #region a: b\nx = 1\n# #endregion\n').length, 1);
});

// ---------- scout fork (mock server) ----------
const msg2 = (content, extra = {}, finish = 'stop') => ({ choices: [{ message: { content, ...extra }, finish_reason: finish }], usage: { completion_tokens: 20, prompt_tokens: 200 }, timings: { cache_n: 150 } });
const call = (id, name, args) => msg2('', { tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
function mockServer(handler) {
  const reqs = [];
  const srv = http.createServer((q, r) => {
    if (q.url === '/health') { r.writeHead(200); r.end('ok'); return; }
    const ch = []; q.on('data', c => ch.push(c));
    q.on('end', () => {
      let body = {}; try { body = JSON.parse(Buffer.concat(ch).toString('utf8')); } catch {}
      const sys = String(body.messages?.[0]?.content || ''), usr = JSON.stringify(body.messages?.slice(1) || '');
      const kind = /You are the judge/.test(sys) ? 'judge' : /code reviewer in a pipeline/.test(sys) ? 'review' : /# Fix request/.test(usr) ? 'fix' : 'write';
      const meta = { kind, temp: body.temperature, tools: !!body.tools, body };
      reqs.push(meta);
      r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(handler(meta, reqs)));
    });
  });
  return new Promise(res => srv.listen(0, '127.0.0.1', () => res({ srv, reqs, url: 'http://127.0.0.1:' + srv.address().port })));
}
function mkHome() {
  const home = tmp('lcx2-home-');
  for (const d of ['bin', 'prompts', 'vm']) fs.cpSync(path.join(REAL, d), path.join(home, d), { recursive: true });
  fs.mkdirSync(path.join(home, 'skill', 'local-coder'), { recursive: true });
  fs.copyFileSync(path.join(REAL, 'skill', 'local-coder', 'HAIKU-VERIFIER.md'), path.join(home, 'skill', 'local-coder', 'HAIKU-VERIFIER.md'));
  if (fs.existsSync(path.join(REAL, 'config'))) {
    fs.cpSync(path.join(REAL, 'config'), path.join(home, 'config'), { recursive: true });
  }
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const userJson = path.join(home, 'state', 'user.json');
  fs.writeFileSync(userJson, '{}');
  process.env.LC_USER_CONFIG = userJson;
  fs.writeFileSync(path.join(home, 'runner.mjs'), "export default async () => ({ ok: true, text: 'RESULT: PASS\\nNOTE: ok', cost: 0, turns: 1, usage: { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 } });\n");
  return home;
}
function mkRepo() {
  const root = tmp('lcx2-e2e-');
  fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, 'w')); fs.mkdirSync(path.join(root, '.lc'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n');
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'i');
  return root;
}
const blk = (n, to) => `FILE: src/a.ts\n<<<<<<< SEARCH\nconst line${n} = ${n};\n=======\nconst line${n} = ${to};\n>>>>>>> REPLACE\n`;
function runLc(home, root, url, args, cfg = {}) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(home, 'bin', 'lc.mjs'), ...args], { cwd: root, env: { ...process.env, LC_BASE_URL: url, LC_V3_RUNNER: path.join(home, 'runner.mjs'), LC_CFG: JSON.stringify({ memory: { enabled: false }, ...cfg }), LC_USER_CONFIG: process.env.LC_USER_CONFIG } });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => resolve(out));
  });
}
const taskFile = (root, n, extra = '') => fs.writeFileSync(path.join(root, 'w', n + '.md'), `---\nrole: coder\nexplore: on\nthink: off\nallow: src/a.ts\n${extra}---\nGoal: change the constants.\n`);
const resOf = (root, n) => JSON.parse(fs.readFileSync(path.join(root, 'w', n + '.result.json'), 'utf8'));
const JUDGE = msg2('PICK: 1\nCONFIDENCE: high\nREASONS: x\nPATCH: none'), REVIEW = msg2('VERDICT: PASS\nFINDINGS: none\nSUMMARY: ok');

test('scout fork: later candidates start from the scout history (identical prefix), top-up capped, tokens recorded', async () => {
  const home = mkHome(), root = mkRepo();
  taskFile(root, '01');
  let forkTools = 0;
  const m = await mockServer((h, reqs) => {
    if (h.kind === 'review') return REVIEW;
    if (h.kind === 'judge') return JUDGE;
    if (h.temp < 0.7) { // scout (candidate 1): grep, read, submit
      const k = reqs.filter(x => x.kind === 'write' && x.temp < 0.7).length;
      return k === 1 ? call('s1', 'grep', { pattern: 'line5' }) : k === 2 ? call('s2', 'read_file', { path: 'src/a.ts', start_line: 1, end_line: 10 }) : call('s3', 'submit_edits', { edits: blk(5, 55) + 'NOTES: scout' });
    }
    if (h.tools) { forkTools++; return call('f' + forkTools, 'read_file', { path: 'src/a.ts', start_line: 10 + forkTools, end_line: 10 + forkTools }); } // the fork keeps asking for more
    return msg2(blk(6, 66) + 'NOTES: fork'); // tool-less closing call
  });
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--no-review'], { loopV4: { topUpCalls: 2, maxRounds: 0 }, explore: { finalizeExtra: 0 } });
    const r = resOf(root, '01');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 500));
    const scoutReqs = m.reqs.filter(x => x.kind === 'write' && x.temp < 0.7), forkReqs = m.reqs.filter(x => x.kind === 'write' && x.temp >= 0.7);
    assert.equal(scoutReqs.length, 3); assert.ok(forkReqs.length >= 1);
    const scoutFinal = scoutReqs[2].body.messages, forkFirst = forkReqs[0].body.messages;
    assert.equal(JSON.stringify(forkFirst.slice(0, scoutFinal.length)), JSON.stringify(scoutFinal), 'fork starts from the scout history byte for byte');
    assert.match(forkFirst[forkFirst.length - 1].content, /at most 2 more tool calls/);
    assert.ok(forkTools <= 3, `fork made ${forkTools} tool-bearing requests (cap 2 + 1 refused)`);
    assert.ok(!forkReqs[forkReqs.length - 1].tools, 'closing call has no tools');
    assert.equal(r.v4.scoutShared, 1); assert.equal(r.v4.writerPromptTokens.length, 2); assert.ok(r.v4.writerCachedTokens[1] > 0 && r.v4.writerCachedTokens[0] > 0);
    const ep = JSON.parse(fs.readFileSync(path.join(root, 'w', '01.episode.json'), 'utf8'));
    assert.deepEqual(ep.candidates.map(c => c.scoutShared), [false, true]); assert.ok(ep.candidates[1].cachedTokens > 0);
    assert.match(r.v3.log.join('\n'), /forked from scout/);
  } finally { m.srv.close(); clean(home, root); }
});
test('K=1 (small task): no scout, no fork note, unchanged flow', async () => {
  const home = mkHome(), root = mkRepo();
  taskFile(root, '01', 'small: true\n');
  const m = await mockServer((h, reqs) => {
    if (h.kind === 'review') return REVIEW;
    if (h.kind === 'judge') return JUDGE;
    const k = reqs.filter(x => x.kind === 'write').length;
    return k === 1 ? call('s1', 'read_file', { path: 'src/a.ts', start_line: 1, end_line: 10 }) : call('s2', 'submit_edits', { edits: blk(5, 55) + 'NOTES: ok' });
  });
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--no-review'], {});
    const r = resOf(root, '01');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 400)); assert.equal(r.v4.candidates, 1); assert.equal(r.v4.scoutShared, 0);
    assert.ok(!m.reqs.some(x => String(JSON.stringify(x.body.messages)).includes('already done above')));
  } finally { m.srv.close(); clean(home, root); }
});
test('prompt order: system, knowledge, brief; tasks of one repo share a byte-identical start', async () => {
  const home = mkHome(), root = mkRepo();
  fs.writeFileSync(path.join(root, '.lc', 'KNOWLEDGE.md'), 'Always use adjustFood.\n');
  taskFile(root, '01', 'small: true\n'); taskFile(root, '02', 'small: true\n');
  fs.appendFileSync(path.join(root, 'w', '02.md'), 'Second brief with different words.\n');
  const m = await mockServer(h => h.kind === 'review' ? REVIEW : h.kind === 'judge' ? JUDGE : call('s', 'submit_edits', { edits: blk(5, 55) + 'NOTES: ok' }));
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', 'w/02.md', '--agent', 'mock', '--no-review'], {});
    const writes = m.reqs.filter(x => x.kind === 'write');
    assert.ok(writes.length >= 2);
    const [a, b] = writes.map(x => x.body.messages);
    assert.equal(a[0].content, b[0].content, 'same system prompt');
    assert.match(a[1].content, /^## Project knowledge[\s\S]*Always use adjustFood[\s\S]*Goal: change the constants/);
    const pre = s => s.slice(0, s.indexOf('Goal:'));
    assert.equal(pre(a[1].content), pre(b[1].content), 'identical start up to the brief');
    assert.ok(!/\d{4}-\d\d-\d\dT\d\d:/.test(a[0].content + pre(a[1].content)), 'no timestamps early in the prompt');
  } finally { m.srv.close(); clean(home, root); }
});
