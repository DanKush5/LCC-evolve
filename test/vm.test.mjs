// Test VMs and the VM broker: CPU cap maths, admission, the broker's HTTP gate (token, host, browser refusal),
// validation, that client values reach PowerShell only as data, streaming copy in/out, ISO confinement, the
// static guarantee that ops.ps1 can never add network/GPU/devices, leases, and that a model task cannot use an
// un-leased VM. Plus the model-driven browser: origin rules and live containment (skipped without a browser).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as vm from '../vm/vm.mjs';
import * as broker from '../vm/broker/broker.mjs';
import * as bt from '../bin/browsertools.mjs';
import { browserPath } from '../bin/testkit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LC = path.join(HERE, '..', 'bin', 'lc.mjs');
const OPS = path.join(HERE, '..', 'vm', 'broker', 'ops.ps1');
const O = broker.BROKER_DEFAULTS;
const host = (over = {}) => ({ logicalCpus: 12, cpuLoadPct: 30, freeMB: 30000, hyperv: { available: true }, vms: [], ...over });
const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

test('CPU plan gives the requested share of the host', () => {
  for (const [cpus, share] of [[12, 0.2], [8, 0.2], [16, 0.2], [4, 0.2], [12, 0.1]]) {
    const p = vm.cpuPlan(cpus, share);
    assert.ok(p.hostShare <= share + 1e-9 && p.hostShare >= share * 0.9, `${cpus}/${share}: ${JSON.stringify(p)}`);
    assert.ok(p.count >= 1 && p.limit >= 1 && p.limit <= 100);
  }
  const p12 = vm.cpuPlan(12, 0.2);
  assert.deepEqual([p12.count, p12.limit], [3, 80]);
});

test('admission: budget across VMs, RAM reserve, host load, Hyper-V readiness', () => {
  assert.equal(vm.admit(host(), O).ok, true);
  const two = [{ state: 'Running', share: 0.2 }, { state: 'Running', share: 0.2 }];
  assert.equal(vm.admit(host({ vms: two }), O).ok, true, 'third VM fits a 60% budget');
  const r = vm.admit(host({ vms: [...two, { state: 'Running', share: 0.2 }] }), O);
  assert.equal(r.ok, false); assert.match(r.reasons[0], /CPU budget/);
  assert.equal(vm.admit(host({ vms: [...two, { state: 'Off', share: 0.2 }] }), O).ok, true, 'stopped VMs do not count');
  assert.match(vm.admit(host({ freeMB: 8000 }), O).reasons.join(), /RAM/);
  assert.match(vm.admit(host({ cpuLoadPct: 95 }), O).reasons.join(), /host CPU busy/);
  assert.match(vm.admit(host({ hyperv: { available: false, reason: 'feature off' } }), O).reasons.join(), /Hyper-V not usable: feature off/);
});

test('names are validated and prefixed; guest paths must be absolute Windows paths', () => {
  assert.equal(broker.checkName('driver-1'), 'lc-driver-1');
  assert.equal(broker.checkName('lc-x'), 'lc-x');
  for (const bad of ['', 'a b', "x';rm", '../x', 'x'.repeat(50), 'base-build']) assert.throws(() => broker.checkName(bad), String(bad));
  assert.equal(broker.checkGuestPath('C:\\lc\\in\\a.sys'), 'C:\\lc\\in\\a.sys');
  for (const bad of ['', 'relative\\x', '\\\\server\\share', 'C:\\a\nb', 'x'.repeat(500)]) assert.throws(() => broker.checkGuestPath(bad));
});

