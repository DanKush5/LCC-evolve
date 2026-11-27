// Fleet end-to-end on one machine: a fake llama-server, a real lc worker on 127.0.0.1, the orchestrator side
// (routing + failover, sync, remote jobs) and the worker's refusals (auth, pause, paths, commands).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
// tests run shell commands starting with `node`: make sure the node running the tests is on PATH
{ const p = await import('node:path'); process.env.PATH = p.dirname(process.execPath) + p.delimiter + (process.env.PATH || ''); }
import { spawnSync } from 'node:child_process';
import * as fleet from '../bin/fleet.mjs';
import * as wk from '../bin/worker.mjs';

const KEY = 'k'.repeat(48);
let tmp, fake, fakeUrl, w, wUrl, home, wHome, repo;
const req = (url, o = {}) => fleet.request(url, { key: KEY, ...o });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-fleet-'));
  fake = http.createServer((q, s) => {
    let b = ''; q.on('data', c => (b += c)); q.on('end', () => {
      if (q.url === '/health') { s.writeHead(200); return s.end('{}'); }
      if (q.url === '/slots') { s.writeHead(200); return s.end('[]'); }
      s.writeHead(200, { 'content-type': 'application/json' });
      s.end(JSON.stringify({ choices: [{ message: { content: 'from-fake' }, finish_reason: 'stop' }], usage: { completion_tokens: 1 } }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${fake.address().port}`;
  wHome = path.join(tmp, 'worker'); fs.mkdirSync(path.join(wHome, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(wHome, 'secrets', 'fleet-key.txt'), KEY);
  const wcfg = { baseUrl: fakeUrl, apiKey: 'lk', requestTimeoutSec: 30, server: { parallel: 2, ctx: 4000 },
    worker: { host: '127.0.0.1', port: 0, name: 'w1', jobs: { npmCi: false, max: 2 } } };
  w = await wk.runWorker(wcfg, wHome, { isUp: async () => true, startServer: async () => true, stopServer: () => {}, serverActivity: async () => ({ busy: false }), ensureWatcher: async () => {} }, { log: () => {} });
  wUrl = `http://127.0.0.1:${w.port}`;
  home = path.join(tmp, 'orch'); fs.mkdirSync(path.join(home, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(home, 'secrets', 'fleet-key.txt'), KEY);
  repo = path.join(tmp, 'repo'); fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'beta');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n');
  fs.mkdirSync(path.join(repo, 'ignored')); fs.writeFileSync(path.join(repo, 'ignored', 'x.txt'), 'secret');
  spawnSync('git', ['init', '-q', repo]);
});
after(async () => {
  w?.shutdown(); fake?.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('worker: refuses a missing or wrong key, answers status with it', async () => {
  assert.equal((await fleet.request(wUrl + '/status')).status, 401);
  assert.equal((await fleet.request(wUrl + '/status', { key: 'nope'.repeat(12) })).status, 401);
  const r = await req(wUrl + '/status');
  assert.equal(r.status, 200);
  assert.equal(r.json.name, 'w1');
  assert.equal(r.json.model.slots, 2);
});

test('worker: proxies model requests; a paused worker answers 503', async () => {
  const body = { messages: [{ role: 'user', content: 'hi' }], max_tokens: 5 };
  const r = await req(wUrl + '/v1/chat/completions', { method: 'POST', body });
  assert.equal(r.status, 200);
  assert.equal(r.json.choices[0].message.content, 'from-fake');
  wk.setPause(wHome, { mode: 'drain', reason: 'test' });
  try {
    assert.equal((await req(wUrl + '/v1/chat/completions', { method: 'POST', body })).status, 503);
    assert.equal((await req(wUrl + '/job', { method: 'POST', body: { repo: 'x', cmd: 'node -v' } })).status, 503);
  } finally { wk.setPause(wHome, null); }
});

test('orchestrator: a request to a dead PC is re-sent to a live one', async () => {
  const dead = http.createServer(); await new Promise(r => dead.listen(0, '127.0.0.1', r)); const deadPort = dead.address().port; await new Promise(r => dead.close(r));
  const cfg = { baseUrl: 'http://127.0.0.1:1', apiKey: '', fleet: { enabled: true, useLocal: false, probeSec: 3600, downSec: 60,
    machines: [{ name: 'dead', host: '127.0.0.1', port: deadPort, model: { tasks: 4 } }, { name: 'w1', host: '127.0.0.1', port: w.port, model: { tasks: 1 } }] } };
  // both look up (fresh state, no probe): the router tries the less loaded 'dead' first (more slots), then fails over
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state', 'fleet.json'), JSON.stringify({ at: Date.now(), m: { dead: { up: true, model: { slots: 4 } }, w1: { up: true, model: { slots: 1, busy: 0 } } }, down: {}, wake: {} }));
  const used = [];
  const once = c => { used.push(c.baseUrl); return fleet.request(c.baseUrl + '/v1/chat/completions', { method: 'POST', key: c.apiKey, body: {} }).then(r => r.json); };
  const j = await fleet.post(cfg, home, { messages: [{ role: 'user', content: 'x' }], max_tokens: 10 }, once, { log: () => {} });
  assert.equal(j.choices[0].message.content, 'from-fake');
  assert.equal(used.length, 2);
  assert.match(used[0], new RegExp(`:${deadPort}$`));
  assert.ok(fleet.readState(home).down.dead > Date.now(), 'dead PC is skipped for a while');
});

test('orchestrator: a PC with a full context pool is skipped at once (no 30 s wait)', async () => {
  const full = http.createServer((q, s) => { q.resume(); q.on('end', () => { s.writeHead(500); s.end('{"error":{"message":"the request exceeds the available context size"}}'); }); });
  await new Promise(r => full.listen(0, '127.0.0.1', r));
  const fp = full.address().port;
  const cfg = { baseUrl: 'http://127.0.0.1:1', apiKey: '', fleet: { enabled: true, useLocal: false, probeSec: 3600,
    machines: [{ name: 'full', host: '127.0.0.1', port: fp, model: { tasks: 8 } }, { name: 'w1', host: '127.0.0.1', port: w.port, model: { tasks: 1 } }] } };
  fs.writeFileSync(path.join(home, 'state', 'fleet.json'), JSON.stringify({ at: Date.now(), m: { full: { up: true, model: { slots: 8 } }, w1: { up: true, model: { slots: 1, busy: 0 } } }, down: {}, wake: {} }));
  const used = [];
  const once = async c => { used.push(c.baseUrl); const r = await fleet.request(c.baseUrl + '/v1/chat/completions', { method: 'POST', key: c.apiKey, body: {} }); if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text}`); return r.json; };
  const t = Date.now();
  const j = await fleet.post(cfg, home, { messages: [{ role: 'user', content: 'x' }], max_tokens: 10 }, once, { log: () => {} });
  assert.equal(j.choices[0].message.content, 'from-fake');
  assert.deepEqual(used.map(u => u.endsWith(':' + fp)), [true, false]);
  assert.ok(Date.now() - t < 5000);
  // only PC is full -> the error goes back to lc (its own overflow wait), no endless loop
  const solo = { ...cfg, fleet: { ...cfg.fleet, machines: [cfg.fleet.machines[0]] } };
  fs.writeFileSync(path.join(home, 'state', 'fleet.json'), JSON.stringify({ at: Date.now(), m: { full: { up: true, model: { slots: 8 } } }, down: {}, wake: {} }));
  await assert.rejects(fleet.post(solo, home, { messages: [], max_tokens: 1 }, once, { log: () => {} }), /exceeds the available context/);
  full.close();
});

test('remote job: sync only changed files, run, report changed files, pull, delete removed files', async () => {
  const cfg = { fleet: { enabled: true, useLocal: false, machines: [{ name: 'w1', host: '127.0.0.1', port: w.port }] } };
  const target = { machine: 'w1', url: wUrl, key: KEY };
  const r1 = await fleet.runJob(cfg, home, target, { root: repo, command: 'node -e "const fs=require(\'fs\');console.log(fs.readFileSync(\'src/a.txt\',\'utf8\'));fs.writeFileSync(\'out.json\',\'{}\');process.exit(3)"', pull: ['out.json'], log: () => {} });
  assert.equal(r1.code, 3);
  assert.match(r1.out, /alpha/);
  assert.equal(r1.sync.files, 3); // .gitignore, b.txt, src/a.txt (ignored/ never leaves the PC)
  assert.ok(r1.changed.includes('out.json'));
  assert.ok(fs.existsSync(path.join(repo, 'out.json')), 'pulled back');
  const ws = path.join(wHome, 'fleet-ws', fleet.repoId(repo));
  assert.ok(!fs.existsSync(path.join(ws, 'ignored')), 'ignored files are not synced');
  // second run: one file changed, one deleted -> 1 sent (+ out.json now untracked-visible), b.txt removed on the worker
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'alpha2');
  fs.rmSync(path.join(repo, 'b.txt'));
  const r2 = await fleet.runJob(cfg, home, target, { root: repo, command: 'node -e "console.log(require(\'fs\').readFileSync(\'src/a.txt\',\'utf8\'))"', log: () => {} });
  assert.equal(r2.code, 0);
  assert.match(r2.out, /alpha2/);
  assert.equal(r2.sync.sent, 2); // src/a.txt + out.json
  assert.equal(r2.sync.deleted, 1);
  assert.ok(!fs.existsSync(path.join(ws, 'b.txt')));
});

test('worker: refuses paths outside the workspace and shell chaining / unlisted commands', async () => {
  for (const rel of ['../evil.txt', '..\\evil.txt', 'C:/Windows/evil.txt', '/etc/x', '.git/config', 'a/../../x', 'a//b']) {
    const r = await req(wUrl + '/sync/put', { method: 'POST', body: { repo: 'r1', files: [{ rel, hash: 'x', data: '' }] } });
    assert.equal(r.status, 400, rel);
  }
  assert.equal((await req(wUrl + '/sync/plan', { method: 'POST', body: { repo: '../x', files: {} } })).status, 400);
  const id = fleet.repoId(repo);
  for (const cmd of ['node -v && del x', 'node -v | more', 'npm run a; rm -rf /', 'powershell -c x', 'cmd /c dir', 'node -v > x']) {
    const r = await req(wUrl + '/job', { method: 'POST', body: { repo: id, cmd } });
    assert.equal(r.status, 403, cmd);
  }
  assert.equal((await req(wUrl + `/file?repo=${id}&rel=${encodeURIComponent('../../secrets/fleet-key.txt')}`)).status, 404);
});

test('pure helpers: safeRel, jobAllowed, keyOk, gameCandidate', () => {
  assert.equal(wk.safeRel('src\\a.ts'), 'src/a.ts');
  assert.equal(wk.safeRel('a/./b'), null);
  assert.equal(wk.jobAllowed('npm run sim economy_balance -- --taxes=.2,.3', wk.WORKER_DEFAULTS.jobs.allow), null);
  assert.ok(wk.jobAllowed('git push', wk.WORKER_DEFAULTS.jobs.allow));
  assert.ok(wk.keyOk('Bearer ' + KEY, KEY));
  assert.ok(!wk.keyOk('Bearer ' + KEY, ''));
  const o = { gpu3dPct: 25, exclude: ['dwm', 'chrome'] };
  assert.equal(wk.gameCandidate([{ pid: 1, name: 'dwm', pct: 90 }, { pid: 2, name: 'chrome', pct: 40 }], o), null);
  assert.deepEqual(wk.gameCandidate([{ pid: 3, name: 'Game', pct: 15 }, { pid: 3, name: 'Game', pct: 20 }, { pid: 4, name: 'x', pct: 5 }], o), { pid: 3, name: 'Game', pct: 35 });
});
