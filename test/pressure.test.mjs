// Pool-pressure compaction trigger (owner 2026-11-27): largest contexts compact first, only while the pool is over budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import { underPressure } from '../bin/coord.mjs';

const adm = { budget: 100000, hard: 120000, reserve: 20000 };
const run = [{ id: 'a', ctx: 50000 }, { id: 'b', ctx: 30000 }, { id: 'c', ctx: 10000 }, { id: 'd', ctx: 25000 }];
test('over budget: top half by context compacts, bottom half does not', () => {
  assert.equal(underPressure(run, 'a', adm), true);
  assert.equal(underPressure(run, 'b', adm), true);
  assert.equal(underPressure(run, 'd', adm), false);
  assert.equal(underPressure(run, 'c', adm), false); // counted at reserve 20k, still smallest
});
test('under budget or unknown slot or no admission: no pressure', () => {
  assert.equal(underPressure([{ id: 'a', ctx: 50000 }, { id: 'b', ctx: 30000 }], 'a', adm), false);
  assert.equal(underPressure(run, 'zz', adm), false);
  assert.equal(underPressure(run, 'a', undefined), false);
});
