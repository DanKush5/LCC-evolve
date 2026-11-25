// Pure exports of bin/fleet.mjs (first draft by the local model, corrected: pick returns the backend object,
// unusable = missing from state, quiet hours use local time).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fleet from '../bin/fleet.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pure-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const at = (h, m) => { const d = new Date(2026, 0, 1); d.setHours(h, m, 0, 0); return d; }; // local time

test('magicPacket: 6x0xFF then the MAC 16 times, any separator; bad length throws', () => {
  const buf = fleet.magicPacket('AA:BB:CC:DD:EE:FF');
  assert.equal(buf.length, 102);
  assert.ok(buf.subarray(0, 6).every(b => b === 0xff));
  for (let i = 0; i < 16; i++) assert.deepEqual([...buf.subarray(6 + i * 6, 12 + i * 6)], [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
  assert.deepEqual(fleet.magicPacket('aa-bb-cc-dd-ee-ff'), buf);
  assert.deepEqual(fleet.magicPacket('aabbccddeeff'), buf);
  assert.throws(() => fleet.magicPacket('AA:BB:CC:DD:EE'), /bad MAC address/);
});

test('inQuietHours: same-day and overnight windows, end exclusive, garbage = false', () => {
  assert.equal(fleet.inQuietHours('09:00-17:00', at(10, 30)), true);
  assert.equal(fleet.inQuietHours('09:00-17:00', at(8, 59)), false);
  assert.equal(fleet.inQuietHours('09:00-17:00', at(17, 0)), false);
  assert.equal(fleet.inQuietHours('23:00-07:30', at(23, 30)), true);
  assert.equal(fleet.inQuietHours('23:00-07:30', at(7, 29)), true);
  assert.equal(fleet.inQuietHours('23:00-07:30', at(7, 30)), false);
  assert.equal(fleet.inQuietHours('23:00-07:30', at(12, 0)), false);
  for (const g of ['', null, 'garbage', '9-17']) assert.equal(fleet.inQuietHours(g, at(10, 0)), false);
});

test('usable: up and unpaused only; missing, down, paused or recently failed = false', () => {
  const b = { name: 'b' };
  assert.equal(fleet.usable(b, { m: { b: { up: true, paused: null } } }), true);
  assert.equal(fleet.usable(b, { m: {} }), false);
  assert.equal(fleet.usable(b, { m: { b: { up: false } } }), false);
  assert.equal(fleet.usable(b, { m: { b: { up: true, paused: { mode: 'drain' } } } }), false);
  assert.equal(fleet.usable(b, { m: { b: { up: true } }, down: { b: Date.now() + 60000 } }), false);
  assert.equal(fleet.usable(b, { m: { b: { up: true } }, down: { b: Date.now() - 1 } }), true);
});

test('pick: usable, big enough, vision, lower load, sticky, null', () => {
  const up = { up: true, paused: null };
  const s = { m: { a: { ...up, model: { slots: 4, busy: 3 } }, b: { ...up, model: { slots: 4, busy: 1 } }, c: { up: false } } };
  const A = { name: 'a', tasks: 4, ctx: 1000 }, B = { name: 'b', tasks: 4, ctx: 1000, maxTaskCtx: 200 }, C = { name: 'c', tasks: 8, vision: true };
  assert.equal(fleet.pick([A, B, C], s, { est: 100 }), B);                 // lower load, c is down
  assert.equal(fleet.pick([A, B, C], s, { est: 300 }), A);                 // b too small
  assert.equal(fleet.pick([A, B, C], s, { est: 100, sticky: 'a' }), A);     // sticky while load < 1
  assert.equal(fleet.pick([A, B], { m: { a: { ...up, model: { slots: 4, busy: 4 } }, b: s.m.b } }, { sticky: 'a' }), B); // full sticky -> other
  assert.equal(fleet.pick([A, B, C], s, { vision: true }), null);           // only vision PC is down
  assert.equal(fleet.pick([A, B], { m: {} }), null);
});

test('capacityFrom / poolFrom: sum over usable backends, perBackendCap limits each', () => {
  const cfg = { baseUrl: 'http://127.0.0.1:1', apiKey: 'k', server: { ctx: 1000 }, coordination: { maxActiveTasks: 8 },
    fleet: { enabled: true, useLocal: true, machines: [{ name: 'b', host: '10.0.0.2', model: { tasks: 4, ctx: 500 } }] } };
  const s = { m: { local: { up: true, model: { slots: 8, ctx: 1000 } }, b: { up: true, paused: null, model: { slots: 4, ctx: 500 } } }, down: {} };
  assert.equal(fleet.capacityFrom(cfg, home, s), 12);
  assert.equal(fleet.capacityFrom(cfg, home, s, 3), 6);
  assert.equal(fleet.poolFrom(cfg, home, s), 1500);
  s.m.b.paused = { mode: 'game' };
  assert.equal(fleet.capacityFrom(cfg, home, s), 8);
  assert.equal(fleet.poolFrom(cfg, home, s), 1000);
});

test('wrapOpts: unchanged when the fleet is off', () => {
  const o = { cap: 8, admit: { budget: 1, hard: 2, reserve: 3 } };
  assert.equal(fleet.wrapOpts({ fleet: { enabled: false } }, home, o), o);
  assert.equal(o.cap, 8);
});
