// GUI fleet endpoints + validation (no real network: machines point at closed 127.0.0.1 ports)
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let tmpDir, server, base;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcguif-'));
  process.env.LC_USER_CONFIG = path.join(tmpDir, 'user.json');
  fs.cpSync(path.join(__dirname, '..', 'config'), path.join(tmpDir, 'config'), { recursive: true });
  const { createGuiServer } = await import('../bin/gui.mjs');
  server = createGuiServer({ home: tmpDir, token: 'tok123', onActivity() {} });
  await new Promise(r => { server.listen(0, '127.0.0.1'); server.once('listening', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server?.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  delete process.env.LC_USER_CONFIG;
});

const call = async (method, p, body, headers = { 'x-lc-token': 'tok123' }) => {
  const res = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json() };
};
const machine = o => ({ name: 'gpu-pc', host: '127.0.0.1', port: 1, ...o });
const put = fleet => call('PUT', '/api/user', { fleet });

describe('GUI fleet', () => {
  it('requires the token on the new endpoints', async () => {
    for (const [m, p] of [['GET', '/api/fleet'], ['POST', '/api/fleet/wake'], ['POST', '/api/fleet/key'], ['POST', '/api/worker/start']]) {
      assert.equal((await call(m, p, m === 'POST' ? {} : null, {})).status, 401, p);
    }
  });
  it('GET /api/fleet with fleet off', async () => {
    const r = await call('GET', '/api/fleet');
    assert.equal(r.status, 200);
    assert.equal(r.json.enabled, false);
    assert.equal(r.json.role, 'single');
    assert.deepEqual(r.json.status, []);
  });
  it('rejects duplicate machine name, bad MAC, bad quietHours; writes nothing', async () => {
    const r = await put({ enabled: true, machines: [machine({}), machine({ mac: 'xyz' })], wake: { quietHours: '25:00-07:00' } });
    assert.equal(r.status, 400);
    const keys = r.json.errors.map(e => e.key);
    assert.ok(keys.includes('fleet.machines[1].name'));
    assert.ok(keys.includes('fleet.machines[1].mac'));
    assert.ok(keys.includes('fleet.wake.quietHours'));
    assert.ok(r.json.errors.every(e => e.msg.length > 20));
    assert.equal(fs.existsSync(process.env.LC_USER_CONFIG) && 'fleet' in JSON.parse(fs.readFileSync(process.env.LC_USER_CONFIG, 'utf8')), false);
  });
  it('rejects empty name/host, bad port, bad route, non-positive numbers', async () => {
    const r = await put({ machines: [{ name: '', host: '', port: 70000 }], jobs: { route: 'x', timeoutSec: 0 } });
    assert.equal(r.status, 400);
    const keys = r.json.errors.map(e => e.key);
    for (const k of ['fleet.machines[0].name', 'fleet.machines[0].host', 'fleet.machines[0].port', 'fleet.jobs.route', 'fleet.jobs.timeoutSec']) assert.ok(keys.includes(k), k);
  });
  it('rejects bad worker settings', async () => {
    const r = await call('PUT', '/api/user', { worker: { port: 0, jobs: { max: 0 } } });
    assert.equal(r.status, 400);
    assert.ok(r.json.errors.some(e => e.key === 'worker.port'));
  });
  it('saves a valid orchestrator config and reports status (machine down, no network)', async () => {
    const r = await put({ enabled: true, useLocal: false, machines: [machine({ mac: 'AA-BB-CC-DD-EE-FF' })], wake: { quietHours: '23:00-07:00' }, jobs: { route: 'auto' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.fleet.machines[0].name, 'gpu-pc');
    const s = await call('GET', '/api/fleet');
    assert.equal(s.json.role, 'orchestrator');
    assert.equal(s.json.status[0].name, 'gpu-pc');
    assert.equal(s.json.status[0].up, false);
    assert.equal(s.json.status[0].canWake, true);
  });
  it('wake rejects a machine without MAC and unknown names', async () => {
    const r = await call('POST', '/api/fleet/wake', { name: 'nope' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /MAC/);
  });
  it('key endpoint returns path and created flag, never the key', async () => {
    const r = await call('POST', '/api/fleet/key', {});
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.json).sort(), ['created', 'file']);
    const secret = fs.readFileSync(r.json.file, 'utf8').trim();
    assert.ok(secret.length >= 32);
    assert.equal(JSON.stringify(r.json).includes(secret), false);
    assert.equal((await call('POST', '/api/fleet/key', {})).json.created, false);
    assert.equal(JSON.stringify((await call('GET', '/api/fleet')).json).includes(secret), false);
  });
  it('worker endpoints reject unknown sub', async () => {
    const r = await call('POST', '/api/worker/explode', {});
    assert.equal(r.status, 404);
    assert.match(r.json.error, /start, pause, stop, resume/);
  });
});
