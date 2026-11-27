// lc loop v4: pure helpers + end-to-end chains against a MOCK chat server and a MOCK Haiku runner (no model, no Claude).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as v4 from '../bin/loopv4.mjs';
// tests run shell commands starting with `node`: make sure the node running the tests is on PATH
{ const p = await import('node:path'); process.env.PATH = p.dirname(process.execPath) + p.delimiter + (process.env.PATH || ''); }

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const clean = (...d) => d.forEach(x => fs.rmSync(x, { recursive: true, force: true }));

test('parseFindings: structured lines, verdict, summary', () => {
  const t = 'VERDICT: FAIL\nFINDINGS:\n[high] src/a.ts:12 adjustFood not used, food set directly\n- [medium] src/b.ts:3-9 off by one\n[low] src/a.ts:40 naming\nSUMMARY: two problems';
  const r = v4.parseFindings(t);
  assert.equal(r.verdict, 'FAIL'); assert.equal(r.findings.length, 3);
  assert.deepEqual([r.findings[0].sev, r.findings[0].file, r.findings[0].line], ['high', 'src/a.ts', 12]);
  assert.equal(r.findings[1].to, 9); assert.match(r.findings[0].text, /adjustFood/);
  assert.equal(v4.actionable(r.findings).length, 2); assert.equal(r.summary, 'two problems');
  assert.equal(v4.parseFindings('VERDICT: PASS\nFINDINGS: none').findings.length, 0);
  assert.equal(v4.parseFindings('rambling').verdict, 'UNCLEAR');
});

test('parseJudge: pick, confidence, reasons, patch; invalid pick falls back to 0', () => {
  const j = v4.parseJudge('PICK: 2\nCONFIDENCE: high\nREASONS: cleaner\nPATCH:\nFILE: a.ts\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE', [1, 2]);
  assert.equal(j.pick, 2); assert.equal(j.confidence, 'high'); assert.equal(j.reasons, 'cleaner'); assert.match(j.patchText, /SEARCH/);
  const n = v4.parseJudge('PICK: 1\nCONFIDENCE: low\nREASONS: unsure\nPATCH: none', [1, 2]);
  assert.equal(n.patchText, ''); assert.equal(n.confidence, 'low');
  assert.equal(v4.parseJudge('PICK: 7\nCONFIDENCE: high', [1, 2]).pick, 0);
  assert.equal(v4.parseJudge('PICK: 7\nCONFIDENCE: high', [1, 2]).confidence, 'low');
});

test('chooseK: small, retry, busy queue; rules-used and RULE parsing', () => {
  const o = v4.v4Opts({});
  assert.equal(v4.chooseK({}, o), 2); assert.equal(v4.chooseK({ small: 'true' }, o), 1); assert.equal(v4.chooseK({}, o, { retry: true }), 3);
  assert.equal(v4.chooseK({}, o, { load: { queued: 2 } }), 1);
  assert.deepEqual(v4.parseRulesUsed('x\nRULES USED: r-1, r-9, nope', ['r-1', 'r-2']), ['r-1']);
  assert.deepEqual(v4.parseRulesUsed('RULES USED: none', ['r-1']), []);
  assert.deepEqual(v4.parseRuleLines('RESULT: PASS\nRULE: always use adjustFood for food changes'), ['always use adjustFood for food changes']);
  assert.ok(v4.checksWorse([{ command: 'a', verdict: 'PASS' }], [{ command: 'a', verdict: 'FAIL' }]));
  assert.ok(!v4.checksWorse([{ command: 'a', verdict: 'FAIL' }], [{ command: 'a', verdict: 'FAIL' }]));
});

