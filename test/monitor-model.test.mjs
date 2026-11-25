// Model pass and CLI tests: modelPass behavior and main(argv, ctx) CLI.
// Contract: docs/monitor-spec.md. node:test + node:assert/strict.
// Style: test/power.test.mjs. Use fs.mkdtempSync temp dirs as home, injected fakes.
// Never real nvidia-smi, powershell or network. Write ONLY this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { modelPass } from '../bin/monitor-model.mjs';
import { main } from '../bin/monitor-cli.mjs';
import { openAlerts, readState, writeState } from '../bin/monitor.mjs';
import os from 'node:os';

const mkHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-test-'));

// Fixture: minimal ctx for modelPass
const makeCtx = (home) => ({
  home,
  cfg: { monitor: {} },
  now: Date.now,
  runner: null,
  improveAdd: null,
  probes: {},
});

// Fixture: runner that can throw or return severity
const makeRunner = (throws = false, ret = 'SEVERITY: ok') => {
  return async () => {
    if (throws) throw new Error('runner failed');
    return ret;
  };
};

// Fixture: injected runner for modelPass
// Rule 1: when a test depends on a config lock or override, check the code path that honours it and set that lock explicitly in the test; the value is ignored unless locked.
// Rule 2: In tests, send every write to a temp directory, never the real project tree; create every subdirectory the code under test reads or writes.
test('modelPass: runner called only when findings exist, or force, or baselineEveryHours elapsed', async () => {
  const home = mkHome();
  const ctx = makeCtx(home);
  ctx.runner = makeRunner();

  // No findings, no force, no baselineElapsed -> runner not called
  const ev1 = { findings: [], text: '' };
  let called = false;
  ctx.runner = async () => { called = true; return 'SEVERITY: ok'; };
  await modelPass(ctx, ev1);
  assert.equal(called, false, 'runner not called without findings');

  // With findings -> runner called
  const ev2 = { findings: [{ key: 'test' }], text: '' };
  called = false;
  ctx.runner = async () => { called = true; return 'SEVERITY: ok'; };
  await modelPass(ctx, ev2);
  assert.equal(called, true, 'runner called with findings');

  // With force -> runner called even without findings
  called = false;
  ctx.runner = async () => { called = true; return 'SEVERITY: ok'; };
  await modelPass(ctx, ev1, { force: true });
  assert.equal(called, true, 'runner called with force');

  // With baselineEveryHours elapsed -> runner called
  const nowMs = Date.now() - 4 * 3600 * 1000; // 4 hours ago
  ctx.now = () => nowMs;
  writeState(home, { ...readState(home), lastModelAt: nowMs - 4 * 3600 * 1000 });
  called = false;
  ctx.runner = async () => { called = true; return 'SEVERITY: ok'; };
  await modelPass(ctx, ev1);
  assert.equal(called, true, 'runner called after baselineEveryHours elapsed');
});

test('modelPass: modelMaxPerDay budget stops further calls', async () => {
  const home = mkHome();
  const ctx = makeCtx(home);
  const budget = 2;
  ctx.cfg.monitor.modelMaxPerDay = budget;
  ctx.runner = makeRunner();

  // First call succeeds
  const ev = { findings: [{ key: 'test' }], text: '' };
  await modelPass(ctx, ev);

  // Second call succeeds
  await modelPass(ctx, ev);

  // Third call should be skipped due to budget
  let called = false;
  ctx.runner = async () => { called = true; return 'SEVERITY: ok'; };
  const result = await modelPass(ctx, ev);
  assert.equal(called, false, 'runner not called after budget exhausted');
  assert.equal(result.skipped, true, 'returns skipped when budget exhausted');
});

