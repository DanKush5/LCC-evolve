// Red-team mode: scope gate, ledger, verdict/suspicious parsing, redaction, lockdown script, and that the gates
// refuse tasks before any model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as rt from '../bin/redteam.mjs';

const LC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lc.mjs');
const repo = () => { const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcrt-'))); spawnSync('git', ['init', '-q'], { cwd: r }); return r; };
const writeScope = (root, text) => { fs.mkdirSync(path.dirname(rt.scopeFile(root)), { recursive: true }); fs.writeFileSync(rt.scopeFile(root), text); };
const VALID = 'authorized-by: Owner\nexpires: 2099-01-01\ntargets:\n- this repository\n';

test('scope gate: missing, template, expired, valid', () => {
  const root = repo();
  assert.match(rt.scopeOk(root).reason, /no scope file/);
  writeScope(root, rt.SCOPE_TEMPLATE);
  assert.equal(rt.scopeOk(root).ok, false, 'unfilled template is not a scope');
  writeScope(root, VALID.replace('2099-01-01', '2020-01-01'));
  assert.match(rt.scopeOk(root).reason, /expired/);
  writeScope(root, VALID);
  const s = rt.scopeOk(root);
  assert.equal(s.ok, true); assert.deepEqual(s.scope.targets, ['this repository']);
});

test('redaction removes code blocks and caps lines', () => {
  const out = rt.redact('Found it:\n```js\nconst secret = 1;\nfetch(x)\n```\nshort `a()` and `' + 'x'.repeat(80) + '`\n' + 'y'.repeat(300));
  assert.doesNotMatch(out, /const secret/);
  assert.match(out, /\[code omitted: 2 lines/);
  assert.match(out, /`a\(\)`/);
  assert.ok(out.split('\n').every(l => l.length <= 201));
});

test('verdict and suspicious-point parsing', () => {
  const v = rt.parseVerdict('VERDICT: proven\nSEVERITY: High\nEVIDENCE: low-priv user read C:/secret.txt (marker LC-CANARY-7)\nATTEMPTS:\n- x');
  assert.deepEqual([v.verdict, v.severity], ['PROVEN', 'high']); assert.match(v.evidence, /LC-CANARY-7/);
  assert.equal(rt.parseVerdict('no idea').verdict, 'UNCLEAR');
  const s = rt.parseSuspicious('[S1][high] src/a.ts:4 no owner check — attack idea: x — prove: y\nnoise\n- [S2][low] b.c:9 z');
  assert.deepEqual(s.map(x => [x.n, x.severity]), [[1, 'high'], [2, 'low']]);
});

test('ledger: ids, duplicates, attempts; a proof is not overwritten by a later failure', () => {
  const root = repo();
  const a = rt.addHyp(root, 'auth', 'IDOR on /api/doc/:id');
  assert.equal(a.id, 'H1');
  assert.equal(rt.addHyp(root, 'auth', 'idor on /api/doc/:id ').duplicate, true);
  rt.addHyp(root, 'auth', 'path traversal in export');
  rt.recordAttempt(root, 'auth', 'H1', 'w/01.md', 'VERDICT: PROVEN\nSEVERITY: high\nEVIDENCE: read doc of user B');
  rt.recordAttempt(root, 'auth', 'H1', 'w/02.md', 'VERDICT: DISPROVEN\nEVIDENCE: other angle failed');
  const h1 = rt.readLedger(root, 'auth').items[0];
  assert.equal(h1.status, 'proven'); assert.deepEqual(h1.tasks, ['w/01.md', 'w/02.md']);
  assert.match(rt.renderLedger(rt.readLedger(root, 'auth')), /2 hypotheses: open 1, proven 1/);
  assert.throws(() => rt.setHyp(root, 'auth', 'H2', { status: 'pwned' }));
  assert.throws(() => rt.ledgerFile(root, '../x'));
});

test('lockdown script: outbound block per program, WER exclusion, no inbound/host-wide changes', () => {
  const s = rt.lockdownScript(['C:/lc/runtime/llama.cpp/llama-server.exe', "C:/o'x/codeql.exe"]);
  assert.match(s, /New-NetFirewallRule .*-Direction Outbound -Action Block -Program 'C:\/lc\/runtime\/llama.cpp\/llama-server.exe'/);
  assert.match(s, /-Program 'C:\/o''x\/codeql.exe'/, 'paths quoted as data');
  assert.match(s, /ExcludedApplications[\s\S]*'llama-server.exe' -Value 1/);
  assert.doesNotMatch(s, /Direction Inbound|Set-NetFirewallProfile/);
  assert.match(s, /if \(-not \(Test-Path \$wer\)\) \{ New-Item/, 'existing WER exclusions are kept');
  assert.deepEqual(rt.parseLockdownCheck('C:/a.exe|True|False\njunk\n'), [{ program: 'C:/a.exe', firewall: true, wer: false }]);
});

test('gates refuse before any model call: no scope, attacker without a VM', () => {
  const root = repo();
  fs.mkdirSync(path.join(root, 'w'));
  fs.writeFileSync(path.join(root, 'w', '01-hunt.md'), '---\nrole: hunter\nexplore: off\n---\nAudit auth.\n');
  let r = spawnSync(process.execPath, [LC, 'run', 'w/01-hunt.md', '--agent', 'rt-agent', '--no-review', '--no-learn'], { cwd: root, encoding: 'utf8', timeout: 120000 });
  assert.match(r.stdout, /ERROR[\s\S]*red-team task refused: no scope file/, r.stdout + r.stderr);
  writeScope(root, VALID);
  fs.writeFileSync(path.join(root, 'w', '02-atk.md'), '---\nrole: attacker\nexplore: off\n---\nTry IDOR.\n');
  r = spawnSync(process.execPath, [LC, 'run', 'w/02-atk.md', '--agent', 'rt-agent', '--no-review', '--no-learn'], { cwd: root, encoding: 'utf8', timeout: 120000 });
  assert.match(r.stdout, /ERROR[\s\S]*only inside a leased lc VM/, r.stdout + r.stderr);
});
