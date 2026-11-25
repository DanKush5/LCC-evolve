// Drain hold + graceful server restart (lc server drain-restart).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as coord from '../bin/coord.mjs';
import { drainRestart, parseEnvFlags, serverOverrides } from '../bin/lc.mjs';

const Q = { cap: 3, share: 3, maxAgeMs: 3600e3 };
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcd-')));

test('drain hold: queued tasks wait while it is set and start when it is released or expires', async () => {
  const home = tmp();
  coord.setDrain(home, { reason: 'bench', minutes: 5 });
  assert.equal(coord.readDrain(home).reason, 'bench');
  let got = null, info = null;
  const p = coord.acquireSlot(home, Q, { agent: 'a', task: 't1', root: '/r' }, w => { info = w; }).then(id => { got = id; });
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(got, null, 'no slot granted during the hold');
  assert.equal(info.hold, 'bench');
  assert.match(coord.loadSummary(home, Q).text, /DRAIN HOLD \(bench/);
  assert.equal(coord.queueState(home, Q.maxAgeMs).entries.filter(e => e.state === 'queued').length, 1, 'stays queued, does not fail');
  coord.clearDrain(home);
  await p;
  assert.ok(got);
  await coord.releaseSlot(home, got);
});

test('drain hold expires by itself', () => {
  const home = tmp();
  coord.setDrain(home, { reason: 'x', minutes: -1 });
  assert.equal(coord.readDrain(home), null);
});

test('parseEnvFlags and serverOverrides', () => {
  assert.deepEqual(parseEnvFlags(['server', '--env', 'A=1', '--parallel', '12', '--env', 'B=x=y']), { A: '1', B: 'x=y' });
  assert.throws(() => parseEnvFlags(['--env', 'nokey']));
  const cfg = { server: { env: { A: '0', C: '3' }, parallel: 8, ctx: 1 } };
  const o = serverOverrides(cfg, { env: { A: '9' }, parallel: '12' });
  assert.deepEqual(o.server.env, { A: '9', C: '3' });
  assert.equal(o.server.parallel, 12);
  assert.equal(o.server.ctx, 1);
  assert.equal(cfg.server.env.A, '0', 'original untouched');
});

test('drainRestart: waits for the running task, then restarts under maintenance, then releases the hold', async () => {
  let up = true;
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/health')) { res.statusCode = up ? 200 : 503; return res.end('{}'); }
    if (req.url.startsWith('/slots')) { res.setHeader('content-type', 'application/json'); return res.end('[{"id":0,"is_processing":false}]'); }
    res.statusCode = 404; res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const cfg = { baseUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'k', coordination: { maxActiveTasks: 3, maxPerAgentWhenBusy: 3 }, server: { exe: 'nothing/llama-server.exe' } };
  const HOME = tmp();
  try {
    const opts = { cap: 3, share: 3, maxAgeMs: 12 * 3600e3 };
    const running = await coord.acquireSlot(HOME, opts, { agent: 'lead', task: 'long', root: '/r' });
    const events = [];
    const mp = path.join(HOME, 'state', 'maintenance.json');
    const done = drainRestart(cfg, {
      home: HOME, reason: 'test', sleepMs: 100, quietSec: 0.2, log: () => {},
      stopFn: () => { events.push('stop:maint=' + fs.existsSync(mp)); up = false; },
      startFn: async () => { events.push('start:maint=' + fs.existsSync(mp)); up = true; return true; },
    });
    await new Promise(r => setTimeout(r, 400));
    assert.deepEqual(events, [], 'nothing restarted while a task runs');
    assert.ok(coord.readDrain(HOME), 'hold is set while draining');
    // a task submitted now queues instead of starting
    let late = null;
    const lp = coord.acquireSlot(HOME, opts, { agent: 'lead2', task: 'late', root: '/r' }).then(id => { late = id; });
    await new Promise(r => setTimeout(r, 1300));
    assert.equal(late, null);
    await coord.releaseSlot(HOME, running);
    assert.equal(await done, true);
    assert.deepEqual(events, ['stop:maint=true', 'start:maint=true']);
    assert.equal(fs.existsSync(mp), false, 'maintenance marker removed');
    assert.equal(coord.readDrain(HOME), null, 'hold released');
    await lp;
    assert.ok(late, 'the queued task starts after the release');
    await coord.releaseSlot(HOME, late);
  } finally {
    srv.close();
  }
});

test('drainRestart --hold keeps the exclusive window; a timeout restarts nothing and releases', async () => {
  const cfg = { baseUrl: 'http://127.0.0.1:1', apiKey: 'k', coordination: { maxActiveTasks: 3, maxPerAgentWhenBusy: 3 }, server: { exe: 'nothing/llama-server.exe' } };
  const HOME = tmp();
  try {
    let n = 0;
    // server down + no tasks: restarts at once, keeps the hold
    const ok = await drainRestart(cfg, { home: HOME, reason: 'bench', keepHold: true, holdMin: 5, sleepMs: 50, quietSec: 0.1, log: () => {}, stopFn: () => {}, startFn: async () => { n++; return true; } });
    assert.equal(ok, true); assert.equal(n, 1);
    assert.match(coord.readDrain(HOME).reason, /exclusive window/);
    coord.clearDrain(HOME);
    // a task that never ends: time out, no restart, hold gone
    const running = await coord.acquireSlot(HOME, { cap: 3, share: 3, maxAgeMs: 12 * 3600e3 }, { agent: 'lead', task: 'stuck', root: '/r' });
    const bad = await drainRestart(cfg, { home: HOME, reason: 'x', maxWaitMin: 0.02, sleepMs: 200, quietSec: 0.2, log: () => {}, stopFn: () => { n += 10; }, startFn: async () => { n += 100; return true; } });
    assert.equal(bad, false); assert.equal(n, 1);
    assert.equal(coord.readDrain(HOME), null);
    await coord.releaseSlot(HOME, running);
  } finally { /* temp home */ }
});
