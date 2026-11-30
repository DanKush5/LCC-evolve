import test from 'node:test';
import assert from 'node:assert/strict';
import { rollingWindow, tokensFromLogChunk, createSampler } from '../bin/metrics-sampler.mjs';

test('rollingWindow averages and drops old samples', () => {
  let t = 0;
  const w = rollingWindow({ windowMs: 5000, now: () => t });
  w.add({ a: 10 }); t = 1000; w.add({ a: 20 }); t = 2000; w.add({ b: 1 });
  assert.equal(w.mean('a'), 15);
  assert.equal(w.count('a'), 2);
  assert.equal(w.mean('zzz'), null);
  t = 5500; // first sample (t=0) aged out
  assert.equal(w.mean('a'), 20);
  t = 20000;
  assert.equal(w.mean('a'), null);
  assert.equal(w.rate('a'), 0);
});

test('rollingWindow rate is sum over the fixed window', () => {
  let t = 0;
  const w = rollingWindow({ windowMs: 5000, now: () => t });
  w.add({ tokens: 100 }); t = 1000; w.add({ tokens: 150 });
  assert.equal(w.rate('tokens'), 50);
});

test('tokensFromLogChunk counts n_gen deltas per slot/task', () => {
  const st = new Map();
  const line = (id, task, n) => `01.02.003.000 I slot print_timing: id ${id} | task ${task} | n_gen = ${n}, tg = 40.0 t/s, tg_3s = 41.0 t/s\n`;
  assert.equal(tokensFromLogChunk(line(0, 5, 30) + line(1, 6, 20), st), 50);
  assert.equal(tokensFromLogChunk(line(0, 5, 70) + line(1, 6, 20), st), 40);
  assert.equal(tokensFromLogChunk(line(0, 9, 10), st), 10); // new task on same slot
  assert.equal(tokensFromLogChunk('', st), 0);
});

test('tokensFromLogChunk falls back to eval time lines but not prompt eval', () => {
  const st = new Map();
  const txt = [
    'prompt eval time =  100.00 ms /   500 tokens (0.2 ms per token)',
    '       eval time = 1000.00 ms /    80 tokens (12.5 ms per token, 80.00 tokens per second)',
  ].join('\n');
  assert.equal(tokensFromLogChunk(txt, st), 80);
});

function fakeSampler(chunks) {
  let t = 0, size = 100, i = 0;
  const s = createSampler({
    logFile: 'x.log', smoothSec: 5, hz: 4,
    now: () => t,
    gpuStream: null,
    setInterval: () => 1,
    readNew: (_f, off) => {
      if (i === 0) { i++; return { text: '', size }; } // first tick: starts at end of file
      const text = chunks.shift() ?? '';
      size += text.length;
      return { text, size };
    },
  });
  return { s, adv: ms => { t += ms; }, };
}

test('sampler tps = total tokens / window, idle is 0 not stale', () => {
  const line = n => `00.10.000.000 I slot print_timing: id 0 | task 1 | n_gen = ${n}, tg = 1 t/s, tg_3s = 1 t/s\n`;
  const { s, adv } = fakeSampler([line(100), line(200)]);
  s.tick();           // baseline
  adv(1000); s.tick();
  adv(1000); s.tick();
  const r = s.read();
  assert.equal(r.windowMs, 5000);
  assert.ok(r.tps > 0);
  assert.equal(s.raw().tokenTotal, 200);
  adv(60000); s.tick();
  assert.equal(s.read().tps, 0);
  assert.ok(s.raw().ticks >= 4);
});

test('sampler without gpu stream reports null gpu', () => {
  const { s } = fakeSampler([]);
  s.tick();
  assert.equal(s.read().gpuPct, null);
});
