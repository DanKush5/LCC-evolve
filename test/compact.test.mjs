// Section-wise compaction: only old read/grep results of non-editable files and old reasoning are summarized.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planCompaction, applyCompaction, sectionReplacement, sectionPrompt, estimateTokens, COMPACT_MARK } from '../bin/compact.mjs';

const big = (rel, s, e, n) => `${rel} lines ${s}-${e} of 400:\n` + Array.from({ length: n }, (_, i) => `line ${s + i}: const value${i} = compute(${i}); // padding padding padding`).join('\n');
const call = (id, name, args) => ({ role: 'assistant', content: '', reasoning_content: 'r'.repeat(900), tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const tool = (id, content) => ({ role: 'tool', tool_call_id: id, content });

function hist() {
  return [
    { role: 'system', content: 'sys' }, { role: 'user', content: 'brief: change helper in src/a.ts' },
    call('1', 'read_file', { path: 'src/b.ts' }), tool('1', big('src/b.ts', 1, 100, 100)),
    call('2', 'read_file', { path: 'src/a.ts' }), tool('2', big('src/a.ts', 1, 100, 100)),
    call('3', 'grep', { pattern: 'compute' }), tool('3', 'x'.repeat(2000)),
    call('4', 'read_file', { path: 'src/c.ts' }), tool('4', big('src/c.ts', 1, 100, 100)),
    call('5', 'read_file', { path: 'src/d.ts' }), tool('5', big('src/d.ts', 1, 100, 100)),
    call('6', 'run_command', { cmd: 'ls' }), tool('6', 'ok'),
  ];
}

test('plan: sections are old reads of non-allowed files, big greps and old reasoning; allowed files, user text, recent turns and short results stay', () => {
  const m = hist();
  const p = planCompaction(m, { allow: ['src/a.ts'], keepTurns: 2, thresholdTokens: 1000 });
  assert.ok(p.needed);
  const byIdx = Object.fromEntries(p.sections.map(s => [s.idx + ':' + s.kind, s]));
  assert.ok(byIdx['3:read'] && byIdx['3:read'].rel === 'src/b.ts');
  assert.ok(byIdx['7:grep']);
  assert.ok(byIdx['9:read'], 'c.ts read is older than the last 2 turns');
  assert.ok(byIdx['2:reasoning'] && byIdx['4:reasoning'], 'old reasoning blocks');
  assert.ok(!p.sections.some(s => s.idx === 5), 'the read of the file the task may edit is never touched');
  assert.ok(!p.sections.some(s => s.idx < 2), 'system and brief are never touched');
  assert.ok(!p.sections.some(s => s.idx >= 10), 'the last 2 assistant turns and their results stay whole');
  assert.ok(!p.sections.some(s => m[s.idx].role === 'user'));
  assert.ok(!planCompaction(m, { allow: [], keepTurns: 2, thresholdTokens: 10 ** 9 }).needed, 'below the threshold nothing is needed');
});

test('apply replaces exactly the listed sections and nothing else', () => {
  const m = hist();
  const p = planCompaction(m, { allow: ['src/a.ts'], keepTurns: 2, thresholdTokens: 1000 });
  const sums = new Map(p.sections.map(s => [s.idx, sectionReplacement(s, 'short summary')]));
  const out = applyCompaction(m, sums);
  assert.equal(out.length, m.length);
  out.forEach((x, i) => { if (!sums.has(i)) assert.equal(x, m[i], 'untouched message ' + i + ' is the same object'); });
  assert.ok(out[3].content.startsWith(COMPACT_MARK) && out[3].content.includes('src/b.ts lines 1-100') && out[3].tool_call_id === '1');
  assert.ok(out[2].reasoning_content.startsWith(COMPACT_MARK) && out[2].tool_calls.length === 1 && out[2].content === '');
  assert.equal(out[5].content, m[5].content, 'allowed file read verbatim');
  assert.ok(estimateTokens(out) < estimateTokens(m) * 0.5);
  // already compacted sections are not planned again
  assert.equal(planCompaction(out, { allow: ['src/a.ts'], keepTurns: 2, thresholdTokens: 1 }).sections.filter(s => s.kind !== 'grep').length <= 1, true);
  assert.equal(m[3].content.startsWith(COMPACT_MARK), false, 'input not mutated');
});

test('section prompts carry the section only', () => {
  const p = planCompaction(hist(), { allow: [], keepTurns: 2, thresholdTokens: 1 });
  const rd = p.sections.find(s => s.kind === 'read'), re = p.sections.find(s => s.kind === 'reasoning');
  const pr = sectionPrompt(rd, 'Fix the helper'), pq = sectionPrompt(re, 'Fix the helper');
  assert.match(pr[0].content, /ONE tool result/); assert.match(pr[1].content, /Fix the helper/); assert.match(pr[1].content, new RegExp(rd.title.replace('.', '\\.')));
  assert.match(pq[0].content, /reasoning/);
});

// ---- end to end against a mock server ----
const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function mkHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lccmp-home-')));
  for (const d of ['bin', 'prompts', 'vm']) fs.cpSync(path.join(REAL, d), path.join(home, d), { recursive: true });
  if (fs.existsSync(path.join(REAL, 'config'))) {
    fs.cpSync(path.join(REAL, 'config'), path.join(home, 'config'), { recursive: true });
  }
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const userJson = path.join(home, 'state', 'user.json');
  fs.writeFileSync(userJson, '{}');
  process.env.LC_USER_CONFIG = userJson;
  return home;
}
function mkRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lccmp-repo-')));
  fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, 'w'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), Array.from({ length: 60 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'src', 'b.ts'), Array.from({ length: 200 }, (_, i) => `export function helper${i}(x: number) { return x * ${i} + 1; } // padding padding`).join('\n') + '\n');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}
