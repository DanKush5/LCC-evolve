import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { createGuiServer } from '../bin/gui.mjs';
import { createActivity } from '../bin/gui-activity.mjs';
import { createHostSampler, gpuSample, gpuLines, cpuPercent } from '../bin/host-samples.mjs';
import { qualitySnapshot, rememberWaves } from '../bin/gui-activity-records.mjs';

test('GPU averages distinguish missing counters and real zero, summing all devices', () => {
  assert.deepEqual(gpuSample('0, 0\n60, 1024'), { gpuPct: 60, vramGiB: 1 });
  assert.deepEqual(gpuSample('N/A, 0'), { gpuPct: null, vramGiB: 0 });
  assert.deepEqual(gpuSample(''), { gpuPct: null, vramGiB: null });
  assert.equal(cpuPercent({ cores: 4, total: 10, idle: 2 }, { cores: 4, total: 20, idle: 4 }), 80);
});

test('a minute between reads still covers twelve five-second intervals and preserves gaps', () => {
  let at = 0, tick, streams = 0, stopped = 0;
  const sampler = createHostSampler({ now: () => at, ticks: () => ({ cores: 1, total: at, idle: at / 2 }),
    ram: () => 2, schedule: f => { tick = f; return 1; }, cancel: () => {},
    startGpu: () => { streams++; return () => { stopped++; }; } });
  sampler.read();
  for (let i = 1; i <= 12; i++) { at = i * 5000; tick(); }
  const s = sampler.read();
  assert.equal(s.sampleCount, 13);
  assert.deepEqual(s.averages.cpuPct, { mean: 50, count: 12 });
  assert.deepEqual(s.averages.gpuPct, { mean: null, count: 0 });
  assert.equal(streams, 1);
  at += 95_000; tick();
  assert.equal(stopped, 1);
  at += 300_001;
  const resumed = sampler.read();
  assert.equal(resumed.sampleCount, 1);
  assert.equal(resumed.averages.cpuPct.count, 0);
  sampler.stop();
});

test('streamed GPU samples combine devices once per interval across partial chunks', () => {
  let at = 100;
  const result = [];
  const feed = gpuLines(r => result.push(r), () => at);
  feed('0, 30, 512\n1, 80,');
  feed(' 1536\n');
  at += 5000; feed('0, 0, 0\n1, 0, 0\n');
  assert.deepEqual(result, [{ at: 100, gpuPct: 80, vramGiB: 2 }]);
  at += 350000; feed('0, 5, 64\n');
  assert.equal(result.length, 1);
});

test('viewers share a snapshot and fleet summaries refresh every sample and details every minute', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'lc-history-'));
  t.after(() => fs.rm(home,{recursive:true,force:true}));
  let time = 10, samples = 0, reads = 0, pulls = 0;
  const snapshot = createActivity({
    home, root: path.resolve('project'), now: () => time,
    queue: () => ({ entries: [], cap: 2, hold: null }), speed: () => ({ tps: null }),
    host: { read: () => ({ sampleCount: ++samples }), stop() {} },
    remote: async () => { pulls++; return []; }, records: async () => { reads++; return {}; },
  });
  const [a, b] = await Promise.all([snapshot(), snapshot()]);
  assert.equal(a, b);
  time += 15_000;
  assert.equal((await snapshot()).sampleCount, 2);
  assert.equal(reads, 1);
  assert.equal(pulls, 2);
  time += 60_000;
  await snapshot();
  assert.equal(pulls, 3);
  assert.equal(reads, 2);
});

test('quality reads parent wave results once and observes revisions without double counting', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-activity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, '.lc', 'lead', 'wave');
  await fs.mkdir(dir, { recursive: true });
  const waves = new Set(), cache = new Map();
  rememberWaves(waves, [{ dir: path.join(dir, '.v5') }, { dir }, { dir: path.dirname(root) }], root);
  assert.deepEqual([...waves], [dir]);
  const f = path.join(dir, 'module.result.json');
  await fs.writeFile(f, JSON.stringify({ status: 'ESCALATE' }));
  await fs.writeFile(path.join(dir, 'bad.result.json'), '{');
  let q = await qualitySnapshot(waves, cache);
  assert.equal(q.escalated, 1);
  assert.equal(q.unreadable, 1);
  await fs.writeFile(f, JSON.stringify({ status: 'OK', applied: true, v5: { haiku: { verdict: 'FIXED' } } }));
  q = await qualitySnapshot(waves, cache);
  assert.equal(q.observed, 1);
  assert.equal(q.escalated, 0);
  assert.equal(q.applied, 1);
  assert.equal(q.checkerFixed, 1);
});

test('activity requires the GUI token before collecting any observations', async t => {
  let requests = 0;
  const server = createGuiServer({ token: 'observe', activity: () => ({ at: ++requests }) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/activity';
  assert.equal((await fetch(url)).status, 401);
  assert.equal(requests, 0);
  const response = await fetch(url, { headers: { 'x-lc-token': 'observe' } });
  assert.deepEqual(await response.json(), { at: 1 });
});

test('hidden Activity suspends polling and a visible tab resumes without duplicate timers', async () => {
  const source = await fs.readFile(new URL('../gui/activity.js', import.meta.url), 'utf8');
  const listeners = new Map(), timers = new Map();
  let next = 0, calls = 0;
  const document = { hidden: true, addEventListener: (k, f) => listeners.set(k, f),
    removeEventListener: k => listeners.delete(k) };
  const window = {};
  vm.runInNewContext(source, { window, document, clearTimeout: id => timers.delete(id),
    setTimeout: f => { timers.set(++next, f); return next; } });
  const panel = window.LCActivity.mount({ append() {} }, { el: () => ({}),
    api: async () => { calls++; throw new Error('offline'); } });
  assert.equal(calls, 0);
  document.hidden = false;
  await listeners.get('visibilitychange')();
  assert.equal(calls, 1);
  assert.equal(timers.size, 1);
  document.hidden = true;
  await listeners.get('visibilitychange')();
  assert.equal(timers.size, 0);
  panel.unmount();
  assert.equal(listeners.size, 0);
});
