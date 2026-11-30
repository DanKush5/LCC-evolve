// v5 writer cap: coordination.maxActiveTasks (base cap) unless loopV5.maxWriters is set; never the v3 cap of 4.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as c5 from '../bin/chainv5.mjs';

test('v5 writerCap uses the base (coordination.maxActiveTasks) cap unless loopV5.maxWriters is set', () => {
  assert.equal(c5.writerCap({ _v3: true, _v5: true, loopV5: {} }, 8), 8);
  assert.equal(c5.writerCap({ _v3: true, _v5: true }, 10), 10);
  assert.equal(c5.writerCap({ _v3: true, _v5: true, loopV5: { maxWriters: 6 } }, 8), 6);
  assert.equal(c5.writerCap({ _v5: true, loopV5: { maxWriters: 0 } }, 8), 8);
});
