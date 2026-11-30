// Brief 250: mechanisms ported from the live install into the kit.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import * as v5 from '../bin/loopv5.mjs';
import * as c5 from '../bin/chainv5.mjs';
import { resolveConfig } from '../bin/config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('loop v5: writerThink defaults to true and can be turned off per machine', () => {
  assert.equal(v5.V5_DEFAULTS.writerThink, true);
  const cfg = resolveConfig({ home: root, user: {}, hw: null });
  const o3 = {};
  const on = c5.writerConfigV5(cfg, o3, v5.v5Opts(cfg));
  assert.equal(on.roles.coder.think, true);
  const off = c5.writerConfigV5(cfg, o3, v5.v5Opts({ ...cfg, loopV5: { writerThink: false } }));
  assert.equal(off.roles.coder.think, false);
});

test('start.ps1 finds the harness CLI next to the node recorded in state/node-path.txt', () => {
  const t = fs.readFileSync(path.join(root, 'start.ps1'), 'utf8');
  assert.match(t, /node-path\.txt/);
  assert.match(t, /Scripts/);
});
