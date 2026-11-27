// lc loop v5 "lean": pure helpers + end-to-end chains against a MOCK chat server and a MOCK Haiku runner (no model, no Claude).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as v5 from '../bin/loopv5.mjs';
import * as coord from '../bin/coord.mjs';
// tests run shell commands starting with `node`: make sure the node running the tests is on PATH
{ const p = await import('node:path'); process.env.PATH = p.dirname(process.execPath) + p.delimiter + (process.env.PATH || ''); }

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const clean = (...d) => d.forEach(x => fs.rmSync(x, { recursive: true, force: true }));

test('cards: GAME always, section cards by allow path, cap, front matter', () => {
  const cards = [
    v5.parseCard('GAME.md', 'Game overview'),
    v5.parseCard('economy.md', '---\npaths: systems/economy/**, economy.ts\ntitle: Economy\n---\nUse adjustFood.'),
    v5.parseCard('ui.md', '---\npaths: ui/**\n---\nMobile first.'),
  ];
  const t = v5.cardsFor(cards, ['systems/economy/tax.ts']);
  assert.deepEqual(t.names, ['GAME', 'economy']);
  assert.match(t.text, /Game overview[\s\S]*### Economy\nUse adjustFood/);
  assert.deepEqual(v5.cardsFor(cards, ['ui/panels/']).names, ['GAME', 'ui']); // folder entry
  assert.deepEqual(v5.cardsFor(cards, ['systems/*']).names, ['GAME', 'economy']); // glob entry overlapping the card path
  assert.deepEqual(v5.cardsFor(cards, ['App.tsx#region']).names, ['GAME']);
  assert.ok(v5.cardsFor(cards, ['ui/a.tsx'], 40).text.length <= 60);
});

test('candidateTaskText: explore on unless set, cards prepended', () => {
  const a = v5.candidateTaskText('---\nrole: coder\nallow: a.ts\n---\nGoal x', '/w', 'CARD');
  assert.match(a, /explore: on/); assert.match(a, /## Repo knowledge[\s\S]*CARD[\s\S]*Goal x/);
  assert.doesNotMatch(v5.candidateTaskText('---\nrole: coder\nexplore: off\n---\nG', '/w', ''), /explore: on/);
});

test('group verdict parsing, batching, shared files', () => {
  const m = v5.parseGroupVerdicts('x\nTASK 01-a: FIXED - added the guard\n- TASK 02-b: PASS - fine\nTASK 03-c: ESCALATE - WRONG: x', ['01-a', '02-b', '03-c', '04-d']);
  assert.deepEqual([...m].map(([n, v]) => n + '=' + v.result), ['01-a=FIXED', '02-b=PASS', '03-c=ESCALATE', '04-d=NONE']);
  assert.match(m.get('01-a').note, /guard/);
  const b = v5.groupBatches([1, 2, 3, 4, 5, 6, 7].map(i => ({ dir: i < 7 ? 'w1' : 'w2', name: 'n' + i })), 3);
  assert.deepEqual(b.map(x => x.length), [3, 3, 1]);
  assert.deepEqual([...v5.sharedFiles(new Map([['a', new Set(['x', 'y'])], ['b', new Set(['y'])]]))], ['y']);
});

test('resolveWaveName: session of cwd, explicit session, single hit, ambiguity (T3)', () => {
  const repo = tmp('v5wave-');
  try {
    for (const d of ['.lc/lead-a/w1', '.lc/lead-b/w1', '.lc/lead-b/w2']) fs.mkdirSync(path.join(repo, d), { recursive: true });
    assert.equal(v5.resolveWaveName('w1', { cwd: repo, repo, session: 'lead-b' }).path, path.join(repo, '.lc', 'lead-b', 'w1'));
    assert.equal(v5.resolveWaveName('w1', { cwd: path.join(repo, '.lc', 'lead-a'), repo }).path, path.join(repo, '.lc', 'lead-a', 'w1'));
    assert.match(v5.resolveWaveName('w1', { cwd: repo, repo }).error, /ambiguous/);
    assert.equal(v5.resolveWaveName('w2', { cwd: repo, repo }).path, path.join(repo, '.lc', 'lead-b', 'w2'));
    assert.equal(v5.resolveWaveName('.lc/lead-a/w1', { cwd: repo, repo }).path, path.join(repo, '.lc', 'lead-a', 'w1'));
  } finally { clean(repo); }
});

test('coord.grantable: browser tasks capped at 1 while coder tasks wait, 1 per VM when only browsers wait', () => {
  const e = (id, state, kind, vm, seq) => ({ id, state, agent: 'a' + id, seq, enq: new Date(1000 + seq).toISOString(), ...(kind ? { kind } : {}), ...(vm ? { vm } : {}) });
  let g = coord.grantable([e('b1', 'running', 'browser', 'vm1', 1), e('b2', 'queued', 'browser', 'vm2', 2), e('c1', 'queued', null, null, 3)], 8, 8);
  assert.deepEqual(g, ['c1']);
  g = coord.grantable([e('b2', 'queued', 'browser', 'vm2', 2), e('c1', 'queued', null, null, 3)], 8, 8);
  assert.deepEqual(g.sort(), ['b2', 'c1']);
  g = coord.grantable([e('b1', 'running', 'browser', 'vm1', 1), e('b2', 'queued', 'browser', 'vm1', 2), e('b3', 'queued', 'browser', 'vm2', 3), e('b4', 'queued', 'browser', 'vm3', 4)], 8, 8);
  assert.deepEqual(g.sort(), ['b3', 'b4']);
  assert.deepEqual(coord.grantable([e('c1', 'queued', null, null, 1), e('c2', 'queued', null, null, 2)], 8, 8), ['c1', 'c2']);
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
function mkHome(runnerSrc) {
  const home = tmp('lcv5-home-');
  for (const d of ['bin', 'prompts', 'vm']) fs.cpSync(path.join(REAL, d), path.join(home, d), { recursive: true });
  fs.mkdirSync(path.join(home, 'skill', 'local-coder'), { recursive: true });
  for (const f of ['HAIKU-VERIFIER.md', 'HAIKU-GROUP.md']) fs.copyFileSync(path.join(REAL, 'skill', 'local-coder', f), path.join(home, 'skill', 'local-coder', f));
  if (fs.existsSync(path.join(REAL, 'config'))) fs.cpSync(path.join(REAL, 'config'), path.join(home, 'config'), { recursive: true });
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const userJson = path.join(home, 'state', 'user.json');
  fs.writeFileSync(userJson, '{}');
  process.env.LC_USER_CONFIG = userJson;
  fs.writeFileSync(path.join(home, 'runner.mjs'), runnerSrc);
  return home;
}
function mkRepo() {
  const root = tmp('lcv5-e2e-');
  fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, 'w')); fs.mkdirSync(path.join(root, '.lc', 'know'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'src', 'b.ts'), Array.from({ length: 10 }, (_, i) => `const b${i + 1} = ${i + 1};`).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'check.mjs'), "import fs from 'node:fs'; for (const f of ['src/a.ts','src/b.ts']) { const t = fs.readFileSync(f,'utf8'); if (/BAD/.test(t)) { console.log('error: BAD marker in ' + f); process.exit(1); } } console.log('ok');\n");
  fs.writeFileSync(path.join(root, '.lc', 'checks.txt'), 'node check.mjs\n');
  fs.writeFileSync(path.join(root, '.lc', 'know', 'GAME.md'), 'GAME-CARD-MARKER: the game is a test fixture.');
  fs.writeFileSync(path.join(root, '.lc', 'know', 'src.md'), '---\npaths: src/**\n---\nSRC-CARD-MARKER: keep lines short.');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}
const blk = (n, to, from, file = 'src/a.ts', pre = 'line') => `FILE: ${file}\n<<<<<<< SEARCH\nconst ${pre}${n} = ${from ?? n};\n=======\nconst ${pre}${n} = ${to};\n>>>>>>> REPLACE\n`;
function runLc(home, root, url, args, cfg = {}) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(home, 'bin', 'lc.mjs'), ...args], { cwd: root, env: { ...process.env, LC_BASE_URL: url, LC_V3_RUNNER: path.join(home, 'runner.mjs'), LC_CFG: JSON.stringify({ memory: { enabled: false }, ...cfg }) } });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => { if (process.env.LCDBG) console.error('LCOUT>>' + out.slice(0, 2500)); resolve(out); });
  });
}
const res = (root, n) => JSON.parse(fs.readFileSync(path.join(root, 'w', n + '.result.json'), 'utf8'));
const task = (root, n, allow = 'src/a.ts', explore = 'off') => fs.writeFileSync(path.join(root, 'w', n + '.md'), `---\nrole: coder\nexplore: ${explore}\nthink: off\nallow: ${allow}\n---\nGoal: change the constants.\n\n## Done when\n- \`node check.mjs\` exits 0\n`);
const PASS_RUNNER = "export default async (prompt) => ({ ok: true, text: [...prompt.matchAll(/^## TASK (\\S+)/gm)].map(m => 'TASK ' + m[1] + ': PASS - draft is right').join('\\n'), cost: 0.004, turns: 1, usage: { input: 5, cacheRead: 3000, cacheWrite: 800, output: 40 } });\n";
const FIX_RUNNER = "import fs from 'node:fs'; import path from 'node:path'; export default async (prompt, o) => { const f = path.join(o.cwd, 'src', 'a.ts'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/BAD/g, '7')); return { ok: true, text: [...prompt.matchAll(/^## TASK (\\S+)/gm)].map(m => 'TASK ' + m[1] + ': FIXED - replaced BAD').join('\\n'), cost: 0.01, turns: 3, usage: { input: 9, cacheRead: 4000, cacheWrite: 900, output: 90 } }; };\n";
const src = (root, f = 'a.ts') => fs.readFileSync(path.join(root, 'src', f), 'utf8');

