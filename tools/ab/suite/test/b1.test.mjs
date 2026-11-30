import test from 'node:test'; import assert from 'node:assert/strict'; import { orderTotal, applyDiscount, withTax, lineTotal, toCents } from '../src/pricing.mjs';
test('rounded total', () => { assert.equal(orderTotal([{ price: 19.99, qty: 3 }], 10), 64.77); assert.equal(orderTotal([{ price: 0.1, qty: 1 }, { price: 0.2, qty: 1 }]), 0.36); });
test('clamps', () => { assert.equal(orderTotal([{ price: 10, qty: 1 }], 150), 0); assert.equal(orderTotal([{ price: 10, qty: 1 }], -10), 12); });
test('ignores qty<=0', () => { assert.equal(orderTotal([{ price: 5, qty: 0 }, { price: 2, qty: 2 }, { price: 9, qty: -1 }]), 4.8); assert.equal(orderTotal([]), 0); });
test('exports kept', () => { assert.equal(applyDiscount(100, 10), 90); assert.equal(withTax(10), 12); assert.equal(lineTotal(2, 3), 6); assert.equal(toCents(1.5), 150); });
