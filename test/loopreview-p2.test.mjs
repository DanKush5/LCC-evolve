// loop-review P2 (D98): allowed paths that do not exist are marked NEW FILE for the writer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { missingAllowPaths, NEW_FILE_HINT } from '../bin/loopv5.mjs';

test('missingAllowPaths lists only existing-less, non-glob paths (region suffix stripped, no dupes)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvp2-'));
  fs.writeFileSync(path.join(root, 'have.ts'), 'x');
  assert.deepEqual(missingAllowPaths(root, ['have.ts', 'new_unit_test.ts', 'new_unit_test.ts#r', 'src/**', 'a/b.ts']), ['new_unit_test.ts', 'a/b.ts']);
  assert.deepEqual(missingAllowPaths(root, []), []); assert.deepEqual(missingAllowPaths(root, undefined), []);
  assert.match(NEW_FILE_HINT, /empty SEARCH/);
});
test('lc.mjs wires the hint into the task allow line and the format-retry reminder', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lc.mjs'), 'utf8');
  assert.ok(/newFiles\.includes\(x\)\s*\?\s*`\$\{x\} \(\$\{v5\.NEW_FILE_HINT\}\)`/.test(src), 'allow line marks NEW FILE');
  assert.ok(/does not exist yet: \$\{v5\.NEW_FILE_HINT\}/.test(src), 'format-retry reminder names the create form');
});