test('e2e v5: one writer call per task, no review/judge, cards attached, ONE Haiku group pass, applied', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01'); task(root, '02', 'src/b.ts');
  const m = await mockServer(h => msg(h.usr.includes('src/b.ts') && !h.usr.includes('src/a.ts') ? blk(2, 22, 2, 'src/b.ts', 'b') + 'NOTES: ok' : blk(5, 55) + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w', '--agent', 'mock', '--loop', 'v5', '--settle']);
    const r = res(root, '01'), r2 = res(root, '02');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 600)); assert.equal(r2.status, 'OK', out);
    const real = m.reqs.filter(x => /Goal: change/.test(x.usr)); // (the server health probe also posts one chat request)
    assert.deepEqual([...new Set(real.map(x => x.kind))], ['write'], 'no review, no judge, no second candidate');
    assert.equal(real.length, 2);
    assert.match(m.reqs[0].usr, /GAME-CARD-MARKER/); assert.match(m.reqs[0].usr, /SRC-CARD-MARKER/);
    assert.equal(r.v5.haiku.verdict, 'PASS'); assert.equal(r.v5.haiku.group, r2.v5.haiku.group, 'one group pass for the wave');
    assert.ok(r.v3.haiku.cost > 0 && r.v3.haiku.cost < 0.004, 'Haiku cost split over the group');
    assert.match(src(root), /line5 = 55/); assert.match(src(root, 'b.ts'), /b2 = 22/);
    assert.match(out, /01\s+PASS applied.*v5, (?:haiku|checker) PASS/); assert.match(out, /v5: 1 (?:haiku|checker) group\(s\), (?:haiku|checker) pass 2 \/ fixed 0/);
    assert.equal(fs.existsSync(path.join(home, 'state', 'scratch')) ? fs.readdirSync(path.join(home, 'state', 'scratch')).length : 0, 0, 'scratch removed');
  } finally { m.srv.close(); clean(home, root); }
});

