// lc gui launcher: single instance, reuse, one-time auto open, opt-outs. Never launches a real browser or gui process.
import test, { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from '../bin/guilaunch.mjs';

let home;
const fakeFetch = status => async () => ({ status });
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcgl-'));
  fs.cpSync(fileURLToPath(new URL('../config', import.meta.url)), path.join(home, 'config'), { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('guilaunch', () => {
  it('state roundtrip and url', () => {
    L.writeState(home, { pid: 1, port: 5, token: 'abc' });
    assert.equal(L.guiUrl(L.readState(home)), 'http://127.0.0.1:5/?t=abc');
    L.clearState(home, 2); assert.ok(L.readState(home)); // other pid: untouched
    L.clearState(home, 1); assert.equal(L.readState(home), null);
  });
  it('liveState ignores dead pid and unanswering port', async () => {
    L.writeState(home, { pid: 9, port: 5, token: 't' });
    assert.equal(await L.liveState(home, { alive: () => false, fetchFn: fakeFetch(200) }), null);
    assert.equal(await L.liveState(home, { alive: () => true, fetchFn: async () => { throw new Error('x'); } }), null);
    assert.ok(await L.liveState(home, { alive: () => true, fetchFn: fakeFetch(200) }));
  });
  it('reuseOrNull opens the running gui once and honours noOpen', async () => {
    L.writeState(home, { pid: 9, port: 5, token: 't' });
    const urls = [];
    const inj = { alive: () => true, fetchFn: fakeFetch(200), log: () => {} };
    assert.ok(await L.reuseOrNull(home, { ...inj, opener: u => urls.push(u) }));
    assert.deepEqual(urls, ['http://127.0.0.1:5/?t=t']);
    await L.reuseOrNull(home, { ...inj, noOpen: true, opener: u => urls.push(u) });
    assert.equal(urls.length, 1);
    fs.rmSync(L.stateFile(home));
    assert.equal(await L.reuseOrNull(home, { ...inj, opener: u => urls.push(u) }), null);
  });
  it('ensureRunning spawns once, then reuses', async () => {
    let spawned = 0;
    const spawnFn = () => { spawned++; setTimeout(() => L.writeState(home, { pid: 9, port: 5, token: 't', startedBy: 'lc start' }), 50); return { on() {}, unref() {} }; };
    const inj = { alive: () => true, fetchFn: fakeFetch(200), spawnFn };
    const a = await L.ensureRunning(home, inj); assert.equal(a.started, true);
    const b = await L.ensureRunning(home, inj); assert.equal(b.started, false);
    assert.equal(spawned, 1);
  });
  it('ensureRunning failure names the fix', async () => {
    await assert.rejects(L.ensureRunning(home, { alive: () => true, fetchFn: fakeFetch(200), spawnFn: () => ({ on() {}, unref() {} }), waitMs: 300 }), /gui\.port/);
  });
  it('autoOpenAfterStart opens once per server start, respects opt-outs', async () => {
    L.writeState(home, { pid: 9, port: 5, token: 't', startedBy: 'lc start' });
    const urls = []; const inj = { alive: () => true, fetchFn: fakeFetch(200), opener: u => urls.push(u), env: {} };
    assert.equal((await L.autoOpenAfterStart(home, { ...inj, serverKey: 'a' })).opened, true);
    assert.equal((await L.autoOpenAfterStart(home, { ...inj, serverKey: 'a' })).opened, false);
    assert.equal((await L.autoOpenAfterStart(home, { ...inj, serverKey: 'b' })).opened, true);
    assert.equal(urls.length, 2);
    assert.match((await L.autoOpenAfterStart(home, { ...inj, serverKey: 'c', noGui: true })).skipped, /no-gui/);
    for (const env of [{ CI: '1' }, { LC_NO_GUI: '1' }, { NODE_TEST_CONTEXT: 'x' }, { LC_VM: '1' }]) assert.ok((await L.autoOpenAfterStart(home, { ...inj, env, serverKey: 'd' })).skipped);
    assert.equal(urls.length, 2);
  });
  it('autoOpen false in user.json skips', async () => {
    fs.writeFileSync(path.join(home, 'user.json'), JSON.stringify({ gui: { autoOpen: false } }));
    const r = await L.autoOpenAfterStart(home, { env: {}, opener: () => assert.fail('opened') });
    assert.match(r.skipped, /autoOpen/);
  });
  it('stopStarted only stops a gui that lc start launched', () => {
    const killed = [];
    L.writeState(home, { pid: 7, port: 5, token: 't', startedBy: 'lc gui' });
    assert.equal(L.stopStarted(home, { alive: () => true, kill: p => killed.push(p), log() {} }), false);
    L.writeState(home, { pid: 7, port: 5, token: 't', startedBy: 'lc start' });
    assert.equal(L.stopStarted(home, { alive: () => true, kill: p => killed.push(p), log() {} }), true);
    assert.deepEqual(killed, [7]); assert.equal(L.readState(home), null);
  });
  it('shortcut writes a .cmd that calls lc gui --detach', () => {
    const d = path.join(home, 'Desktop'); fs.mkdirSync(d);
    const f = L.createShortcut(home, { desktop: d, log() {} });
    assert.match(fs.readFileSync(f, 'utf8'), /gui --detach/);
    assert.equal(L.createShortcut(home, { desktop: path.join(home, 'nope'), log() {} }), '');
  });
});