// ---------- end to end ----------
const msg = content => ({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { completion_tokens: 20, prompt_tokens: 200 } });
function mockServer(handler) {
  const reqs = [];
  const srv = http.createServer((q, r) => {
    if (q.url === '/health') { r.writeHead(200); r.end('ok'); return; }
    const ch = []; q.on('data', c => ch.push(c));
    q.on('end', () => {
      let body = {}; try { body = JSON.parse(Buffer.concat(ch).toString('utf8')); } catch {}
      const sys = String(body.messages?.[0]?.content || ''), usr = JSON.stringify(body.messages?.slice(1) || '');
      const kind = /You are the judge/.test(sys) ? 'judge' : /code reviewer in a pipeline/.test(sys) ? 'review' : /# Fix request/.test(usr) ? 'fix' : 'write';
      const meta = { kind, temp: body.temperature, sys, usr, n: reqs.filter(x => x.kind === kind).length + 1 };
      reqs.push({ ...meta, body });
      r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(handler(meta, reqs)));
    });
  });
  return new Promise(res => srv.listen(0, '127.0.0.1', () => res({ srv, reqs, url: 'http://127.0.0.1:' + srv.address().port })));
}
function mkHome(runnerSrc, libSrc) {
  const home = tmp('lcv4-home-');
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
  fs.writeFileSync(path.join(home, 'runner.mjs'), runnerSrc || PASS_RUNNER);
  if (libSrc) fs.writeFileSync(path.join(home, 'bin', 'library.mjs'), libSrc);
  return home;
}
function mkRepo() {
  const root = tmp('lcv4-e2e-');
  fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, 'w')); fs.mkdirSync(path.join(root, '.lc'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'check.mjs'), "import fs from 'node:fs'; const t = fs.readFileSync('src/a.ts','utf8'); if (/BAD/.test(t)) { console.log('error: BAD marker'); process.exit(1); } console.log('ok');\n");
  fs.writeFileSync(path.join(root, '.lc', 'checks.txt'), 'node check.mjs\n');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}
const blk = (n, to, from) => `FILE: src/a.ts\n<<<<<<< SEARCH\nconst line${n} = ${from ?? n};\n=======\nconst line${n} = ${to};\n>>>>>>> REPLACE\n`;
function runLc(home, root, url, args, cfg = {}) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(home, 'bin', 'lc.mjs'), ...args], { cwd: root, env: { ...process.env, LC_BASE_URL: url, LC_V3_RUNNER: path.join(home, 'runner.mjs'), LC_CFG: JSON.stringify({ memory: { enabled: false }, ...cfg }), LC_USER_CONFIG: process.env.LC_USER_CONFIG } });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => { if (process.env.LCDBG) console.error('LCOUT>>' + out.slice(0, 1500)); resolve(out); });
  });
}
const res = (root, n) => JSON.parse(fs.readFileSync(path.join(root, 'w', n + '.result.json'), 'utf8'));
const episode = (root, n) => JSON.parse(fs.readFileSync(path.join(root, 'w', n + '.episode.json'), 'utf8'));
const task = (root, n, extra = '') => fs.writeFileSync(path.join(root, 'w', n + '.md'), `---\nrole: coder\nexplore: off\nthink: off\nallow: src/a.ts\n${extra}---\nGoal: change the constants.\n\n## Done when\n- \`node check.mjs\` exits 0\n`);
const PASS_RUNNER = "export default async () => ({ ok: true, text: 'RESULT: PASS\\nNOTE: looks right', cost: 0.002, turns: 1, usage: { input: 5, cacheRead: 3000, cacheWrite: 800, output: 40 } });\n";
const REVIEW_OK = 'VERDICT: PASS\nFINDINGS: none\nSUMMARY: fine';
const JUDGE = (n, conf = 'high', patch = 'none') => `PICK: ${n}\nCONFIDENCE: ${conf}\nREASONS: because\nPATCH: ${patch}`;
const src = root => fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8');

