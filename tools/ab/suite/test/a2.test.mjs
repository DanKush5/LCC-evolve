import test from 'node:test'; import assert from 'node:assert/strict'; import { parseCsv, toObjects } from '../src/csv.mjs';
test('csv parse', () => {
  assert.deepEqual(parseCsv('a,b\n1,2\n'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsv('a,b\r\n1,2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsv('"x,y","he said ""hi""",z'), [['x,y', 'he said "hi"', 'z']]);
  assert.deepEqual(parseCsv('"line1\nline2",b\n'), [['line1\nline2', 'b']]);
  assert.deepEqual(parseCsv('a,,c\n,,\n'), [['a', '', 'c'], ['', '', '']]);
  assert.deepEqual(parseCsv(''), []);
  assert.throws(() => parseCsv('"abc'), /unterminated quote/);
});
test('toObjects', () => { assert.deepEqual(toObjects([['a', 'b'], ['1', '2'], ['3']]), [{ a: '1', b: '2' }, { a: '3', b: '' }]); assert.deepEqual(toObjects([]), []); });