test('intent helpers: INTENT block capped, ## Why extracted, haiku: skip', () => {
  assert.equal(v5.intentBlock(''), '');
  assert.match(v5.intentBlock('plan A'), /INTENT[\s\S]*plan A/);
  assert.match(v5.intentBlock('x'.repeat(3000)), /\[truncated\]/);
  assert.equal(v5.taskWhy('Goal\n## Why\nfor the tutorial\nmore\n## Done when\n- x'), 'for the tutorial\nmore');
  assert.equal(v5.taskWhy('## Why\nlast one'), 'last one'); assert.equal(v5.taskWhy('no section'), '');
  assert.equal(v5.haikuSkipped({ haiku: 'skip' }), true); assert.equal(v5.haikuSkipped({}), false);
  const p = v5.groupPromptText('SKILL', [{ name: 't1', brief: 'B', why: 'because Z', status: 'ok', checks: [], diff: 'd' }], { intent: 'WAVE-PLAN' });
  assert.match(p, /WAVE-PLAN/); assert.match(p, /Why \(lead\): because Z/);
  assert.equal(v5.v5Suffix({ v5: { haiku: { verdict: 'SKIP' } } }), 'v5, haiku skipped');
});

test('e2e v5: INTENT.md reaches Haiku and is not a task; haiku: skip routes the draft to the lead', async () => {
  const runner = "export default async (prompt) => ({ ok: true, text: [...prompt.matchAll(/^## TASK (\\S+)/gm)].map(m => 'TASK ' + m[1] + ': PASS - ' + (/WAVE-INTENT-MARK/.test(prompt) && /WHY-MARK/.test(prompt) ? 'saw' : 'blind')).join('\\n'), cost: 0.004, turns: 1, usage: { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 } });\n";
  const home = mkHome(runner), root = mkRepo();
  task(root, '01'); task(root, '02', 'src/b.ts');
  const p1 = path.join(root, 'w', '01.md'); fs.writeFileSync(p1, fs.readFileSync(p1, 'utf8') + '\n## Why\nWHY-MARK\n');
  const p2 = path.join(root, 'w', '02.md'); fs.writeFileSync(p2, fs.readFileSync(p2, 'utf8').replace('role: coder', 'role: coder\nhaiku: skip'));
  fs.writeFileSync(path.join(root, 'w', 'INTENT.md'), 'WAVE-INTENT-MARK plan\n');
  const m = await mockServer(h => msg(h.usr.includes('src/b.ts') && !h.usr.includes('src/a.ts') ? blk(2, 22, 2, 'src/b.ts', 'b') + 'NOTES: ok' : blk(5, 55) + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w', '--agent', 'mock', '--loop', 'v5', '--settle']);
    const r = res(root, '01'), r2 = res(root, '02');
    assert.equal(fs.existsSync(path.join(root, 'w', 'INTENT.result.json')), false, 'INTENT.md is not a task');
    assert.equal(r.v5.haiku.verdict, 'PASS', out); assert.equal(r.v5.haiku.note, 'saw', 'Haiku saw intent + why');
    assert.equal(r2.v5.haiku.verdict, 'SKIP'); assert.match(out, /02\s+.*haiku skipped/);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e v5: failing draft gets ONE own fix round, is kept (not rejected), Haiku repairs it (FIXED) and it lands', async () => {
  const home = mkHome(FIX_RUNNER), root = mkRepo();
  task(root, '01');
  const m = await mockServer(h => h.kind === 'fix' ? msg(blk(6, 'BAD', 'BAD') + 'NOTES: tried') : msg(blk(6, 'BAD') + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v5', '--settle']);
    const r = res(root, '01');
    assert.equal(m.reqs.filter(x => x.kind === 'fix').length, 1, 'exactly one own fix round');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 800));
    assert.equal(r.v5.haiku.verdict, 'FIXED'); assert.equal(r.v5.haiku.edited, true); assert.equal(r.v5.fixRounds, 1);
    assert.match(src(root), /line6 = 7;/); assert.doesNotMatch(src(root), /BAD/);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e v5: Haiku ESCALATE keeps the draft and says why', async () => {
  const runner = "export default async () => ({ ok: true, text: 'TASK 01: ESCALATE - WRONG: cannot fix. TRIED: x. SUGGEST: y', cost: 0.003, turns: 1, usage: { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 } });\n";
  const home = mkHome(runner), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg(blk(6, 'BAD') + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v5', '--settle']);
    const r = res(root, '01');
    assert.equal(r.status, 'ESCALATE', out);
    assert.match(r.v3.note, /cannot fix/); assert.equal(r.v5.haiku.verdict, 'ESCALATE');
    assert.ok(r.add >= 1, 'draft kept'); assert.ok(r.verify && r.verify.pass === false);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e v5 (T4): the failing check output is in the ESCALATE note for the lead', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg(blk(6, 'BAD') + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v5', '--settle'], { loopV5: { haikuGroup: false, fixRounds: 0 } });
    const r = res(root, '01');
    assert.equal(r.status, 'ESCALATE', out);
    assert.match(r.v3.note, /FAILING CHECK OUTPUT[\s\S]*BAD marker in src\/a\.ts/);
    assert.equal(m.reqs.filter(x => /Goal: change/.test(x.usr)).length, 1);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e v5 (T1): tool-call markup in the closing answer is served as reads, then the edits are taken (no NO_EDITS)', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01', 'src/a.ts', 'on');
  const TC = i => `<tool_call>\n<function=read_file>\n<parameter=path>src/a.ts</parameter>\n<parameter=start_line>${i}</parameter>\n<parameter=end_line>${i + 3}</parameter>\n</function>\n</tool_call>`;
  let n = 0;
  const m = await mockServer(() => { n++; return n <= 6 ? msg(TC(n)) : msg(blk(5, 55) + 'NOTES: ok'); });
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v5', '--settle'], { loopV5: { writerExploreCalls: 1, graceReads: 5 } });
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 600));
    assert.match(src(root), /line5 = 55/);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e: --loop v4 is still selectable and unchanged (candidates + judge, no v5 block)', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01');
  const m = await mockServer(h => h.kind === 'review' ? msg('VERDICT: PASS\nFINDINGS: none\nSUMMARY: fine') : h.kind === 'judge' ? msg('PICK: 1\nCONFIDENCE: high\nREASONS: ok\nPATCH: none') : msg(blk(5, 55) + 'NOTES: ok'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v4', '--settle']);
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out); assert.ok(r.v4 && !r.v5); assert.ok(m.reqs.some(x => x.kind === 'judge'));
  } finally { m.srv.close(); clean(home, root); }
});