test('modelPass: throwing runner raises no alert', async () => {
  const home = mkHome();
  const ctx = makeCtx(home);
  ctx.runner = makeRunner(true);

  const ev = { findings: [{ key: 'test' }], text: '' };
  const result = await modelPass(ctx, ev);

  assert.equal(result.error, 'runner failed', 'returns error on runner failure');
  // Verify checks.jsonl was written (runner failure recorded there)
  const checksFile = path.join(home, 'state', 'monitor', 'checks.jsonl');
  assert.ok(fs.existsSync(checksFile), 'checks.jsonl written on runner failure');
  const checks = fs.readFileSync(checksFile, 'utf8').trim().split('\n').pop();
  assert.ok(checks && checks.includes('error'), 'checks.jsonl contains error');
  // Verify no alert was raised (no alerts.jsonl entry with model)
  const alertsFile = path.join(home, 'state', 'monitor', 'alerts.jsonl');
  assert.ok(!alertsFile || !fs.existsSync(alertsFile), 'no alerts.jsonl on runner failure');
});

test('modelPass: runner receives tools=none and no commands', async () => {
  const home = mkHome();
  const ctx = makeCtx(home);
  const received = { tools: null, commands: null };
  ctx.runner = async (opts) => {
    received.tools = opts?.tools;
    received.commands = opts?.commands;
    return 'SEVERITY: ok';
  };

  const ev = { findings: [{ key: 'test' }], text: '' };
  await modelPass(ctx, ev);

  assert.equal(received.tools, 'none', 'runner receives tools=none');
  assert.equal(received.commands, undefined, 'runner receives no commands');
});

test('cli main: ack <id> returns 0 and bannerLine becomes empty', async () => {
  const home = mkHome();
  const ctx = { home, cfg: {}, probes: {} };
  // Create state/monitor directory first
  fs.mkdirSync(path.join(home, 'state', 'monitor'), { recursive: true });
  // Create a fake alert
  const alertId = 'abc123';
  const ts = Date.now();
  const alert = { id: alertId, ts, sev: 'act', key: 'test', title: 'Test alert', evidence: [], options: [] };
  fs.writeFileSync(path.join(home, 'state', 'monitor', 'alerts.jsonl'), JSON.stringify(alert) + '\n');

  const result = await main(['ack', alertId], ctx);
  assert.equal(result, 0, 'ack returns 0');

  // bannerLine is derived from open alerts (not stored in state.json); no open alerts -> empty banner.
  assert.equal(openAlerts(home).length, 0, 'no open alerts after ack');
  const events = fs.readFileSync(path.join(home, 'state', 'monitor', 'alerts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.ack === alertId), 'ack event appended to alerts.jsonl');
});

test('cli main: log prints alerts', async () => {
  const home = mkHome();
  const ctx = { home, cfg: {}, probes: {} };
  // Create state/monitor directory first
  fs.mkdirSync(path.join(home, 'state', 'monitor'), { recursive: true });
  const alert = { id: 'abc', ts: Date.now(), sev: 'act', key: 'test', title: 'Test', evidence: ['evidence'], options: [] };
  fs.writeFileSync(path.join(home, 'state', 'monitor', 'alerts.jsonl'), JSON.stringify(alert) + '\n');

  const output = [];
  const ctx2 = { ...ctx, home };
  const origLog = console.log;
  console.log = (...args) => output.push(args.join(' '));

  await main(['log'], ctx2);
  console.log = origLog;

  assert.ok(output.some(l => l.includes('act')), 'log output contains severity');
  assert.ok(output.some(l => l.includes('Test')), 'log output contains title');
});

test('cli main: --wait-alert prints alert and returns 0', async () => {
  const home = mkHome();
  const ctx = { home, cfg: {}, probes: {} };
  // Create state/monitor directory first
  fs.mkdirSync(path.join(home, 'state', 'monitor'), { recursive: true });

  const alert = { id: 'abc', ts: Date.now(), sev: 'act', key: 'test', title: 'Test', evidence: [], options: [] };
  fs.writeFileSync(path.join(home, 'state', 'monitor', 'alerts.jsonl'), JSON.stringify(alert) + '\n');

  const output = [];
  const origLog = console.log;
  console.log = (...args) => output.push(args.join(' '));

  const result = await main(['--wait-alert'], ctx);
  console.log = origLog;

  assert.equal(result, 0, '--wait-alert returns 0');
  assert.ok(output.some(l => l.includes('act')), 'output contains severity');
  assert.ok(output.some(l => l.includes('Test')), 'output contains title');
});