const msg = (content, extra = {}, finish = 'stop') => ({ choices: [{ message: { content, ...extra }, finish_reason: finish }], usage: { completion_tokens: 10, prompt_tokens: 100 } });
const tc = (n, args) => msg('', { reasoning_content: 'thinking '.repeat(150), tool_calls: [{ id: 'c' + n, type: 'function', function: { name: 'read_file', arguments: JSON.stringify(args) } }] }, 'tool_calls');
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
const runLc = (home, root, url, args, cfg) => new Promise(resolve => {
  const p = spawn(process.execPath, [path.join(home, 'bin', 'lc.mjs'), ...args], { cwd: root, env: { ...process.env, LC_BASE_URL: url, LC_CFG: JSON.stringify({ loop: 'v2', ...cfg }), LC_USER_CONFIG: process.env.LC_USER_CONFIG } });
  let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d); p.on('close', () => resolve(out));
});

test('lc: history past the threshold is compacted section by section; the allowed file stays verbatim and the edit lands', async () => {
  const home = mkHome(), root = mkRepo();
  fs.writeFileSync(path.join(root, 'w', '01.md'), '---\nrole: coder\nexplore: on\nthink: off\nallow: src/a.ts\n---\nChange line 5 of src/a.ts to 55 (helpers live in src/b.ts).\n');
  const m = await mockServer((body, n) => {
    if (!body.messages) return {};
    if (!body.tools) return msg('SUMMARY: helper0..helper99 are exported functions x*i+1');
    const k = body.messages.filter(x => x.role === 'assistant').length;
    if (k === 0) return tc(n, { path: 'src/b.ts', start_line: 1, end_line: 100 });
    if (k === 1) return tc(n, { path: 'src/a.ts', start_line: 1, end_line: 20 });
    if (k === 2) return tc(n, { path: 'src/b.ts', start_line: 101, end_line: 200 });
    if (k === 3) return tc(n, { path: 'src/b.ts', start_line: 1, end_line: 100 }); // a re-read of a compacted range must be allowed again
    return msg('FILE: src/a.ts\n<<<<<<< SEARCH\nconst line5 = 5;\n=======\nconst line5 = 55;\n>>>>>>> REPLACE\nNOTES: ok');
  });
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--no-review', '--no-learn'], { compact: { enabled: true, thresholdTokens: 1500, keepTurns: 1, minToolChars: 800, minReasoningChars: 500 }, explore: { maxCalls: 10, maxReadLines: 100 } });
    const r = JSON.parse(fs.readFileSync(path.join(root, 'w', '01.result.json'), 'utf8'));
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 500));
    assert.ok(r.compactions >= 1, 'compacted at least once');
    assert.ok(r.compactTokensSaved > 500);
    const summReq = m.reqs.filter(x => !x.tools && x.messages);
    assert.ok(summReq.length >= 2, 'one small call per section');
    for (const s of summReq) assert.ok(s.messages.length === 2 && JSON.stringify(s.messages).length < 30000);
    const last = m.reqs.filter(x => x.messages && x.tools).pop();
    const toolMsgs = last.messages.filter(x => x.role === 'tool').map(x => x.content); if (process.env.DBG) console.log(JSON.stringify(toolMsgs.map(c => c.slice(0, 120))));
    assert.ok(toolMsgs.some(c => c.startsWith('[compacted] src/b.ts lines 1-100')), 'old read of the non-editable file was summarized');
    assert.ok(toolMsgs.some(c => /^src\/a\.ts lines 1-20 of 61:\nconst line1 = 1;/.test(c)), 'the editable file read stays byte for byte');
    assert.ok(toolMsgs.some(c => /^src\/b\.ts lines 1-100 of 201:/.test(c) && /helper99/.test(c)), 're-reading a compacted range is served again');
    assert.equal(r.blocks, 1);
  } finally { m.srv.close(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});
