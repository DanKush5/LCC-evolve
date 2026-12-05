// loop-review P4/P5/P8 (D99, D100, D103): rulebook lines exist in the skill files (also checked in the kit mirror when LC_KIT is set).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
test('P4: hand-back item 2 is a per-item coverage table and the manager bounces unevidenced DONE', () => {
  assert.match(rd('skill', 'local-coder', 'ref', 'HANDOFF-REPORT.md'), /Built vs acceptance: a table, one row per numbered brief item[\s\S]{0,80}done\/missing \| evidence/);
  assert.match(rd('skill', 'local-coder', 'MANAGER.md'), /per-item coverage table[\s\S]{0,160}goes back to the lead/);
});
test('P5: brief template has a Pattern line', () => {
  assert.match(rd('skill', 'local-coder', 'ref', 'BRIEFS.md'), /^Pattern: <one existing repo file/m);
});
test('P8: BRIEFS pins selectors for browser-check tasks', () => {
  assert.match(rd('skill', 'local-coder', 'ref', 'BRIEFS.md'), /browser-check task names exact selectors\/ids/);
});
test('P3: the group-reviewer skill asks for a fixed CATEGORY list', () => {
  const s = rd('skill', 'local-coder', 'HAIKU-GROUP.md');
  assert.match(s, /\[CATEGORY: <cat>\]/); assert.match(s, /syntax \| import \| css-a11y \| logic \| test-runtime \| spec-gap \| none/);
});
