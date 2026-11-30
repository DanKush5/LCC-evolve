import test from 'node:test'; import assert from 'node:assert/strict'; import { paginate, pageCount } from '../src/paginate.mjs';
const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
test('pages', () => { assert.deepEqual(paginate(xs, 1, 3), { items: [1, 2, 3], page: 1, pages: 4 }); assert.deepEqual(paginate(xs, 4, 3), { items: [10], page: 4, pages: 4 }); assert.deepEqual(paginate(xs, 2, 5), { items: [6, 7, 8, 9, 10], page: 2, pages: 2 }); });
test('clamp', () => { assert.equal(paginate(xs, 9, 3).page, 4); assert.deepEqual(paginate(xs, 9, 3).items, [10]); assert.equal(paginate(xs, 0, 3).page, 1); assert.equal(paginate(xs, -5, 3).page, 1); });
test('empty and size', () => { assert.deepEqual(paginate([], 3, 4), { items: [], page: 1, pages: 0 }); assert.throws(() => paginate(xs, 1, 0), RangeError); assert.throws(() => paginate(xs, 1, 2.5), RangeError); assert.equal(pageCount(10, 3), 4); assert.equal(pageCount(9, 3), 3); });
