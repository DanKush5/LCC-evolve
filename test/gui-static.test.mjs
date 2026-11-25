import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';

const { createGuiServer } = await import('../bin/gui.mjs');
const { HOME } = await import('../bin/config.mjs');

let tmpDir;
let port;
let server;

before(async (t) => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-test-'));
  process.env.LC_USER_CONFIG = path.join(tmpDir, 'user.json');
  server = createGuiServer({ home: HOME, token: 'tok123', onActivity() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async (t) => {
  if (server) {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function raw(method, pathStr, headers = {}, bodyStr = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathStr,
      method,
      headers,
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

describe('static serving and hardening', () => {
  it('GET / (no token) -> 200, content-type contains text/html, body contains lc settings', async () => {
    const { status, headers, text } = await raw('GET', '/');
    assert.strictEqual(status, 200);
    assert.ok(headers['content-type']?.includes('text/html'));
    assert.ok(text.includes('lc settings'));
  });

  it('GET /app.js -> 200 (javascript)', async () => {
    const { status, headers, text } = await raw('GET', '/app.js');
    assert.strictEqual(status, 200);
    assert.ok(headers['content-type']?.includes('text/javascript'));
    assert.ok(text.includes('function'));
  });

  it('GET /style.css -> 200', async () => {
    const { status, headers, text } = await raw('GET', '/style.css');
    assert.strictEqual(status, 200);
    assert.ok(headers['content-type']?.includes('text/css'));
    assert.ok(text.includes('body'));
  });

  it('GET /calib.js -> 200', async () => {
    const { status, headers, text } = await raw('GET', '/calib.js');
    assert.strictEqual(status, 200);
    assert.ok(headers['content-type']?.includes('text/javascript'));
    assert.ok(text.includes('function'));
  });

  it('GET /API.md -> 404 (not served)', async () => {
    const { status } = await raw('GET', '/API.md');
    assert.strictEqual(status, 404);
  });

  it('GET /nothing.html -> 404', async () => {
    const { status } = await raw('GET', '/nothing.html');
    assert.strictEqual(status, 404);
  });

  it('path traversal -> 404, body must not contain profile or defaults', async () => {
    const traversals = [
      '/..%2f..%2fpackage.json',
      '/%2e%2e/config/defaults.json',
      '/..%5cconfig%5cdefaults.json',
      '/../config/defaults.json',
      '/%00',
      '//etc/passwd',
    ];
    for (const p of traversals) {
      const { status, text } = await raw('GET', p);
      assert.strictEqual(status, 404, `traversal ${p} should be 404`);
      assert.ok(!text.includes('"profile"'), `traversal ${p} body should not contain profile`);
      assert.ok(!text.includes('defaults'), `traversal ${p} body should not contain defaults`);
    }
  });

  it('Host header evil.example on GET / -> 403', async () => {
    const { status } = await raw('GET', '/', { host: 'evil.example:12345' });
    assert.strictEqual(status, 403);
  });

  it('Host header evil.example on GET /api/config with token -> 403', async () => {
    const { status } = await raw('GET', '/api/config', {
      'x-lc-token': 'tok123',
      host: 'evil.example:12345',
    });
    assert.strictEqual(status, 403);
  });

  it('PUT /api/user with >1MB body -> 413 or socket error', async () => {
    const largeBody = JSON.stringify({ set: { 'server.model': 'a'.repeat(1200000) } });
    const { status } = await raw('PUT', '/api/user', {
      'x-lc-token': 'tok123',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(largeBody),
    }, largeBody);
    // status 0 = socket error (ECONNRESET/EPIPE), also acceptable
    assert.ok(status === 413 || status === 0, `expected 413 or 0, got ${status}`);
  });

  it('Response headers on GET /: x-content-type-options is nosniff and content-security-policy is present', async () => {
    const { headers } = await raw('GET', '/');
    assert.strictEqual(headers['x-content-type-options'], 'nosniff');
    assert.ok(headers['content-security-policy'], 'content-security-policy header present');
  });
});
