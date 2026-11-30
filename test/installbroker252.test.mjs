import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const s = readFileSync(new URL('../vm/broker/install-broker.ps1', import.meta.url), 'utf8');
const at = (re) => { const m = re.exec(s); assert.ok(m, String(re)); return m.index; };

test('all sources are staged outside $Root before the destructive wipe', () => {
  const stage = at(/Copy-Item -LiteralPath \$NodeExe -Destination "\$Stage\\node\.exe"/);
  const wipe = at(/Remove-Item -Recurse -Force\s*\n\s*\}\s*\n\s*foreach/);
  assert.ok(stage < wipe);
  assert.ok(at(/Stop-Broker\s*\ntry \{/) < wipe);
});
test('step 4 copies only from the stage, never from $NodeExe or $Src', () => {
  const body = s.slice(at(/Stop-Broker\s*\ntry \{/), at(/Remove-Item -Recurse -Force \$Stage/));
  assert.doesNotMatch(body, /\$NodeExe|\$Src/);
  assert.ok(body.includes('$Stage\\node.exe'));
});
test('failure after the wipe prints the exact recovery command', () => {
  assert.match(s, /catch \{[^}]*recover by re-running[^}]*\$RecoverCmd/s);
  assert.match(s, /\$RecoverCmd = .*-NodeExe/);
});
test('default NodeExe prefers a node outside $Root, falls back to the installed one', () => {
  const pref = at(/Get-Command node -CommandType Application/);
  const fall = at(/elseif \(Test-Path -LiteralPath \$prevNode/);
  assert.ok(pref < fall);
  assert.match(s, /StartsWith\("\$Root\\", \[StringComparison\]::OrdinalIgnoreCase\)/);
});
