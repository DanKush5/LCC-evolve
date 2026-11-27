// lc loop v3: lenient edit forms, tolerant apply, scratch copy, verifier answer parsing, and end-to-end chains against a MOCK
// chat server + a mock verifier runner (no model, no Claude).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
// tests run shell commands starting with `node`: make sure the node running the tests is on PATH
{ const p = await import('node:path'); process.env.PATH = p.dirname(process.execPath) + p.delimiter + (process.env.PATH || ''); }
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as v3 from '../bin/loopv3.mjs';
import { parseEdits, planEdits, applyBlock, normEol } from '../bin/lc.mjs';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const clean = (...d) => d.forEach(x => fs.rmSync(x, { recursive: true, force: true }));
const deps = { planEdits, normEol, applyBlock };

test('extractEdits: search/replace, JSON, fenced file, fenced search/replace, unified diff', () => {
  const sr = 'FILE: a.ts\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\nNOTES: n';
  assert.equal(v3.extractEdits(sr, parseEdits).form, 'search-replace');
  const js = v3.extractEdits('Here:\n```json\n{"edits":[{"file":"a.ts","search":"x","replace":"y"},{"path":"b.ts","content":"new\\n"}]}\n```', parseEdits);
  assert.equal(js.form, 'json'); assert.deepEqual(js.blocks, [{ file: 'a.ts', search: 'x', replace: 'y' }]); assert.equal(js.whole[0].file, 'b.ts');
  const fenced = v3.extractEdits('**src/util/clamp.ts**\n```ts\nexport const c = 1;\n```\nNOTES: done', parseEdits);
  assert.equal(fenced.form, 'fenced-file'); assert.equal(fenced.whole[0].file, 'src/util/clamp.ts'); assert.match(fenced.whole[0].content, /export const c/);
  const info = v3.extractEdits('```ts src/a.ts\nconst a = 1;\n```', parseEdits);
  assert.equal(info.whole[0].file, 'src/a.ts');
  const fsr = v3.extractEdits('File `src/a.ts`:\n```\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n```', parseEdits);
  assert.deepEqual(fsr.blocks, [{ file: 'src/a.ts', search: 'old', replace: 'new' }]);
  const ud = v3.extractEdits('```diff\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n```', parseEdits);
  assert.equal(ud.form, 'unified-diff'); assert.deepEqual(ud.blocks, [{ file: 'src/a.ts', search: 'one\ntwo\nthree', replace: 'one\nTWO\nthree' }]);
  assert.equal(v3.extractEdits('I think this is fine as is.', parseEdits).form, 'none');
});

function mkTree() {
  const root = tmp('lcv3-repo-');
  fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, 'node_modules')); fs.mkdirSync(path.join(root, 'dev-notes'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), Array.from({ length: 40 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'node_modules', 'keep.txt'), 'x'); fs.writeFileSync(path.join(root, 'dev-notes', 'n.md'), 'n'); fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'c');
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n');
  spawnSync('git', ['init', '-q'], { cwd: root });
  return root;
}

test('scratch copy: excludes notes/CLAUDE.md, links node_modules, detects changes, removal never touches the link target', () => {
  const root = mkTree(), dest = path.join(tmp('lcv3-s-'), 'sc');
  try {
    const sc = v3.makeScratch(root, dest);
    assert.ok(fs.existsSync(path.join(dest, 'src', 'a.ts')));
    assert.ok(!fs.existsSync(path.join(dest, 'dev-notes')) && !fs.existsSync(path.join(dest, 'CLAUDE.md')));
    assert.ok(fs.existsSync(path.join(dest, 'node_modules', 'keep.txt')), 'junction to the original node_modules');
    assert.deepEqual(v3.changedFiles(sc), []);
    fs.writeFileSync(path.join(dest, 'src', 'a.ts'), fs.readFileSync(path.join(dest, 'src', 'a.ts'), 'utf8').replace('line3 = 3', 'line3 = 33'));
    fs.writeFileSync(path.join(dest, 'src', 'new.ts'), 'export {};\n');
    fs.writeFileSync(path.join(dest, '.tsbuildinfo-typecheck'), '{}'); fs.writeFileSync(path.join(dest, '.lcv', 'x'), 'x');
    assert.deepEqual(v3.changedFiles(sc).map(f => f.rel + ':' + f.exists), ['src/a.ts:true', 'src/new.ts:false']);
    v3.removeScratch(sc);
    assert.ok(!fs.existsSync(dest));
    assert.ok(fs.existsSync(path.join(root, 'node_modules', 'keep.txt')), 'original node_modules survives scratch removal');
  } finally { clean(root, path.dirname(dest)); }
});

