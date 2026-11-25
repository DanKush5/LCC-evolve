import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { gateChanges, isHumanOnly, IMPROVE_DEFAULTS } from '../bin/improve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Read improve.humanOnly from config/defaults.json
const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '../config/defaults.json'), 'utf8'));
const defaultsHumanOnly = defaults.improve?.humanOnly || IMPROVE_DEFAULTS.humanOnly;

test('improve.humanOnly contains SCOPE.md but no wildcard', () => {
  assert.ok(defaultsHumanOnly.includes('skill/redteam/SCOPE.md'), 'improve.humanOnly should contain skill/redteam/SCOPE.md');
  assert.ok(!defaultsHumanOnly.some(g => g === 'skill/redteam/**'), 'improve.humanOnly should NOT contain skill/redteam/**');
});

test('isHumanOnly works correctly for skill/redteam files', () => {
  const ic = { ...IMPROVE_DEFAULTS, humanOnly: defaultsHumanOnly };
  
  assert.strictEqual(isHumanOnly('skill/redteam/SCOPE.md', ic), true, 'SCOPE.md should be human-only');
  assert.strictEqual(isHumanOnly('skill/redteam/SKILL.md', ic), false, 'SKILL.md should NOT be human-only');
});

test('isHumanOnly works correctly for other human-only paths', () => {
  const ic = { ...IMPROVE_DEFAULTS, humanOnly: defaultsHumanOnly };
  
  assert.strictEqual(isHumanOnly('setup/x.ps1', ic), true, 'setup/x.ps1 should be human-only');
  assert.strictEqual(isHumanOnly('vm/a.ps1', ic), true, 'vm/a.ps1 should be human-only');
  assert.strictEqual(isHumanOnly('bin/lockdown.mjs', ic), true, 'bin/lockdown.mjs should be human-only');
  assert.strictEqual(isHumanOnly('bin/improve.mjs', ic), true, 'bin/improve.mjs should be human-only');
  assert.strictEqual(isHumanOnly('bin/agentcli.mjs', ic), true, 'bin/agentcli.mjs should be human-only');
  assert.strictEqual(isHumanOnly('bin/redteam.mjs', ic), true, 'bin/redteam.mjs should be human-only');
  assert.strictEqual(isHumanOnly('config/profiles/x.json', ic), true, 'config/profiles/x.json should be human-only');
});

test('gateChanges needsHuman for SCOPE.md vs SKILL.md', () => {
  const ic = { ...IMPROVE_DEFAULTS, humanOnly: defaultsHumanOnly };
  
  const scopeProposal = [{
    file: 'skill/redteam/SCOPE.md',
    old: 'Scope rules old text of plain prose. '.repeat(3),
    next: 'Scope rules old text of plain prose. '.repeat(3) + ' Add one plain sentence.'
  }];
  assert.strictEqual(gateChanges(scopeProposal, ic).needsHuman, true, 'SCOPE.md edit should need human review');
  
  const skillProposal = [{
    file: 'skill/redteam/SKILL.md',
    old: 'Some existing content. '.repeat(3),
    next: 'Some existing content. '.repeat(3) + ' Add one sentence.'
  }];
  const skillResult = gateChanges(skillProposal, ic);
  assert.strictEqual(skillResult.needsHuman, false, 'SKILL.md edit should NOT need human review');
  assert.strictEqual(skillResult.ok, true, 'SKILL.md edit should be OK');
});

test('SCOPE.md contains required words', () => {
  const scopeContent = fs.readFileSync('skill/redteam/SCOPE.md', 'utf8');
  assert.ok(scopeContent.includes('lc VM') || scopeContent.includes('VMs'), 'SCOPE.md should contain lc VM or VMs');
  assert.ok(scopeContent.includes('MCP'), 'SCOPE.md should contain MCP');
  assert.ok(scopeContent.includes('lockdown'), 'SCOPE.md should contain lockdown');
});

test('SKILL.md references SCOPE.md and does not contain Execution only in lc VMs', () => {
  const skillContent = fs.readFileSync('skill/redteam/SKILL.md', 'utf8');
  assert.ok(skillContent.includes('SCOPE.md'), 'SKILL.md should reference SCOPE.md');
  assert.ok(!skillContent.includes('Execution only in lc VMs'), 'SKILL.md should NOT contain Execution only in lc VMs');
});