test('e2e: two candidates, one fails the checks; the clean one is picked, no Haiku, episode matches the contract', async () => {
  const home = mkHome(), root = mkRepo();
  task(root, '01');
  const m = await mockServer(h => h.kind === 'review' ? msg(REVIEW_OK) : h.kind === 'judge' ? msg(JUDGE(2)) : h.kind === 'fix' ? msg(blk(6, 'BAD', 'BAD') + 'NOTES: tried')
    : msg((h.temp < 0.7 ? blk(6, 'BAD') : blk(5, 55)) + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--settle'], { loopV4: { maxRounds: 1 } });
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 600));
    assert.equal(r.v4.candidates, 2); assert.equal(r.v3.haiku.calls, 0); assert.equal(r.v4.judgePicked, 2);
    assert.match(src(root), /line5 = 55/); assert.doesNotMatch(src(root), /BAD/);
    assert.match(out, /01\s+PASS applied 1f \+1\/-1.*cand 2, rounds 1/); assert.match(out, /candidates 2, rounds 1, judge patches 0, checker calls 0/);
    const e = episode(root, '01');
    assert.deepEqual(v4.validateEpisode(e), []);
    assert.deepEqual(e.candidates.map(c => [c.n, c.checks, c.picked]), [[1, 'fail', false], [2, 'pass', true]]);
    assert.equal(e.exchanges.length, 1); assert.equal(e.exchanges[0].source, 'check'); assert.equal(e.exchanges[0].cand, 1);
    assert.match(e.exchanges[0].flagged, /check failed/); assert.match(e.exchanges[0].before, /fail/);
    assert.equal(e.outcome, 'PASS'); assert.equal(e.judge.pick, 2); assert.equal(e.haiku.called, false); assert.deepEqual(e.finalDiffStat, { add: 1, del: 1, files: 1 });
    assert.equal(e.wave, 'w'); assert.equal(e.kind, 'other');
    assert.ok(fs.existsSync(path.join(root, 'w', '01.conv.json')), 'winner conversation kept for lc reply');
    assert.ok(fs.readFileSync(path.join(home, 'state', 'loopv4-log.jsonl'), 'utf8').includes('"task":"01"'));
    assert.equal(fs.existsSync(path.join(home, 'state', 'scratch')) ? fs.readdirSync(path.join(home, 'state', 'scratch')).length : 0, 0, 'scratch removed');
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: review finding -> fix round recorded as an exchange with before/after and the fix diff', async () => {
  const home = mkHome(), root = mkRepo();
  task(root, '01', 'small: true\n');
  const m = await mockServer(h => h.kind === 'write' ? msg(blk(5, 55) + 'NOTES: ok')
    : h.kind === 'fix' ? msg(blk(5, 56, 55) + 'NOTES: fixed')
    : h.kind === 'review' ? msg(h.n === 1 ? 'VERDICT: FAIL\nFINDINGS:\n[high] src/a.ts:5 constant must be 56\nSUMMARY: wrong value' : REVIEW_OK)
    : msg(JUDGE(1)));
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--settle']);
    const r = res(root, '01');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 600));
    assert.equal(r.v4.candidates, 1); assert.equal(r.v4.rounds, 1); assert.equal(r.v3.haiku.calls, 0);
    assert.match(src(root), /line5 = 56/);
    const e = episode(root, '01');
    assert.deepEqual(v4.validateEpisode(e), []);
    assert.equal(e.exchanges.length, 1);
    const x = e.exchanges[0];
    assert.equal(x.source, 'review'); assert.match(x.flagged, /\[high\] src\/a.ts:5 constant must be 56/);
    assert.match(x.fixDiff, /-const line5 = 55;/); assert.match(x.fixDiff, /\+const line5 = 56;/);
    assert.match(x.before, /1 high/); assert.match(x.after, /checks pass \/ review 0 high/);
    assert.equal(m.reqs.filter(q => q.kind === 'fix').length, 1);
    assert.ok(m.reqs.filter(q => q.kind === 'fix')[0].usr.length < 12000, 'compact fix prompt');
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: a judge patch that breaks the checks is dropped; a good one is applied and recorded', async () => {
  for (const good of [false, true]) {
    const home = mkHome(), root = mkRepo();
    task(root, '01', 'small: true\n');
    const patch = `\nFILE: src/a.ts\n<<<<<<< SEARCH\nconst line7 = 7;\n=======\nconst line7 = ${good ? '77' : 'BAD'};\n>>>>>>> REPLACE`;
    const m = await mockServer(h => h.kind === 'write' ? msg(blk(5, 55) + 'NOTES: ok') : h.kind === 'review' ? msg(REVIEW_OK) : msg(JUDGE(1, 'high', patch)));
    try {
      await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--settle']);
      const r = res(root, '01');
      assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 500));
      const e = episode(root, '01');
      assert.equal(e.judge.patched, good); assert.equal(r.v3.haiku.calls, 0);
      if (good) { assert.match(src(root), /line7 = 77/); assert.equal(e.exchanges.at(-1).source, 'judge'); assert.match(e.exchanges.at(-1).fixDiff, /\+const line7 = 77;/); }
      else { assert.doesNotMatch(src(root), /BAD/); assert.match(src(root), /line7 = 7;/); assert.match(e.judge.reasons, /dropped.*worse/); assert.equal(e.exchanges.length, 0); }
      assert.match(src(root), /line5 = 55/, 'good=' + good + ' ' + JSON.stringify(src(root).split('\n').slice(4,8)) + JSON.stringify(e.judge));
    } finally { m.srv.close(); clean(home, root); }
  }
});