test('tolerantApply lands what applies and reports the rest; diffToBlocks replays to the same content', () => {
  const root = mkTree(), dest = path.join(tmp('lcv3-s-'), 'sc');
  try {
    const sc = v3.makeScratch(root, dest);
    const ap = v3.tolerantApply(dest, [
      { file: 'src/a.ts', search: 'const line3 = 3;', replace: 'const line3 = 33;' },
      { file: 'src/a.ts', search: 'const nope = 1;', replace: 'x' },
      { file: 'src/b.ts', search: '', replace: 'export const b = 1;' },
      { file: 'other/c.ts', search: '', replace: 'x' },
    ], [{ file: 'src/w.ts', content: 'export const w = 2;' }], ['src/*.ts'], deps);
    assert.deepEqual(ap.applied.sort(), ['src/a.ts', 'src/b.ts', 'src/w.ts']);
    assert.equal(ap.failed.length, 2); assert.match(ap.failed.map(f => f.error).join('|'), /SEARCH not found/); assert.match(ap.failed.map(f => f.error).join('|'), /not in allow/);
    const ch = v3.changedFiles(sc);
    assert.equal(ch.length, 3);
    for (const f of ch) {
      const bl = v3.diffToBlocks(f.rel, f.orig ? f.orig.toString() : '', f.cur.toString(), deps);
      assert.ok(bl && bl.length, f.rel);
      if (f.orig) { let cur = f.orig.toString(); for (const b of bl) cur = applyBlock(cur, b.search, b.replace).content; assert.equal(cur, f.cur.toString().replace(/\n$/, '') + (cur.endsWith('\n') ? '\n' : '')); }
    }
    v3.removeScratch(sc);
  } finally { clean(root, path.dirname(dest)); }
});

test('parseVerifierAnswer: PASS, FIX with regions, ESCALATE, and no verdict', () => {
  assert.equal(v3.parseVerifierAnswer('checked.\nRESULT: PASS\nNOTE: fixed an import').result, 'PASS');
  assert.equal(v3.parseVerifierAnswer('RESULT: PASS\nNOTE: fixed an import').note, 'fixed an import');
  const f = v3.parseVerifierAnswer('RESULT: FIX\nFIX REQUEST: the tax must be rounded.\nREGION: src/tax.ts:10-30\nREGION: ui/P.tsx:5-9');
  assert.equal(f.result, 'FIX'); assert.match(f.fix.text, /rounded/); assert.deepEqual(f.fix.regions, [{ file: 'src/tax.ts', from: 10, to: 30 }, { file: 'ui/P.tsx', from: 5, to: 9 }]);
  const e = v3.parseVerifierAnswer('RESULT: ESCALATE\nNOTE:\nWRONG: contract missing. TRIED: x. SUGGEST: y.');
  assert.equal(e.result, 'ESCALATE'); assert.match(e.note, /WRONG: contract missing/);
  assert.equal(v3.parseVerifierAnswer('I could not decide').result, 'NONE');
  assert.equal(v3.parseVerifierAnswer('RESULT: PASS ... later\nRESULT: ESCALATE\nNOTE: n').result, 'ESCALATE', 'the last verdict line wins');
});

