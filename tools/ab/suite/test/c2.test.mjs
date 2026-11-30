import test from 'node:test'; import assert from 'node:assert/strict'; import { Emitter } from '../src/events.mjs';
test('existing', () => { const e = new Emitter(); const got = []; const off = e.on('x', v => got.push(v)); e.emit('x', 1); off(); e.emit('x', 2); assert.deepEqual(got, [1]); });
test('once', () => { const e = new Emitter(); let n = 0; e.once('x', () => n++); assert.equal(e.emit('x'), 1); assert.equal(e.emit('x'), 0); assert.equal(n, 1);
  const off = e.once('y', () => n += 10); off(); e.emit('y'); assert.equal(n, 1); });
test('wildcard after named, with name', () => { const e = new Emitter(); const log = []; e.on('*', (name, ...a) => log.push(['*', name, ...a])); e.on('x', (...a) => log.push(['x', ...a]));
  assert.equal(e.emit('x', 5, 6), 2); assert.deepEqual(log, [['x', 5, 6], ['*', 'x', 5, 6]]); });
test('unsubscribe during emit is safe', () => { const e = new Emitter(); const log = []; const off = e.on('x', () => { log.push('a'); off(); }); e.on('x', () => log.push('b'));
  e.emit('x'); e.emit('x'); assert.deepEqual(log, ['a', 'b', 'b']); });
