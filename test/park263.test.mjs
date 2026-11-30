import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as park from '../bin/park.mjs';
import { serverHoldWord } from '../bin/lc.mjs';
import { MONITOR_DEFAULTS } from '../bin/monitor-checks.mjs';
import { HOME, readJson } from '../bin/config.mjs';

test('lc server hold: a positional word never sets a hold (263 #1)', () => {
  assert.equal(serverHoldWord(['hold']).act, 'hold');
  assert.equal(serverHoldWord(['hold', '--reason']).act, 'hold');
  assert.equal(serverHoldWord(['hold', 'release']).act, 'release');
  assert.equal(serverHoldWord(['hold', 'status']).act, 'status');
  const r = serverHoldWord(['hold', 'maintenance']);
  assert.equal(r.act, 'refuse');
  assert.match(r.msg, /no hold set/);
  assert.match(r.msg, /--reason "maintenance"/);
});

test('monitor keys in defaults.json mirror MONITOR_DEFAULTS (263 #2)', () => {
  const d = readJson(path.join(HOME, 'config', 'defaults.json'));
  for (const [k, v] of Object.entries(d.monitor)) assert.deepEqual(v, MONITOR_DEFAULTS[k], `monitor.${k}`);
  for (const k of ['unattendedAction', 'vramPct', 'throttleReasons', 'softThrottleReasons', 'crowdVramPct', 'crowdTpsFrac']) assert.ok(k in d.monitor, k);
  const s = readJson(path.join(HOME, 'config', 'schema.json'));
  for (const k of Object.keys(d.monitor)) assert.ok(s.keys['monitor.' + k], 'schema monitor.' + k);
});

test('routing warning for tester role or test paths, warning only (263 #3)', () => {
  const tp = ['tools/sims/', 'test/'];
  assert.equal(park.routingWarning([{ role: 'coder', allow: ['src/a.ts'] }], tp), '');
  assert.match(park.routingWarning([{ role: 'tester', allow: [], name: 't1' }], tp), /^ROUTING: 1 task/);
  assert.match(park.routingWarning([{ role: 'coder', allow: ['tools\\sims\\x_test.ts'], name: 'c1' }], tp), /c1/);
});

test('park: register, cap, settle marker, unpark (D50)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'park-'));
  const w1 = path.join(root, '.lc', 'job', 'w1'), w2 = path.join(root, '.lc', 'job', 'w2');
  fs.mkdirSync(w1, { recursive: true }); fs.mkdirSync(w2, { recursive: true });
  try {
    assert.equal(park.parkRefusal(root, [w1], 1), '');
    park.parkWaves(root, [w1], { agent: 'lead-a', base: 'abc', tasks: { [w1]: ['01-x'] } });
    assert.ok(park.isParked(w1));
    park.parkWaves(root, [w1], { agent: 'lead-a' }); // idempotent
    assert.equal(park.readParked(root).length, 1);
    assert.equal(park.parkRefusal(root, [w1], 1), '', 'the same wave again is fine');
    assert.match(park.parkRefusal(root, [w2], 1), /PARK REFUSED: 1 parked wave/);
    assert.match(park.parkListText(root), /\.lc\/job\/w1 +agent lead-a/);
    const hit = park.unparkWave(root, w1);
    assert.equal(hit.wave, '.lc/job/w1');
    assert.ok(!park.isParked(w1));
    assert.equal(park.parkListText(root), 'no parked waves');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('park: pinned claims never count as expired', () => {
  const old = new Date(Date.now() - 10 * 3600e3).toISOString();
  const board = { claims: [{ agent: 'lead-a', file: 'a.ts', lastSeen: old }, { agent: 'lead-b', file: 'b.ts', lastSeen: old }] };
  assert.equal(park.pinClaims(board, 'lead-a', 'w1'), 1);
  assert.ok(park.claimPinned(board.claims[0]));
  assert.ok(!park.claimPinned(board.claims[1]));
  park.unpinClaims(board, 'w1');
  assert.ok(!park.claimPinned(board.claims[0]));
});
