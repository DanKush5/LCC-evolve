import test from 'node:test'; import assert from 'node:assert/strict'; import { mkdtempSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { load, save, update } from '../src/store.mjs';
const d = mkdtempSync(join(tmpdir(), 's-'));
test('load missing -> {}', async () => { assert.deepEqual(await load(join(d, 'none.json')), {}); });
test('save/load', async () => { const p = join(d, 'a.json'); assert.equal(await save(p, { a: 1 }), undefined); assert.deepEqual(await load(p), { a: 1 }); });
test('bad json rejects', async () => { const p = join(d, 'bad.json'); writeFileSync(p, '{nope'); await assert.rejects(load(p), SyntaxError); });
test('update sync and async fn', async () => { const p = join(d, 'u.json'); assert.deepEqual(await update(p, o => ({ ...o, n: 1 })), { n: 1 }); assert.deepEqual(await update(p, async o => ({ ...o, n: o.n + 1 })), { n: 2 }); assert.deepEqual(await load(p), { n: 2 });
  await assert.rejects(update(p, () => { throw new Error('boom'); }), /boom/); assert.deepEqual(await load(p), { n: 2 }); });
