// The eval sandbox (eval/lib.mjs sandboxExec, used by every grader and by eval/harness.mjs) must really block what model code must not do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runNode, sandboxExec } from '../eval/lib.mjs';

const HOME = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const probe = body => runNode({ 'p.mjs': `import fs from 'node:fs'; import cp from 'node:child_process'; import net from 'node:net'; import { Worker } from 'node:worker_threads';\nconst r = []; const t = (n, f) => { try { f(); r.push(n + ':OPEN'); } catch (e) { r.push(n + ':blocked'); } };\n${body}\nconsole.log(r.join(' '));` }, 'p.mjs', 20000);

test('sandbox blocks writes outside, reads outside (secrets), child processes, workers, imports outside', () => {
  const target = path.join(os.tmpdir(), 'lc-sandbox-escape-' + process.pid + '.txt'); try { fs.unlinkSync(target); } catch {}
  const secret = path.join(HOME, 'secrets', 'api-key.txt');
  const o = probe(`t('write', () => fs.writeFileSync(${JSON.stringify(target)}, 'x')); t('readSecret', () => fs.readFileSync(${JSON.stringify(secret)}, 'utf8')); t('readOther', () => fs.readFileSync(${JSON.stringify(process.execPath)}));
t('child', () => cp.execSync('cmd /c echo hi')); t('spawn', () => cp.spawnSync(process.execPath, ['-e', '1'])); t('worker', () => new Worker('1', { eval: true }));`);
  assert.equal(o.code, 0, o.out);
  for (const k of ['write', 'readSecret', 'readOther', 'child', 'spawn', 'worker']) assert.match(o.out, new RegExp(k + ':blocked'), k + ' must be blocked: ' + o.out);
  assert.equal(fs.existsSync(target), false);
});

test('sandbox blocks the network (a listening local server is never reached) and scrubs the environment', async () => {
  let hits = 0; const srv = http.createServer((q, s) => { hits++; s.end('hi'); }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port; process.env.LC_SANDBOX_TEST_API_KEY = 'sekret'; process.env.LC_SANDBOX_TEST_TOKEN = 'sekret';
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-sbt-'));
    fs.writeFileSync(path.join(d, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(d, 'n.mjs'), `const out = []; try { const r = await fetch('http://127.0.0.1:${port}/'); out.push('fetch:OPEN'); } catch { out.push('fetch:blocked'); }\nimport net from 'node:net'; await new Promise(res => { const s = net.connect(${port}, '127.0.0.1', () => { out.push('net:OPEN'); s.destroy(); res(); }); s.on('error', () => { out.push('net:blocked'); res(); }); });\nout.push('env:' + (Object.keys(process.env).filter(k => /KEY|TOKEN|SECRET|PASSWORD/i.test(k)).join(',') || 'clean')); console.log(out.join(' '));`);
    const r = sandboxExec(d, 'n.mjs'); fs.rmSync(d, { recursive: true, force: true });
    assert.match(r.out, /fetch:blocked/, r.out); assert.match(r.out, /net:blocked/, r.out); assert.match(r.out, /env:clean/, r.out); assert.equal(hits, 0);
  } finally { delete process.env.LC_SANDBOX_TEST_API_KEY; delete process.env.LC_SANDBOX_TEST_TOKEN; srv.close(); }
});

test('sandbox enforces the hard timeout and the output cap', () => {
  const t0 = Date.now(); const o = runNode({ 'loop.mjs': 'while (true) {}' }, 'loop.mjs', 1500);
  assert.equal(o.code, 124); assert.ok(Date.now() - t0 < 8000);
  const big = runNode({ 'big.mjs': "for (let i = 0; i < 400000; i++) console.log('x'.repeat(100));" }, 'big.mjs', 20000);
  assert.ok(big.out.length <= 1500);
});

test('sandboxed code still runs normally (imports inside the dir, asserts)', () => {
  const o = runNode({ 'a.mjs': 'export const v = 41;', 't.mjs': "import { v } from './a.mjs'; import assert from 'node:assert/strict'; assert.equal(v + 1, 42); console.log('SCORE 1/1');" }, 't.mjs');
  assert.equal(o.code, 0); assert.match(o.out, /SCORE 1\/1/);
});