test('briefSummary: goal, fixed decisions, files, acceptance commands in a few lines', () => {
  const body = '# T\n@include src/a.ts\nGoal: add the tax table.\n\n## Fixed\n- name `TAX`\n- seeded rng\n\n## Done when\n- `npm run sim tax` passes\n';
  const b = v3.briefSummary({ allow: ['src/tax.ts', 'App.tsx#tax'] }, body, { commands: ['npm run typecheck', 'npm run sim tax'] });
  assert.match(b, /Goal: add the tax table/); assert.match(b, /Fixed decisions: .*TAX.*seeded rng/); assert.match(b, /src\/tax.ts, App.tsx#tax/); assert.match(b, /`npm run sim tax`/);
  assert.ok(b.length < 1500);
});

test('verifier prompt stays small; haiku skill file <= 1.5 KB', () => {
  assert.ok(fs.statSync(path.join(REAL, 'skill', 'local-coder', 'HAIKU-VERIFIER.md')).size <= 1500);
  const p = v3.verifierPrompt({ skill: 'S', brief: 'B', round: 1, maxRounds: 2, fixRounds: 0, patchLimit: 30, diff: 'd', unapplied: [{ file: 'a', error: 'e', text: 't' }], checks: [{ command: 'c', verdict: 'FAIL', detail: 'boom' }], prior: [], maxDiffChars: 1000 });
  assert.match(p, /did NOT apply/); assert.match(p, /FAIL\n {2}boom/);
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
      reqs.push(body);
      r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(handler(body, reqs.length)));
    });
  });
  return new Promise(res => srv.listen(0, '127.0.0.1', () => res({ srv, reqs, url: 'http://127.0.0.1:' + srv.address().port })));
}
function mkHome(runnerSrc) {
  const home = tmp('lcv3-home-');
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
  fs.writeFileSync(path.join(home, 'runner.mjs'), runnerSrc);
  return home;
}
function mkRepo() {
  const root = tmp('lcv3-e2e-');
  fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, 'w')); fs.mkdirSync(path.join(root, '.lc'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'check.mjs'), "import fs from 'node:fs'; const t = fs.readFileSync('src/a.ts','utf8'); if (/BAD/.test(t)) { console.log('error: BAD marker'); process.exit(1); } console.log('ok');\n");
  fs.writeFileSync(path.join(root, '.lc', 'checks.txt'), 'node check.mjs\n');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}
const blk = (n, to) => `FILE: src/a.ts\n<<<<<<< SEARCH\nconst line${n} = ${n};\n=======\nconst line${n} = ${to};\n>>>>>>> REPLACE\n`;
function runLc(home, root, url, args) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(home, 'bin', 'lc.mjs'), ...args], { cwd: root, env: { ...process.env, LC_BASE_URL: url, LC_V3_RUNNER: path.join(home, 'runner.mjs'), LC_CFG: JSON.stringify({ loop: 'v3', memory: { enabled: false } }), LC_USER_CONFIG: process.env.LC_USER_CONFIG } });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => resolve(out));
  });
}
const res = (root, n) => JSON.parse(fs.readFileSync(path.join(root, 'w', n + '.result.json'), 'utf8'));
const task = (root, n, extra = '') => fs.writeFileSync(path.join(root, 'w', n + '.md'), `---\nrole: coder\nexplore: off\nthink: off\nallow: src/a.ts\n${extra}---\nGoal: change the constants.\n\n## Done when\n- \`node check.mjs\` exits 0\n`);
const PASS_RUNNER = "export default async () => ({ ok: true, text: 'RESULT: PASS\\nNOTE: looks right', cost: 0.002, turns: 1, usage: { input: 5, cacheRead: 3000, cacheWrite: 800, output: 40 } });\n";