test('ops.ps1: parses, and has no way to add network, GPU, devices, disks, switches or host sharing', () => {
  const src = fs.readFileSync(OPS, 'utf8');
  for (const bad of [/Add-VMNetworkAdapter/i, /Connect-VMNetworkAdapter/i, /New-VMSwitch/i, /Add-VMGpuPartitionAdapter/i, /Add-VMAssignableDevice/i,
    /Add-VMHardDiskDrive/i, /Add-VMDvdDrive/i, /Add-VMScsiController/i, /Add-VMFibreChannelHba/i, /Mount-VHD/i, /ExposeVirtualizationExtensions \$true/i,
    /EnableEnhancedSessionMode \$true/i, /Invoke-Expression|\biex\b/i, /Set-VMComPort[^\n]*-Path (?!'')/i])
    assert.doesNotMatch(src, bad);
  assert.match(src, /Remove-VMNetworkAdapter/); assert.match(src, /function Test-Isolation/);
  assert.match(src, /-ArgumentList \$cmd/, 'the guest command is passed as data');
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${OPS.replace(/'/g, "''")}',[ref]$t,[ref]$e);$e.Count`], { encoding: 'utf8' });
    assert.equal(r.stdout.trim(), '0', r.stdout + r.stderr);
  }
});

test('ISO for the base build must be a real .iso inside <vmRoot>/iso', () => {
  const root = tmp('lciso-'); const isoDir = path.join(root, 'iso'); fs.mkdirSync(isoDir);
  fs.writeFileSync(path.join(isoDir, 'win.iso'), 'x'); fs.writeFileSync(path.join(root, 'outside.iso'), 'x');
  assert.equal(broker.checkIso(path.join(isoDir, 'win.iso'), isoDir), path.join(isoDir, 'win.iso'));
  assert.throws(() => broker.checkIso(path.join(root, 'outside.iso'), isoDir), /must be in/);
  assert.throws(() => broker.checkIso(path.join(isoDir, '..', 'outside.iso'), isoDir), /must be in/);
  assert.throws(() => broker.checkIso(path.join(isoDir, 'win.txt'), isoDir), /not an \.iso/);
  fs.rmSync(root, { recursive: true, force: true });
});

// A broker on a temp root with a fake PowerShell runner (records what would be executed).
async function fakeBroker({ vms = [], baseExists = true } = {}) {
  const root = tmp('lcbr-');
  const calls = [];
  const runOps = async input => {
    calls.push(input);
    if (input.op === 'status') return { ok: true, out: JSON.stringify({ logicalCpus: 12, cpuLoadPct: 10, freeMB: 40000, totalMB: 64000, hyperv: true, err: '', vms, baseExists, credExists: true, switches: [] }) };
    if (input.op === 'copyout') { fs.writeFileSync(input.hostPath, 'GUEST-BYTES'); return { ok: true, out: 'FILE' }; }
    if (input.op === 'copyin') { input.uploaded = fs.readFileSync(input.hostPath, 'utf8'); return { ok: true, out: 'copied' }; }
    if (input.op === 'running') return { ok: true, out: vms.filter(v => v.state === 'Running').map(v => v.name).join('\n') };
    if (input.op === 'exec' && /Expand-Archive/.test(input.command)) return { ok: true, out: 'LC-UNPACKED\n__EXIT__=' };
    return { ok: true, out: `${input.op} ok` };
  };
  const b = broker.createBroker({ root, cfg: { vmRoot: path.join(root, 'vms') }, runOps, runBase: async () => 0, logicalCpus: 12 });
  const server = await b.listen(0);
  const port = server.address().port;
  const call = (method, route, { json, body, headers = {}, token = b.token } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: { ...(token ? { 'x-lc-token': token } : {}), ...headers } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => { const t = Buffer.concat(chunks).toString(); let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t, headers: res.headers }); });
    });
    req.on('error', reject); req.end(json ? JSON.stringify(json) : body);
  });
  return { b, root, calls, call, port, close: () => new Promise(r => server.close(r)).then(() => fs.rmSync(root, { recursive: true, force: true })) };
}

test('broker gate: token, loopback Host header, browser-originated requests refused; endpoint file written', async () => {
  const f = await fakeBroker();
  try {
    const ep = JSON.parse(fs.readFileSync(path.join(f.root, 'client', 'endpoint.json'), 'utf8'));
    assert.equal(ep.port, f.port); assert.equal(ep.token, f.b.token); assert.equal(ep.token.length, 64);
    assert.equal((await f.call('GET', '/status', { token: null })).status, 401);
    assert.equal((await f.call('GET', '/status', { token: 'x'.repeat(64) })).status, 401);
    assert.equal((await f.call('GET', '/status', { headers: { origin: 'http://localhost:5173' } })).status, 403);
    assert.equal((await f.call('GET', '/status', { headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
    assert.equal((await f.call('GET', '/status', { headers: { host: 'evil.example:80' } })).status, 403);
    const s = await f.call('GET', '/status');
    assert.equal(s.status, 200); assert.equal(s.json.admission.ok, true);
  } finally { await f.close(); }
});

test('broker ops: fixed op list, validated names, admission enforced by the broker, command passed as data', async () => {
  const three = ['a', 'b', 'c'].map(n => ({ name: 'lc-' + n, state: 'Running', count: 3, limit: 80, violations: [] }));
  const f = await fakeBroker({ vms: three });
  try {
    assert.equal((await f.call('POST', '/op', { json: { op: 'add-nic', name: 'x' } })).status, 400);
    assert.equal((await f.call('POST', '/op', { json: { op: 'create', name: "x';Add-VMNetworkAdapter" } })).status, 400);
    const r = await f.call('POST', '/op', { json: { op: 'create', name: 'd' } });
    assert.equal(r.status, 409); assert.match(r.json.err, /CPU budget/);
    assert.ok(!f.calls.some(c => c.op === 'create'), 'refused create never reaches PowerShell');
  } finally { await f.close(); }
  const g = await fakeBroker();
  try {
    const r = await g.call('POST', '/op', { json: { op: 'create', name: 'd' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const c = g.calls.find(x => x.op === 'create');
    assert.equal(c.name, 'lc-d'); assert.equal(c.cfg.cpuCount, 3); assert.equal(c.cfg.cpuLimit, 80); assert.equal(c.cfg.memoryMB, 6144); assert.equal(c.cfg.memoryDynamic, true); assert.equal(c.cfg.memoryStartupMB, 2048); assert.equal(c.cfg.memoryMinMB, 1024);
    const cmd = "Get-Process; 'quote' \"dq\" $(whoami)";
    await g.call('POST', '/op', { json: { op: 'exec', name: 'd', command: cmd, timeoutSec: 99999 } });
    const e = g.calls.find(x => x.op === 'exec');
    assert.equal(e.command, cmd, 'command travels verbatim as a JSON value'); assert.equal(e.timeoutSec, 600, 'timeout clamped');
    const audit = fs.readFileSync(path.join(g.root, 'log', 'audit.jsonl'), 'utf8');
    assert.match(audit, /"op":"create"/); assert.match(audit, /"op":"exec"/);
  } finally { await g.close(); }
  const h = await fakeBroker({ baseExists: false });
  try { const r = await h.call('POST', '/op', { json: { op: 'create', name: 'd' } }); assert.equal(r.status, 409); assert.match(r.json.err, /no base image/); }
  finally { await h.close(); }
});

test('broker files: bytes stream in and out through its private work dir (never a client-chosen host path)', async () => {
  const f = await fakeBroker();
  try {
    const up = await f.call('PUT', '/copyin?name=d&guest=' + encodeURIComponent('C:\\lc\\in\\..\\..\\x.sys'), { body: 'DRIVER-BYTES' });
    assert.equal(up.status, 200, up.text);
    const c = f.calls.find(x => x.op === 'copyin');
    assert.equal(c.uploaded, 'DRIVER-BYTES');
    assert.ok(c.hostPath.startsWith(path.join(f.root, 'work')), c.hostPath);
    assert.ok(!fs.existsSync(c.hostPath), 'upload deleted after copy');
    assert.equal((await f.call('PUT', '/copyin?name=d&guest=relative.sys', { body: 'x' })).status, 400);
    const down = await f.call('POST', '/copyout', { json: { name: 'd', guestPath: 'C:\\Windows\\MEMORY.DMP', hostPath: 'C:\\Windows\\evil' } });
    assert.equal(down.text, 'GUEST-BYTES'); assert.equal(down.headers['x-lc-kind'], 'file');
    const co = f.calls.find(x => x.op === 'copyout');
    assert.ok(co.hostPath.startsWith(path.join(f.root, 'work')), 'client hostPath ignored');
    const iso = await f.call('POST', '/base', { json: { iso: 'C:\\Windows\\System32\\x.iso' } });
    assert.equal(iso.status, 400); assert.match(iso.json.err, /must be in|not found/);
  } finally { await f.close(); }
});

test('fast watchdog: findings are audited, the watcher is revived when it exits', async () => {
  const { EventEmitter } = await import('node:events');
  const f = await fakeBroker();
  const spawned = [];
  const fakeSpawn = () => {
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = { end: s => { c.input = JSON.parse(s); } }; c.kill = () => {};
    spawned.push(c); return c;
  };
  try {
    const w = f.b.startWatcher(fakeSpawn);
    assert.equal(spawned[0].input.op, 'watch'); assert.equal(spawned[0].input.intervalSec, 5);
    spawned[0].stdout.emit('data', 'VIOLATION lc-a: network adapter x1 (fixed, VM turned off)\n');
    spawned[0].emit('close', 1);
    await new Promise(r => setTimeout(r, 5300));
    assert.equal(spawned.length, 2, 'revived');
    w.stop();
    const audit = fs.readFileSync(path.join(f.root, 'log', 'audit.jsonl'), 'utf8');
    assert.match(audit, /"op":"watch","ok":false,"out":"VIOLATION lc-a/); assert.match(audit, /watch-restart/);
  } finally { await f.close(); }
  assert.match(fs.readFileSync(OPS, 'utf8'), /'watch' \{[\s\S]*Test-Isolation \$_\.Name -Fix[\s\S]*Start-Sleep -Seconds \$interval/);
});

test('broker client talks to the broker through the endpoint file', async () => {
  const g = await fakeBroker();
  try {
    process.env.LC_VMBROKER_ROOT = g.root;
    const c = await import('../vm/broker-client.mjs?t=' + Date.now());
    const s = await c.status(); assert.equal(s.logicalCpus, 12);
    const e = await c.exec('d', 'hostname', 30); assert.equal(e.ok, true);
    const d = tmp('lcc-'); fs.writeFileSync(path.join(d, 'a.txt'), 'A'); fs.mkdirSync(path.join(d, 'sub')); fs.writeFileSync(path.join(d, 'sub', 'b.txt'), 'B'); fs.writeFileSync(path.join(d, 'secret.key'), 'K');
    const ci = await c.copyIn('d', d, 'C:\\lc\\in\\pkg', file => !file.endsWith('.key'));
    assert.equal(ci.out, 'copied 2 files to C:\\lc\\in\\pkg', JSON.stringify(ci));
    const ups = g.calls.filter(x => x.op === 'copyin');
    assert.equal(ups.length, 1, 'a folder travels as one zip'); assert.equal(ups[0].guestPath, 'C:\\lc\\in\\pkg.lcpkg.zip');
    assert.ok(g.calls.some(x => x.op === 'exec' && /Expand-Archive -LiteralPath 'C:\\lc\\in\\pkg\.lcpkg\.zip' -DestinationPath 'C:\\lc\\in\\pkg'/.test(x.command)));
    const co = await c.copyOut('d', 'C:\\x.txt', path.join(d, 'out.txt'));
    assert.equal(co.ok, true); assert.equal(fs.readFileSync(path.join(d, 'out.txt'), 'utf8'), 'GUEST-BYTES');
    fs.rmSync(d, { recursive: true, force: true });
  } finally { delete process.env.LC_VMBROKER_ROOT; await g.close(); }
});

test('leases: holder and expiry', () => {
  const home = tmp('lcv-');
  vm.writeLeases(home, { 'lc-a': { agent: 'lead-drv', since: new Date().toISOString() }, 'lc-b': { agent: 'lead-drv', since: new Date(Date.now() - 5 * 3600e3).toISOString() } });
  assert.equal(vm.leaseOk(home, 'lc-a', 'lead-drv'), true);
  assert.equal(vm.leaseOk(home, 'lc-a', 'lead-other'), false);
  assert.equal(vm.leaseOk(home, 'lc-b', 'lead-drv', 240), false, 'expired');
  assert.equal(vm.leaseOk(home, 'lc-none', 'lead-drv'), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('model tasks are refused before any model call: un-leased VM; browsertest outside a VM, without serve:, bad url', () => {
  const root = tmp('lcvr-');
  spawnSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'w')); fs.mkdirSync(path.join(root, 'dist'));
  const task = (f, meta) => fs.writeFileSync(path.join(root, 'w', f), `---\n${meta}\nexplore: off\n---\nTest it.\n`);
  task('01-run.md', 'role: vmtest\nvm: never-leased-xyz');
  task('02-web.md', 'role: browsertest\nurl: http://localhost:4173\nserve: dist');
  task('03-web.md', 'role: browsertest\nvm: qa-gate-vm');
  task('04-web.md', 'role: browsertest\nvm: qa-gate-vm\nserve: dist\nurl: https://example.com');
  task('05-web.md', 'role: browsertest\nvm: qa-gate-vm\nserve: ../outside');
  task('06-web.md', 'role: browsertest\nvm: never-leased-xyz\nserve: dist');
  task('07-web.md', 'role: browsertest\nvm: qa-gate-vm\nserve: dist\nwith: w/01-run.md');
  task('08-web.md', 'role: browsertest\nvm: qa-gate-vm\nserve: out\nbuild: build; rm -rf');
  task('09-web.md', 'role: browsertest\nvm: qa-gate-vm\nserve: out\nbuild: build');
  task('10-web.md', 'role: browsertest\nvm: never-leased-xyz\nserve: out\nbuild: build\nwith: w/nothing.md');
  task('11-web.md', 'role: browsertest\nvm: never-live-xyz\nlive: on');
  const run = f => spawnSync(process.execPath, [LC, 'run', 'w/' + f, '--agent', 'qa-agent', '--no-review', '--no-learn'], { cwd: root, encoding: 'utf8', timeout: 120000 });
  const expect = { '01-run.md': /not leased to agent qa-agent/, '02-web.md': /only inside a leased lc VM/, '03-web.md': /needs "serve:/,
    '04-web.md': /localhost/, '05-web.md': /inside the repository/, '06-web.md': /not leased to agent qa-agent/,
    '07-web.md': /with: needs "build:/, '08-web.md': /npm script name/, '09-web.md': /needs a package\.json/,
    '11-web.md': /needs a running dev server in lc-never-live-xyz/ };
  const check = (f, re) => { const r = run(f); assert.match(r.stdout, new RegExp('ERROR[\\s\\S]*' + re.source), f + ': ' + r.stdout + r.stderr); };
  for (const [f, re] of Object.entries(expect)) check(f, re);
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  check('10-web.md', /with: w\/nothing\.md has no staged result/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('build mode: source stage = working tree (no secrets/.lc/node_modules/ignored) + staged task edits; deps keyed by lockfile', async () => {
  const lc = await import('../bin/lc.mjs');
  const root = tmp('lcbs-');
  const w = (rel, s) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), s); };
  w('package.json', '{"scripts":{"build":"x"}}'); w('package-lock.json', '{"v":1}'); w('.gitignore', 'dist\nnode_modules\n');
  w('src/a.ts', 'WORKING'); w('src/b.ts', 'B'); w('.env', 'SECRET=1'); w('dist/old.js', 'old'); w('node_modules/x/i.js', 'x');
  w('.lc/t/t1.md', 'x'); w('.lc/t/t1.work/b/src/a.ts', 'STAGED'); w('.lc/t/t1.work/b/src/new.ts', 'NEW');
  w('.lc/t/t1.result.json', JSON.stringify({ files: [{ rel: 'src/a.ts', staged: 't1.work/b/src/a.ts' }, { rel: 'src/new.ts', staged: 't1.work/b/src/new.ts' }, { rel: '../evil.ts', staged: 't1.work/b/src/a.ts' }] }));
  spawnSync('git', ['init', '-q'], { cwd: root });
  const s = lc.buildSourceStage(root, '.lc/t/t1.md');
  const list = d => fs.readdirSync(d, { recursive: true }).map(f => f.replace(/\\/g, '/')).filter(f => fs.statSync(path.join(d, f)).isFile()).sort();
  try {
    assert.deepEqual(list(s.dir), ['.gitignore', 'package-lock.json', 'package.json', 'src/a.ts', 'src/b.ts', 'src/new.ts']);
    assert.equal(fs.readFileSync(path.join(s.dir, 'src/a.ts'), 'utf8'), 'STAGED');
    assert.deepEqual(s.overlaid, ['.lc/t/t1.md']);
    assert.ok(!fs.existsSync(path.join(path.dirname(s.dir), 'evil.ts')));
  } finally { fs.rmSync(s.dir, { recursive: true, force: true }); }
  const k1 = lc.depsKey(root); w('package-lock.json', '{"v":2}');
  assert.match(k1, /^npm-[0-9a-f]{12}$/); assert.notEqual(lc.depsKey(root), k1, 'a lockfile change needs new deps');
  fs.rmSync(root, { recursive: true, force: true });
});

test('lc never launches the model browser on the host (only a dummy launcher that throws)', () => {
  const src = fs.readFileSync(LC, 'utf8');
  const uses = src.match(/bt\.makeBrowserTools\([^\n]*/g) || [];
  assert.ok(uses.length >= 1);
  for (const u of uses) assert.match(u, /launch: \(\) => \{ throw new Error\('host browser disabled'\)/, u);
  assert.doesNotMatch(src, /require\([^)]*puppeteer|import[^\n]*puppeteer/, 'lc.mjs itself never loads puppeteer');
});

test('browser origin rules', () => {
  assert.deepEqual(bt.parseOrigin('http://localhost:4173/game'), { origin: 'http://localhost:4173', hostPort: 'localhost:4173' });
  for (const bad of ['https://example.com', 'http://localhost', 'file:///C:/x', 'http://192.168.1.5:80', 'ftp://localhost:21', '', 'http://localhost.evil.com:80'])
    assert.throws(() => bt.parseOrigin(bad), bad);
  const o = 'http://127.0.0.1:4173';
  assert.equal(bt.allowedUrl('http://127.0.0.1:4173/assets/a.js', o), true);
  assert.equal(bt.allowedUrl('data:image/png;base64,xx', o), true);
  for (const bad of ['http://127.0.0.1:8088/v1/models', 'http://localhost:4173/', 'file:///C:/Windows/win.ini', 'https://example.com/', 'ws://127.0.0.1:4173/'])
    assert.equal(bt.allowedUrl(bad, o), false, bad);
  const a = bt.launchArgs('127.0.0.1:4173', [800, 600]);
  assert.ok(a.includes('--proxy-server=http://127.0.0.1:9') && a.some(x => x.startsWith('--host-resolver-rules=MAP * ~NOTFOUND')));
  assert.ok(!a.some(x => /no-sandbox/.test(x)), 'Chrome sandbox stays on');
});

const havePuppeteer = fs.existsSync(path.join(HERE, '..', 'runtime', 'browser', 'node_modules', 'puppeteer-core'));
test('browser containment: only the task origin is reachable (live, headless)', { skip: !(browserPath() && havePuppeteer) && 'no browser/puppeteer' }, async () => {
  const hits = [];
  const A = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<h1>App</h1><button id="b" onclick="document.body.dataset.c=1">Go</button>'); });
  const B = http.createServer((q, r) => { hits.push(q.url); r.setHeader('access-control-allow-origin', '*'); r.end('B'); });
  B.on('upgrade', (q, s) => { hits.push('ws'); s.destroy(); });
  await new Promise(r => A.listen(0, '127.0.0.1', r)); await new Promise(r => B.listen(0, '127.0.0.1', r));
  const pb = B.address().port, out = tmp('lcbt-');
  // (lc runs this page only inside a VM; here the same module is checked directly on the host.)
  const t = bt.makeBrowserTools({ url: `http://127.0.0.1:${A.address().port}`, outDir: out, opts: { executablePath: browserPath() } });
  try {
    assert.match(await t.call('browser_goto', '{"path":"/"}'), /HTTP 200/);
    assert.match(await t.call('browser_click', '{"selector":"#b"}'), /clicked/);
    assert.equal(await t.call('browser_eval', '{"expression":"document.body.dataset.c"}'), '"1"');
    assert.match(await t.call('browser_goto', JSON.stringify({ path: `http://127.0.0.1:${pb}/` })), /refused/);
    assert.match(await t.call('browser_goto', '{"path":"file:///C:/Windows/win.ini"}'), /refused/);
    for (const e of [`fetch('http://127.0.0.1:${pb}/f').then(r=>r.text()).catch(()=> 'ERR')`, `fetch('http://localhost:${pb}/f').then(r=>r.text()).catch(()=> 'ERR')`,
      `fetch('https://example.com/').then(r=>r.status).catch(()=> 'ERR')`, `fetch('file:///C:/Windows/win.ini').then(r=>r.text()).catch(()=> 'ERR')`,
      `new Promise(res=>{const w=new WebSocket('ws://127.0.0.1:${pb}/'); w.onopen=()=>res('OPEN'); w.onerror=()=>res('ERR'); setTimeout(()=>res('ERR'),4000)})`])
      assert.equal(await t.call('browser_eval', JSON.stringify({ expression: e })), '"ERR"', e);
    await t.call('browser_eval', JSON.stringify({ expression: `(window.open('http://127.0.0.1:${pb}/p'), location.href='http://127.0.0.1:${pb}/n', 1)` }));
    await new Promise(r => setTimeout(r, 1500));
    assert.match(await t.call('browser_screenshot', '{"name":"x"}'), /saved/);
  } finally {
    await t.close(); A.close(); B.close();
  }
  assert.deepEqual(hits, [], 'nothing reached the forbidden server');
  assert.ok(!fs.readdirSync(out).some(f => f.startsWith('profile-')), 'profile deleted');
  fs.rmSync(out, { recursive: true, force: true });
});

test('admission with dynamic memory needs the start size + reserve, not the cap', async () => {
  const { admit } = await import('../vm/vm.mjs');
  const host = { hyperv: { available: true }, logicalCpus: 12, cpuLoadPct: 5, freeMB: 9000, vms: [] };
  const o = { cpuShare: 0.2, maxTotalShare: 0.6, maxHostCpuLoad: 85, memoryMB: 6144, ramReserveMB: 6144, memoryDynamic: true, memoryStartupMB: 2048 };
  assert.equal(admit(host, o).ok, true);
  assert.equal(admit(host, { ...o, memoryDynamic: false }).ok, false);
  assert.match(admit({ ...host, freeMB: 7000 }, o).reasons.join(), /2048 MB for the VM/);
});
