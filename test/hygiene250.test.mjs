// Brief 250: docs must not contain control characters (generated "\v"/"\b" escapes), install-broker.ps1 is cwd-independent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['.git', '.lc', '.lcmem', 'node_modules', 'state', 'runtime', 'logs']);
function* mdFiles(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* mdFiles(p);
    else if (e.name.endsWith('.md')) yield p;
  }
}

test('no control characters U+0000-U+0008, U+000B, U+000C in *.md', () => {
  const bad = [];
  for (const f of mdFiles(root)) {
    const t = fs.readFileSync(f, 'utf8');
    const m = /[\x00-\x08\x0b\x0c]/.exec(t);
    if (m) bad.push(`${path.relative(root, f)}:${t.slice(0, m.index).split('\n').length}`);
  }
  assert.deepEqual(bad, [], 'control characters (usually a \v or \b escape in generated text): ' + bad.join(', '));
});

test('install-broker.ps1: no cwd/PATH dependence, usage prints the full path, re-run defaults', () => {
  const t = fs.readFileSync(path.join(root, 'vm/broker/install-broker.ps1'), 'utf8');
  assert.ok(!/Get-Location|$PWD|Set-Location|Resolve-Path ./.test(t), "must not use the current directory");
  assert.match(t, /\$PSCommandPath/);
  assert.match(t, /-ExecutionPolicy Bypass -File/);
  assert.match(t, /\$PSBoundParameters\.ContainsKey\('ClientUser'\)/);
  assert.match(t, /refusing the elevated admin account/);
  assert.match(t, /\$prevNode/);
  assert.match(t, /\$prevCfg\.vmRoot/);
  assert.doesNotMatch(t, /\$env:USERNAME/);
});

test('install-broker.ps1 parses (PowerShell tokenizer)', { skip: process.platform !== 'win32' }, () => {
  const f = path.join(root, 'vm/broker/install-broker.ps1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${f.replace(/'/g, "''")}',[ref]$null,[ref]$e);if($e){$e|%{$_.Message};exit 1}`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
