// Monitor probe parsers tests (contract: docs/monitor-spec.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import * as mp from '../bin/monitor-probes.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-probes-'));
const LOG_PATH = path.join(TEMP, 'server.log');

test('parseThrottle: bit decoding; 0x1 idle ignored, [N/A] and empty give none', () => {
  assert.deepEqual(mp.parseThrottle('0x0000000000000004'), ['sw_power_cap']);
  // 0x41 = 0x1 (idle, ignored) + 0x40 (hw_thermal)
  assert.deepEqual(mp.parseThrottle('0x41'), ['hw_thermal']);
  assert.deepEqual(mp.parseThrottle('[N/A]'), []);
  assert.deepEqual(mp.parseThrottle(''), []);
  assert.deepEqual(mp.parseThrottle('0x0000000000000000'), []);
});

test('parseGpuCsv: two GPUs', () => {
  const csv = `
41,1024,4096,0x0000000000000000
78,2048,8192,0x0000000000000008
`;
  const res = mp.parseGpuCsv(csv);
  assert.equal(res.gpuUtilPct, 78);
  assert.equal(res.vramUsedMB, 3072);
  assert.equal(res.vramTotalMB, 12288);
  assert.deepEqual(res.throttle, ['hw_slowdown']);
});

test('parseComputeApps with [N/A] memory', () => {
  const apps = `1234,my-app,512
5678,another,256
9999,third,[N/A]
`;
  const res = mp.parseComputeApps(apps);
  assert.equal(res.length, 3);
  assert.deepEqual(res[0], { pid: 1234, name: 'my-app', mb: 512 });
  assert.deepEqual(res[1], { pid: 5678, name: 'another', mb: 256 });
  assert.deepEqual(res[2], { pid: 9999, name: 'third', mb: 0 });
});

test('decodeTpsFromLog ignores prompt eval time lines and averages the last 5', () => {
  const log = `
prompt eval time 100 tokens per second
eval time 50 tokens per second
eval time 60 tokens per second
prompt eval time 200 tokens per second
eval time 70 tokens per second
eval time 80 tokens per second
eval time 90 tokens per second
`;
  // Last 5 eval time lines: 50, 60, 70, 80, 90 -> avg 70
  assert.equal(mp.decodeTpsFromLog(log, 5), 70);
  // Last 3 eval time lines: 70, 80, 90 -> avg 80
  assert.equal(mp.decodeTpsFromLog(log, 3), 80);
  assert.equal(mp.decodeTpsFromLog('no eval lines here', 5), null);
  assert.equal(mp.decodeTpsFromLog('prompt eval time 100 tokens per second', 5), null);
});

test('countLogHits', () => {
  const log = `
exceeds the available context size
failed to find a memory slot
kv admission denied
exceeds the available context size
KV admission failed
`;
  const res = mp.countLogHits(log);
  assert.equal(res.ctxExceeded, 2);
  assert.equal(res.kvAdmissionFailures, 3);
});

test('tailFile on a temp file and on a missing path', () => {
  const content = 'Hello, World!\nLine 2\nLine 3\nLine 4\nLine 5';
  fs.writeFileSync(LOG_PATH, content);

  // Last 10 bytes: 'e 4\nLine 5'
  assert.equal(mp.tailFile(LOG_PATH, 10), 'e 4\nLine 5');
  // Last 1 byte: '5'
  assert.equal(mp.tailFile(LOG_PATH, 1), '5');
  assert.equal(mp.tailFile(LOG_PATH, 100), content);
  assert.equal(mp.tailFile(LOG_PATH, 0), '');

  // Missing path
  assert.equal(mp.tailFile(path.join(TEMP, 'does-not-exist.log'), 10), '');
});

test('taskStatsFromResults maps ERROR/FAIL/TIMEOUT/TRUNCATED/NO_EDITS', () => {
  const now = Date.now();
  const results = [
    { status: 'ERROR', mtimeMs: now },
    { status: 'FAIL', mtimeMs: now },
    { status: 'TIMEOUT', mtimeMs: now },
    { status: 'TRUNCATED', mtimeMs: now },
    { status: 'NO_EDITS', mtimeMs: now },
    { status: 'SUCCESS', mtimeMs: now },
    null,
    {},
  ];
  assert.deepEqual(mp.taskStatsFromResults(results, now - 300000), {
    total: 6, error: 2, timeout: 1, truncated: 1, noEdits: 1,
  });
});

// KNOWN GAP: taskStatsFromResults ignores its sinceMs argument. The only caller
// (bin/monitor-probes-run.mjs) pre-filters by mtime, so this is a contract question:
// either the function filters by sinceMs or the param is dropped. Kept as a todo so it is visible.
test('taskStatsFromResults since filter excludes results older than sinceMs', {
  todo: 'sinceMs is ignored by taskStatsFromResults (bin/monitor-probes.mjs:131)',
}, () => {
  const now = Date.now();
  const results = [
    { status: 'TIMEOUT', mtimeMs: now - 10 * 60000 },
    { status: 'ERROR', mtimeMs: now },
  ];
  assert.equal(mp.taskStatsFromResults(results, now - 300000).total, 1);
});

test('decode speed accepts slot prefixes and excludes prompt processing', () => {
  const lines = [
    'slot print_timing: id 0 | task 12 | prompt eval time = 20 ms (200 tokens per second)',
    'slot print_timing: id 0 | task 12 |        eval time = 40 ms (25.0 tokens per second)',
  ];
  assert.equal(mp.decodeTpsFromLog(lines.join('\n')), 25);
});

test('totalDecodeTpsFromLog sums each slot\'s latest tg_3s within the window', () => {
  const log = [
    '14.45.269.498 I slot print_timing: id 11 | task 1 | n_gen =    488, tg =  31.75 t/s, tg_3s =  30.00 t/s',
    '14.46.000.000 I slot print_timing: id  4 | task 2 | n_gen =    580, tg =  31.12 t/s, tg_3s =  40.00 t/s',
    '14.48.100.000 I slot print_timing: id 11 | task 1 | n_gen =    586, tg =  31.90 t/s, tg_3s =  35.00 t/s',
    '14.48.200.000 I slot print_timing: id  7 | task 3 | n_gen =      9, tg =  20.00 t/s, tg_3s =  25.00 t/s',
  ].join('\n')
  // slot 11 latest 35, slot 4 (2.2 s old) 40, slot 7 25 -> 100; the older slot 11 line is not counted twice
  assert.equal(mp.totalDecodeTpsFromLog(log), 100)
  // a slot whose newest line is older than the window has finished and is dropped
  assert.equal(mp.totalDecodeTpsFromLog(log, 1000), 60)
  assert.equal(mp.totalDecodeTpsFromLog('no timing here'), null)
})
