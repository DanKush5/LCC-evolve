import test from 'node:test';
import assert from 'node:assert/strict';
import { activeTier } from '../bin/tier.mjs';
const cat = { a: { file: 'x/Big.gguf', tier: 'loose' }, b: { file: 'Small.gguf', tier: 'guided' }, c: { file: 'None.gguf' }, d: { file: 'Mid.gguf', capability: 'medium' } };
test('config tier wins (legacy names map to capability)', () => assert.deepEqual(activeTier({ tier: 'loose', model: 'Small.gguf' }, cat), { tier: 'high', from: 'config' }));
test('catalogue match by basename', () => { assert.equal(activeTier({ model: 'models/x/big.gguf' }, cat).tier, 'high'); assert.equal(activeTier({ model: 'Mid.gguf' }, cat).tier, 'medium'); });
test('unknown or unmeasured model defaults to low', () => { assert.equal(activeTier({ model: 'zzz.gguf' }, cat).tier, 'low'); assert.equal(activeTier({ model: 'None.gguf' }, cat).tier, 'low'); });

import { tierReadLine } from '../bin/tier.mjs';
test('tierReadLine: low names base skills, never a tiers/low folder', () => { assert.match(tierReadLine('low'), /base skills \(no tier folder\)/); assert.match(tierReadLine('guided'), /base skills/); assert.doesNotMatch(tierReadLine('low'), /tiers\/low/); assert.match(tierReadLine('high'), /tiers\/high\//); });
