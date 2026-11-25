// Test toolkit: JUnit/SARIF readers, mock API server, declarative browser checks (real headless Edge, local page).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as kit from '../bin/testkit.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lck-')));

test('JUnit: GoogleTest-style and pytest-style reports', () => {
  const gtest = `<?xml version="1.0"?><testsuites tests="3"><testsuite name="Hw">
    <testcase name="ReadsCpuInfo" classname="HwInventory" time="0.01" file="src/hw.cpp" line="12"/>
    <testcase name="RejectsBadSerial" classname="HwInventory" time="0.02"><failure message="Expected equality of these values:&#10;  serial" type=""><![CDATA[src/hw_test.cpp:40
Expected: "ABC"  Actual: ""]]></failure></testcase>
    <testcase name="Skipped" classname="HwInventory"><skipped/></testcase></testsuite></testsuites>`;
  const r = kit.parseJUnit(gtest);
  assert.deepEqual([r.total, r.passed, r.failed, r.skipped], [3, 1, 1, 1]);
  assert.match(kit.junitSummary(r), /✖ HwInventory > RejectsBadSerial: Expected equality/);
  const py = `<testsuite><testcase classname="t.test_api" name="test_retry"><error message="ConnectionError: refused">trace</error></testcase></testsuite>`;
  assert.equal(kit.parseJUnit(py).errors, 1);
});

test('SARIF: CodeQL-style results sorted by level and security severity', () => {
  const sarif = { runs: [{ tool: { driver: { name: 'CodeQL', rules: [
    { id: 'cpp/uninitialized-local', properties: { 'security-severity': '7.8' }, defaultConfiguration: { level: 'error' } },
    { id: 'cpp/unused-local', defaultConfiguration: { level: 'note' } }] } },
    results: [
      { ruleId: 'cpp/unused-local', message: { text: 'unused x' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.c' }, region: { startLine: 3 } } }] },
      { ruleId: 'cpp/uninitialized-local', message: { text: 'uninitialized buffer' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'driver/io.c' }, region: { startLine: 88 } } }] }] }] };
  const r = kit.parseSarif(JSON.stringify(sarif));
  assert.equal(r.length, 2);
  const s = kit.sarifSummary(r);
  assert.match(s, /2 finding\(s\): 1 note, 1 error|2 finding\(s\): 1 error, 1 note/);
  assert.match(s.split('\n')[1], /\[error sec 7.8\] cpp\/uninitialized-local driver\/io.c:88/);
});

test('mock server: params, status sequences (retry tests), default 404, request log', async () => {
  const log = path.join(tmp(), 'mock.jsonl');
  const server = await kit.startMock({ routes: [
    { method: 'GET', path: '/api/devices/:id', status: 200, json: { ok: true } },
    { method: 'POST', path: '/api/enroll', responses: [{ status: 503 }, { status: 503 }, { status: 201, json: { enrolled: true } }] },
  ] }, log);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/api/devices/42')).status, 200);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(base + '/api/enroll', { method: 'POST', body: '{"user":"x"}' })).status);
    assert.deepEqual(codes, [503, 503, 201, 201]);
    assert.equal((await fetch(base + '/nope')).status, 404);
    const entries = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(entries.length, 6);
    assert.equal(entries[1].body, '{"user":"x"}');
  } finally { server.close(); }
});

test('browser check: steps, console errors, screenshots, outside requests blocked', { skip: !kit.browserPath() }, async () => {
  const page = `<!doctype html><html><body><h1>Inventory</h1><button id="scan" onclick="document.getElementById('out').textContent='3 devices'">Scan</button>
    <div id="out"></div><img src="https://example.com/tracker.png"><script>console.error('boom from page')</script></body></html>`;
  const server = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end(page); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const out = tmp();
  try {
    const ok = await kit.runBrowserCheck({ name: 'scan', allowConsoleErrors: true, steps: [
      { waitForText: 'Inventory' }, { click: '#scan' }, { expectText: '3 devices' }, { expectEval: "document.querySelectorAll('button').length === 1" }, { shot: 'after' }, { look: 'Is a device count shown?' }] },
      { baseUrl: base, outDir: out });
    assert.equal(ok.ok, true, JSON.stringify(ok.steps));
    assert.ok(ok.blocked.some(u => u.includes('example.com')), 'outside request must be blocked');
    assert.ok(ok.console.some(c => c.includes('boom')));
    assert.ok(fs.existsSync(path.join(out, 'after.png')));
    assert.equal(ok.looks[0].verdict, 'SKIPPED');
    const bad = await kit.runBrowserCheck({ name: 'strict', steps: [{ expectText: 'nope' }] }, { baseUrl: base, outDir: path.join(out, 'b') });
    assert.equal(bad.ok, false);
    assert.match(kit.browserSummary(bad), /FAIL strict: .*✖ step 1 .*text not found: nope/s);
    assert.ok(bad.shots.some(f => f.includes('fail-step-1')));
  } finally { server.close(); }
});