test('cleanCheckOutput: node child_process stack is stripped, first FAIL line leads, 30 lines max', () => {
  const raw = 'node:internal/child_process:1\n  throw err;\n  ^\nError: Command failed: node x.mjs\n    at checkExecSyncError (node:child_process:900:11)\n    at execSync (node:child_process:972:15)\n{\n  status: 1,\n  signal: null,\n}\nok 1 setup\nFAIL taxes: expected 0.3 got 0.2\n' + Array.from({ length: 50 }, (_, i) => 'detail ' + i).join('\n');
  const c = v5.cleanCheckOutput(raw);
  assert.match(c, /^FAIL taxes: expected 0.3 got 0.2/); assert.doesNotMatch(c, /checkExecSyncError|node:internal|status: 1/);
  assert.ok(c.split('\n').length <= 30);
  assert.match(v5.failingChecksText([{ command: 'c', verdict: 'FAIL', detail: raw }]), /c ->\nFAIL taxes/);
});

test('e2e v5: malformed edit blocks get ONE format retry that names the problem, counted in v5.formatRetries', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01');
  let n = 0;
  const m = await mockServer(() => { n++; return n === 1 ? msg('FILE: src/a.ts\n<<<<<<< SEARCH\nconst line5 = 5;\n=======\nconst line5 = 55;\n') : msg(blk(5, 55) + 'NOTES: ok'); });
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v5', '--settle'], { loopV5: { haikuGroup: false } });
    const r = res(root, '01');
    assert.equal(r.status, 'OK', out + JSON.stringify(r).slice(0, 600)); assert.equal(r.v5.formatRetries, 1);
    assert.match(JSON.stringify(m.reqs[1].body.messages), /malformed[\s\S]*unterminated/); assert.match(out, /format retry x1/);
  } finally { m.srv.close(); clean(home, root); }
});

