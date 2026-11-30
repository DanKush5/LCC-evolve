import test from 'node:test'; import assert from 'node:assert/strict'; import { LRU } from '../src/lru.mjs';
test('lru basics', () => { const c = new LRU({ max: 2 }); c.set('a', 1).set('b', 2); assert.equal(c.get('a'), 1); c.set('c', 3);
  assert.equal(c.has('b'), false); assert.deepEqual(c.keys(), ['a', 'c']); assert.equal(c.size, 2); assert.equal(c.delete('a'), true); assert.equal(c.delete('zz'), false); });
test('has does not refresh recency', () => { const c = new LRU({ max: 2 }); c.set('a', 1).set('b', 2); c.has('a'); c.set('c', 3); assert.equal(c.get('a'), undefined); assert.equal(c.get('b'), 2); });
test('set refreshes and updates', () => { const c = new LRU({ max: 2 }); c.set('a', 1).set('b', 2).set('a', 9).set('c', 3); assert.equal(c.get('a'), 9); assert.equal(c.has('b'), false); });
test('ttl', () => { let t = 0; const c = new LRU({ max: 3, ttl: 100, now: () => t }); c.set('a', 1); t = 50; c.set('b', 2); t = 99; assert.equal(c.get('a'), 1); t = 100;
  assert.equal(c.get('a'), undefined); assert.equal(c.has('b'), true); assert.equal(c.size, 1); t = 150; assert.deepEqual(c.keys(), []); });
test('validation', () => { assert.throws(() => new LRU({ max: 0 }), RangeError); assert.throws(() => new LRU({}), RangeError); });