test('e2e: Haiku only on its three triggers (no passing candidate, low judge confidence, careful: true)', async () => {
  const runner = "import fs from 'node:fs'; import path from 'node:path';\nexport default async (prompt, o) => { const f = path.join(o.cwd, 'src', 'a.ts'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('BAD', '77')); return { ok: true, text: 'RESULT: PASS\\nNOTE: replaced BAD\\nRULE: never leave a BAD marker in constants', cost: 0.003, turns: 2, usage: { input: 9, cacheRead: 1000, cacheWrite: 500, output: 90 } }; };\n";
  const cases = [
    { name: 'none passes', extra: 'small: true\n', writer: blk(6, 'BAD'), judge: JUDGE(1), calls: 1, why: /no candidate passes/ },
    { name: 'low confidence', extra: 'small: true\n', writer: blk(5, 55), judge: JUDGE(1, 'low'), calls: 1, why: /low/ },
    { name: 'careful', extra: 'small: true\ncareful: true\n', writer: blk(5, 55), judge: JUDGE(1), calls: 1, why: /careful/ },
    { name: 'clean', extra: 'small: true\n', writer: blk(5, 55), judge: JUDGE(1), calls: 0 },
  ];
  for (const c of cases) {
    const home = mkHome(runner), root = mkRepo();
    task(root, '01', c.extra);
    const m = await mockServer(h => h.kind === 'review' ? msg(REVIEW_OK) : h.kind === 'judge' ? msg(c.judge) : msg(c.writer + 'NOTES: ok'));
    try {
      await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock'], { loopV4: { maxRounds: 0 } });
      const r = res(root, '01');
      assert.equal(r.status, 'OK', c.name + ' ' + JSON.stringify(r).slice(0, 500));
      assert.equal(r.v3.haiku.calls, c.calls, c.name);
      const e = episode(root, '01');
      assert.deepEqual(v4.validateEpisode(e), [], c.name);
      assert.equal(e.haiku.called, !!c.calls);
      if (c.why) assert.match(r.v3.log.join('\n'), c.why);
      if (c.calls && c.name === 'none passes') { assert.deepEqual(e.haiku.rules, ['never leave a BAD marker in constants']); assert.equal(e.haiku.verdict, 'PASS'); assert.ok(e.exchanges.some(x => x.source === 'haiku' && /line6 = 77/.test(x.fixDiff))); }
    } finally { m.srv.close(); clean(home, root); }
  }
});

test('e2e: library v2 hooks: retrieved rules reach the writer, RULES USED is cited, learnFromEpisode is called with the episode file', async () => {
  const lib = "import fs from 'node:fs'; import path from 'node:path';\nexport function setBuilderRunner() {}\nexport function memoryVersion(c) { return c?.memory?.version === 2 ? 2 : 1; }\nexport async function retrieveForTask(root, o) { return { text: '1. [r-aaa] use small anchors', ids: ['r-aaa'] }; }\nexport async function learnFromEpisode(root, ep, cfg) { fs.writeFileSync(path.join(root, 'learned.txt'), ep); }\n";
  const home = mkHome(null, lib), root = mkRepo();
  task(root, '01', 'small: true\n');
  const m = await mockServer(h => h.kind === 'review' ? msg(REVIEW_OK) : h.kind === 'judge' ? msg(JUDGE(1)) : msg(blk(5, 55) + 'NOTES: ok\nRULES USED: r-aaa, r-zzz'));
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock'], { memory: { enabled: true, version: 2 } });
    const r = res(root, '01');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 500));
    assert.match(m.reqs.find(q => q.kind === 'write').usr, /r-aaa\] use small anchors/);
    const e = episode(root, '01');
    assert.deepEqual(e.retrieved, ['r-aaa']); assert.deepEqual(e.cited, ['r-aaa']);
    const learned = fs.readFileSync(path.join(root, 'learned.txt'), 'utf8');
    assert.ok(learned.endsWith('01.episode.json'));
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: --loop v3 is unaffected (no candidates, no episode, v3 result shape)', async () => {
  const home = mkHome(), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg(blk(5, 55) + 'NOTES: ok'));
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v3']);
    const r = res(root, '01');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 500));
    assert.equal(r.v4, undefined); assert.equal(r.v3.haiku.calls, 1);
    assert.ok(!fs.existsSync(path.join(root, 'w', '01.episode.json')));
    assert.ok(m.reqs.every(q => q.kind === 'write'));
  } finally { m.srv.close(); clean(home, root); }
});
