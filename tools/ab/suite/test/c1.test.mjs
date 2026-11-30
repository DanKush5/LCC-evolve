import test from 'node:test'; import assert from 'node:assert/strict'; import { listCommand } from '../src/list.mjs'; import { rows } from '../src/data.mjs';
test('tsv default unchanged', () => { assert.equal(listCommand(), '1\tbolt\t120\n2\twasher\t5\n3\tcable\t40\n4\tfuse\t1000'); assert.equal(listCommand({ tag: 'elec', format: 'tsv' }), '3\tcable\t40\n4\tfuse\t1000'); });
test('json', () => { assert.deepEqual(JSON.parse(listCommand({ format: 'json' })), rows); assert.deepEqual(JSON.parse(listCommand({ tag: 'small', format: 'json' })).map(r => r.id), [2, 4]); });
test('table', () => { assert.equal(listCommand({ format: 'table' }), ['id  name    qty', '1   bolt    120', '2   washer  5', '3   cable   40', '4   fuse    1000'].join('\n'));
  assert.equal(listCommand({ tag: 'hw', format: 'table' }), ['id  name    qty', '1   bolt    120', '2   washer  5'].join('\n')); });
test('unknown', () => { assert.throws(() => listCommand({ format: 'yaml' }), /^Error: unknown format/); });
