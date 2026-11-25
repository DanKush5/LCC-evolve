// End-to-end loop paths against a MOCK chat server (no local model): clean closing call after the explore budget,
// truncated-answer salvage, compact `lc reply` retries. Runs a copy of bin/ in a throw-away home so the real queue/state are untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = process.env.LC_ENTRY || 'lc.mjs';

function mkHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcmock-home-')));
  fs.cpSync(path.join(REAL, 'bin'), path.join(home, 'bin'), { recursive: true });
  fs.cpSync(path.join(REAL, 'prompts'), path.join(home, 'prompts'), { recursive: true });
  fs.cpSync(path.join(REAL, 'vm'), path.join(home, 'vm'), { recursive: true });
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcmock-repo-')));
  fs.mkdirSync(path.join(root, 'src')); fs.mkdirSync(path.join(root, 'w'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), Array.from({ length: 60 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}
const block = (n, to) => `FILE: src/a.ts\n<<<<<<< SEARCH\nconst line${n} = ${n};\n=======\nconst line${n} = ${to};\n>>>>>>> REPLACE\n`;
const msg = (content, extra = {}, finish = 'stop') => ({ choices: [{ message: { content, ...extra }, finish_reason: finish }], usage: { completion_tokens: 10, prompt_tokens: 100 } });

function mockServer(handler) {
  const reqs = [];
  const srv = http.createServer((q, r) => {
    if (q.url === '/health') { r.writeHead(200); r.end('ok'); return; }
    const ch = []; q.on('data', c => ch.push(c));
    q.on('end', () => {
      if (q.url !== '/v1/chat/completions') { r.writeHead(200, { 'content-type': 'application/json' }); r.end('{}'); return; }
      let body = {}; try { body = JSON.parse(Buffer.concat(ch).toString('utf8')); } catch {}
      reqs.push(body);
      const out = handler(body, reqs.length);
      r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(out));
    });
  });
  return new Promise(res => srv.listen(0, '127.0.0.1', () => res({ srv, reqs, url: 'http://127.0.0.1:' + srv.address().port })));
}
function runLc(home, root, url, args, cfg) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(home, 'bin', ENTRY), ...args], { cwd: root, env: { ...process.env, LC_BASE_URL: url, LC_CFG: JSON.stringify({ loop: 'v2', ...(cfg || {}) }), LC_USER_CONFIG: process.env.LC_USER_CONFIG } });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => resolve(out));
  });
}
const result = (root, f) => JSON.parse(fs.readFileSync(path.join(root, 'w', f + '.result.json'), 'utf8'));
const cleanup = (...d) => d.forEach(x => fs.rmSync(x, { recursive: true, force: true }));

test('explore budget exhausted: ONE clean closing call (brief + reads digest, no tool turns) and the edit lands', async () => {
  const home = mkHome(), root = mkRepo();
  fs.writeFileSync(path.join(root, 'w', '01.md'), '---\nrole: coder\nexplore: on\nthink: off\nallow: src/a.ts\n---\nChange line 5 to 55.\n');
  const m = await mockServer((body, n) => {
    if (body.tools) { const s = (n - 1) * 10 + 1; return msg('', { tool_calls: [{ id: 'c' + n, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/a.ts', start_line: s, end_line: s + 9 }) } }] }, 'tool_calls'); }
    // tool-less closing calls: the old (poisoned) path would answer with tool markup; the clean prompt gets a real answer
    if (JSON.stringify(body.messages).includes('What you read while exploring')) return msg(block(5, 55) + 'NOTES: ok');
    return msg('<tool_call><function=read_file>');
  });
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--no-review', '--no-learn'], { explore: { maxCalls: 2, finalizeExtra: 0 } });
    const r = result(root, '01');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 400));
    assert.equal(r.blocks, 1);
    assert.equal(r.cleanFinal, 1);
    const last = m.reqs[m.reqs.length - 1];
    assert.ok(!last.tools);
    assert.equal(last.messages.length, 3, 'system + brief + digest/instruction');
    assert.ok(!last.messages.some(x => x.role === 'tool' || x.tool_calls), 'no tool turns in the closing prompt');
    assert.match(last.messages[2].content, /lines 1-20/);
  } finally { m.srv.close(); cleanup(home, root); }
});

test('truncated answer: complete blocks are kept, repeats collapse, the rest is requested once from a clean prompt', async () => {
  const home = mkHome(), root = mkRepo();
  fs.writeFileSync(path.join(root, 'w', '01.md'), '---\nrole: coder\nexplore: off\nthink: off\nallow: src/a.ts\n---\nChange lines 3, 7 and 9.\n');
  const wrap = t => '{"edits":"' + t.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
  const cut = block(3, 33) + block(3, 33) + block(7, 77) + 'FILE: src/a.ts\n<<<<<<< SEARCH\nconst line9 = 9;\n=======\nconst li'; // runaway repeat + a block cut mid-way
  const m = await mockServer((body, n) => n === 1 ? msg(wrap(cut), {}, 'length') : msg(block(9, 99) + 'NOTES: rest'));
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--no-review', '--no-learn'], {});
    const r = result(root, '01');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 400));
    assert.equal(r.blocks, 3);
    assert.deepEqual(r.salvaged, { first: 2, second: 1 });
    assert.equal(m.reqs.length, 2);
    assert.match(JSON.stringify(m.reqs[1].messages), /ONLY the remaining edit blocks/);
  } finally { m.srv.close(); cleanup(home, root); }
});

test('lc reply retry is compact: brief + previous change + feedback, not the whole old conversation', async () => {
  const home = mkHome(), root = mkRepo();
  fs.writeFileSync(path.join(root, 'w', '01.md'), '---\nrole: coder\nexplore: off\nthink: off\nallow: src/a.ts\n---\nChange line 4 to 44.\n');
  const BIG = 'PADDING '.repeat(5000); // 40 KB in the old answer
  let seen;
  const m = await mockServer((body, n) => { seen = body; return n === 1 ? msg(BIG + '\n' + block(4, 44) + 'NOTES: first') : msg(block(4, 45) + 'NOTES: fixed'); });
  try {
    await runLc(home, root, m.url, ['run', 'w/01.md', '--agent', 'mock', '--no-review', '--no-learn'], {});
    assert.equal(result(root, '01').status, 'OK');
    fs.writeFileSync(path.join(root, 'w', '02.md'), '---\nrole: coder\nexplore: off\nthink: off\nallow: src/a.ts\ncontinue: 01.conv.json\n---\nThe value must be 45, not 44.\n');
    await runLc(home, root, m.url, ['run', 'w/02.md', '--agent', 'mock', '--no-review', '--no-learn'], {});
    const r = result(root, '02');
    assert.equal(r.status, 'OK', JSON.stringify(r).slice(0, 400));
    assert.ok(r.continueCompact && r.continueCompact.toChars < r.continueCompact.fromChars / 2, JSON.stringify(r.continueCompact));
    const all = JSON.stringify(seen.messages);
    assert.ok(!all.includes('PADDING'), 'the 40 KB old answer is not replayed');
    assert.match(all, /Change line 4 to 44/); assert.match(all, /must be 45/); assert.match(all, /line4 = 44/);
  } finally { m.srv.close(); cleanup(home, root); }
});
