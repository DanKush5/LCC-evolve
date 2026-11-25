// GUI API tests: bin/gui.mjs exports createGuiServer
import test, { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let tmpDir = '';
let server = null;
let port = 0;
let base = '';
let serverClose = null;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcgui-'));
  const userFile = path.join(tmpDir, 'user.json');
  process.env.LC_USER_CONFIG = userFile;

  const guiModule = await import('../bin/gui.mjs');

  // Temp home: copy the repo's config/ into home/config/ (the layout config.mjs reads),
  // so the server never touches the real state/hw.json or user.json.
  fs.cpSync(path.join(__dirname, '..', 'config'), path.join(tmpDir, 'config'), { recursive: true });

  server = guiModule.createGuiServer({ home: tmpDir, token: 'tok123', onActivity() {} });
  await new Promise(r => {
    serverClose = () => { server.close(); serverClose = null; };
    server.listen(0, '127.0.0.1');
    server.once('listening', () => {
      port = server.address().port;
      base = `http://127.0.0.1:${port}`;
      r();
    });
  });
});

after(async () => {
  if (serverClose) {
    serverClose();
    serverClose = null;
  }
  if (server) {
    server.close();
    server = null;
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  delete process.env.LC_USER_CONFIG;
});

const call = async (method, pathname, body = null, headers = { 'x-lc-token': 'tok123' }) => {
  const url = base + pathname;
  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null;
  return { status: res.status, json };
};

describe('GUI API', () => {
  it('GET /api/config: no token -> 401; wrong token -> 401; ?t=tok123 -> 200', async () => {
    // no token
    const { status, json } = await call('GET', '/api/config', null, {});
    assert.equal(status, 401);
    assert.ok(json?.error);

    // wrong token
    const { status: s2, json: j2 } = await call('GET', '/api/config', null, { 'x-lc-token': 'wrong' });
    assert.equal(s2, 401);
    assert.ok(j2?.error);

    // ?t=tok123
    const { status: s3, json: j3 } = await call('GET', '/api/config?t=tok123');
    assert.equal(s3, 200);
    assert.ok(j3);
  });

  it('GET /api/config: returns expected structure', async () => {
    const { json } = await call('GET', '/api/config');
    assert.ok(json);

    // Check top-level keys
    assert.ok(json.effective);
    assert.ok(json.defaults);
    assert.ok(json.sources);
    assert.ok(Array.isArray(json.locked));
    assert.ok(json.schema && json.schema.groups && json.schema.keys);
    assert.ok(Array.isArray(json.profiles));
    assert.ok(json.calibrationStatus);
    assert.equal(json.firstRun, true);
    assert.ok(typeof json.serverUp === 'boolean');
    assert.ok(typeof json.calibrateAvailable === 'boolean');

    // Check effective['server.port'] === 8088
    assert.equal(json.effective['server.port'], 8088);
  });

  it('PUT /api/user: invalid keys -> 400 with errors; valid keys -> 200', async () => {
    const userFile = path.join(tmpDir, 'user.json');

    // server.port -> 'abc' (invalid)
    const { status, json } = await call('PUT', '/api/user', { set: { 'server.port': 'abc' } });
    assert.equal(status, 400);
    assert.ok(json?.errors);
    const err = json.errors.find(e => e.key === 'server.port');
    assert.ok(err);
    assert.equal(fs.existsSync(userFile), false);

    // limits.maxRamPct -> 5000 (invalid)
    const { status: s2, json: j2 } = await call('PUT', '/api/user', { set: { 'limits.maxRamPct': 5000 } });
    assert.equal(s2, 400);
    assert.ok(j2?.errors);

    // nope.key -> 400
    const { status: s3, json: j3 } = await call('PUT', '/api/user', { set: { 'nope.key': 1 } });
    assert.equal(s3, 400);
    assert.ok(j3?.errors);
  });

  it('PUT /api/user: valid changes; unset removes key', async () => {
    const userFile = path.join(tmpDir, 'user.json');

    // Set limits.maxRamPct:40 and server.port:8088
    const { status, json } = await call('PUT', '/api/user', {
      set: { 'limits.maxRamPct': 40, 'server.port': 8088 },
    });
    assert.equal(status, 200);
    assert.ok(json);

    // Check userFile has limits.maxRamPct 40 and no server key
    const user = JSON.parse(fs.readFileSync(userFile, 'utf8'));
    assert.equal(user.limits.maxRamPct, 40);
    assert.equal(user.server, undefined);

    // Check response effective and sources
    assert.equal(json.effective['limits.maxRamPct'], 40);
    assert.equal(json.sources['limits.maxRamPct'], 'user');

    // Unset limits.maxRamPct
    const { status: s2, json: j2 } = await call('PUT', '/api/user', {
      unset: ['limits.maxRamPct'],
    });
    assert.equal(s2, 200);

    // Parse JSON and check limits is undefined
    const user2 = JSON.parse(fs.readFileSync(userFile, 'utf8'));
    assert.equal(user2.limits, undefined);
  });

  it('POST /api/lock: lock/unlock settings', async () => {
    const userFile = path.join(tmpDir, 'user.json');

    // Lock server.parallel
    const { status, json } = await call('POST', '/api/lock', { key: 'server.parallel', locked: true });
    assert.equal(status, 200);
    assert.ok(json?.locked);
    assert.ok(json.locked.includes('server.parallel'));

    // Check userFile locked includes it
    const userContent = fs.readFileSync(userFile, 'utf8');
    assert.ok(userContent.includes('"server.parallel"'));

    // Lock server.port -> 400 (not tunable)
    const { status: s2, json: j2 } = await call('POST', '/api/lock', { key: 'server.port', locked: true });
    assert.equal(s2, 400);
    assert.ok(j2?.error);

    // Unlock server.parallel
    const { status: s3, json: j3 } = await call('POST', '/api/lock', { key: 'server.parallel', locked: false });
    assert.equal(s3, 200);
    assert.ok(j3?.locked);
    assert.ok(!j3.locked.includes('server.parallel'));

    // Check userFile no longer has it
    const userContent2 = fs.readFileSync(userFile, 'utf8');
    assert.ok(!userContent2.includes('"server.parallel"'));
  });

  it('GET /api/models, /api/hw, /api/calibrate, /api/calibrate/abort, 404', async () => {
    // GET /api/models
    const { status, json } = await call('GET', '/api/models');
    assert.equal(status, 200);
    assert.ok(Array.isArray(json?.models));
    assert.ok(json.models.length > 0);
    const model = json.models[0];
    assert.ok(model.id);
    assert.ok(model.label);
    const present = model.present;
    assert.equal(typeof present, 'boolean');
    assert.ok(['yes', 'tight', 'no', 'unknown'].includes(model.fit));

    // GET /api/hw
    const { status: s2, json: j2 } = await call('GET', '/api/hw');
    assert.equal(s2, 200);
    assert.ok(j2?.hw);

    // GET /api/calibrate
    const { status: s3, json: j3 } = await call('GET', '/api/calibrate');
    assert.equal(s3, 200);
    assert.ok(typeof j3?.state === 'string');

    // POST /api/calibrate/abort
    const { status: s4, json: j4 } = await call('POST', '/api/calibrate/abort');
    assert.equal(s4, 200);
    assert.ok(j4?.ok === true);

    // Unknown endpoint -> 404
    const { status: s5, json: j5 } = await call('GET', '/api/nothing');
    assert.equal(s5, 404);
    assert.ok(j5?.error);
  });
});