test('e2e: clean change -> PASS, staged like any lc result, settle applies it, one line per task', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg(blk(5, 55) + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--settle']);
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 500));
    assert.equal(r.v3.verdict, 'PASS'); assert.equal(r.v3.haiku.calls, 1); assert.ok(r.v3.haiku.cacheRead >= 3000);
    assert.equal(r.files.length, 1); assert.equal(r.add, 1);
    assert.match(out, /01\s+PASS applied 1f \+1\/-1/);
    assert.match(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8'), /line5 = 55/);
    assert.equal(m.reqs.filter(q => q.messages).length, 1, 'one local call, no review/triage/report');
    assert.ok(!fs.existsSync(path.join(home, 'state', 'scratch', fs.existsSync(path.join(home, 'state', 'scratch')) ? fs.readdirSync(path.join(home, 'state', 'scratch'))[0] || 'x' : 'x')), 'scratch removed');
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: writer answers with a fenced whole file (no edit blocks) -> still lands via the verifier path', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  fs.writeFileSync(path.join(root, 'w', '01.md'), '---\nrole: coder\nexplore: off\nthink: off\nallow: src/new.ts\ncheck: node check.mjs\n---\nGoal: create src/new.ts exporting N.\n');
  const m = await mockServer(() => msg('Here is the file:\n\n**src/new.ts**\n```ts\nexport const N = 1;\n```\nNOTES: done'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock']);
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 500));
    assert.equal(r.v3.form, 'fenced-file');
    assert.equal(r.edits[0].search, ''); assert.match(r.edits[0].replace, /export const N = 1/);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: verifier fixes a small slip itself (edits the scratch file); the fix is in the final diff', async () => {
  const runner = "import fs from 'node:fs'; import path from 'node:path';\nexport default async (prompt, o) => { const f = path.join(o.cwd, 'src', 'a.ts'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('BAD', '77')); return { ok: true, text: 'RESULT: PASS\\nNOTE: replaced the BAD marker', cost: 0.003, turns: 3, usage: { input: 9, cacheRead: 1000, cacheWrite: 500, output: 90 } }; };\n";
  const home = mkHome(runner), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg(blk(6, 'BAD') + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock']);
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 500));
    assert.match(r.edits.map(e => e.replace).join('\n'), /line6 = 77/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'w', '01.diff'), 'utf8'), /BAD/);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: FIX request -> fresh compact writer call on the scratch tree -> PASS; the fix prompt is small and has no old conversation', async () => {
  const runner = "let n = 0; export default async (prompt, o) => { n++; return n === 1 ? { ok: true, text: 'RESULT: FIX\\nFIX REQUEST: line 6 must not contain the BAD marker; set it to 66.\\nREGION: src/a.ts:3-9', cost: 0.002, turns: 2, usage: { input: 5, cacheRead: 100, cacheWrite: 900, output: 60 } } : { ok: true, text: 'RESULT: PASS\\nNOTE: ok now', cost: 0.001, turns: 1, usage: { input: 5, cacheRead: 100, cacheWrite: 900, output: 20 } }; };\n";
  const home = mkHome(runner), root = mkRepo();
  task(root, '01');
  const m = await mockServer((body, n) => msg(n === 1 ? blk(6, 'BAD') + 'NOTES: first' : 'FILE: src/a.ts\n<<<<<<< SEARCH\nconst line6 = BAD;\n=======\nconst line6 = 66;\n>>>>>>> REPLACE\nNOTES: fixed'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock']);
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 700));
    assert.equal(r.v3.fixRounds, 1); assert.equal(r.v3.haiku.calls, 2); assert.equal(r.v3.writerCalls, 2);
    assert.match(r.edits.map(e => e.replace).join('\n'), /line6 = 66/);
    assert.equal(m.reqs.filter(q => q.messages).length, 2);
    const fixPrompt = JSON.stringify(m.reqs.filter(q => q.messages)[1].messages);
    assert.match(fixPrompt, /must not contain the BAD marker/); assert.match(fixPrompt, /line6 = BAD/); assert.ok(fixPrompt.length < 9000, String(fixPrompt.length));
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: ESCALATE note is formatted, written to a file and shown in the settle line; nothing is applied', async () => {
  const runner = "export default async () => ({ ok: true, text: 'RESULT: ESCALATE\\nNOTE:\\nWRONG: the brief names a function that does not exist. TRIED: searched the repo. SUGGEST: name the real function.', cost: 0.002, turns: 4, usage: { input: 5, cacheRead: 100, cacheWrite: 900, output: 60 } });\n";
  const home = mkHome(runner), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg(blk(5, 55) + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--settle']);
    const r = res(root, '01');
    assert.equal(r.status, 'ESCALATE'); assert.equal(r.applied, false);
    assert.match(out, /01\s+ESCALATE: the brief names a function that does not exist/);
    assert.match(fs.readFileSync(path.join(root, 'w', r.v3.noteFile), 'utf8'), /SUGGEST: name the real function/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8'), /line5 = 55/);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: a PASS the checks contradict is not accepted (wrong-PASS guard) and escalates when rounds run out', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg(blk(6, 'BAD') + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock']);
    const r = res(root, '01');
    assert.equal(r.status, 'ESCALATE', out + JSON.stringify(r).slice(0, 400));
    assert.match(r.v3.note, /still failing/); assert.ok(r.v3.haiku.calls >= 2);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: writer BLOCKED or empty -> immediate ESCALATE without a verifier call', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg('NOTES: BLOCKED: missing dependency src/x.ts'));
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock']);
    const r = res(root, '01');
    assert.equal(r.status, 'ESCALATE'); assert.match(r.v3.note, /cannot be done.*missing dependency/); assert.equal(r.v3.haiku.calls, 0);
  } finally { m.srv.close(); clean(home, root); }
});