test('e2e v5: "NOTHING TO CHANGE" is recorded as NOOP with the writer justification, not ESCALATE/NO_EDITS', async () => {
  const home = mkHome(PASS_RUNNER), root = mkRepo();
  task(root, '01');
  const m = await mockServer(() => msg('NOTES: NOTHING TO CHANGE: line5 already equals 5 as the goal asks'));
  try {
    const out = await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--loop', 'v5', '--settle'], { loopV5: { haikuGroup: false } });
    const r = res(root, '01');
    assert.equal(r.status, 'NOOP', out + JSON.stringify(r).slice(0, 600)); assert.equal(r.v3.verdict, 'NOOP');
    assert.match(r.v3.note, /already equals 5/); assert.match(out, /NOOP: writer says nothing to change/);
    assert.equal(m.reqs.filter(x => /Goal: change/.test(x.usr)).length, 1, 'no format retry for an explicit nothing-to-change');
  } finally { m.srv.close(); clean(home, root); }
});

test('groupStream: no wave barrier, finished tasks batch within the window, groupMax flushes early', async () => {
  const c5 = await import('../bin/chainv5.mjs');
  const dir = tmp('v5gs-');
  try {
    const seen = [];
    const D = { parseTask: () => ({ meta: {}, body: '' }), paths: t => ({ result: path.join(dir, path.basename(t) + '.json'), diff: '', conv: '', out: '' }), save: (p, r) => seen.push(r) };
    const P = { o: {}, o5: { groupMax: 2, groupWindowSec: 0.15, haikuGroup: true }, haikuSem: { run: f => f() }, dir };
    const mk = n => { const t = path.join(dir, n + '.md'); fs.writeFileSync(t, 'x'); return { task: t, status: 'OK', role: 'coder', edits: [{}], v5: { state: 'checked' } }; };
    const rs = ['a', 'b', 'c'].map(mk);
    const s = c5.groupStream(D, {}, P, dir, 'ag', () => {});
    s.add(rs[0]); s.add(rs[1]); // groupMax 2: a+b launch at once, before any drain
    await new Promise(r => setTimeout(r, 60));
    assert.equal(rs[0].v5.haiku?.group, rs[1].v5.haiku?.group); assert.ok(rs[0].v5.haiku?.group, 'batch launched without waiting for c');
    s.add(rs[2]); // alone: flushed by the window, not by drain
    await new Promise(r => setTimeout(r, 400));
    assert.ok(rs[2].v5.haiku?.group); assert.notEqual(rs[2].v5.haiku.group, rs[0].v5.haiku.group);
    await s.drain();
  } finally { clean(dir); }
});
