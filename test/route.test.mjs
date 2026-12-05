import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRoute, tryLocalRoute, localCall, loadRouting } from '../bin/route.mjs';

function home(routes, backends) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-route-'));
  fs.mkdirSync(path.join(h, 'config')); fs.mkdirSync(path.join(h, 'state')); fs.mkdirSync(path.join(h, 'secrets'));
  fs.writeFileSync(path.join(h, 'secrets', 'api-key.txt'), 'k');
  fs.writeFileSync(path.join(h, 'config', 'routing.json'), JSON.stringify({ backends: backends || { local: { kind: 'local', baseUrl: 'http://x/v1', think: 'off' } }, routes: routes || {} }));
  return h;
}
const okFetch = text => async (url, o) => ({ ok: true, json: async () => ({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }), _body: JSON.parse(o.body) });

test('no route -> null (Claude default)', async () => {
  const h = home({});
  assert.equal(resolveRoute('triage', h), null);
  assert.equal(await tryLocalRoute('triage', 'p', { home: h, fetchImpl: okFetch('x') }), null);
});
test('routed job answers locally with runAgent shape', async () => {
  const h = home({ triage: 'local' });
  const r = await tryLocalRoute('triage', 'hello', { home: h, fetchImpl: okFetch(' ANSWER ') });
  assert.equal(r.ok, true); assert.equal(r.text, 'ANSWER'); assert.equal(r.cost, 0); assert.equal(r.usage.output, 3); assert.equal(r.backend, 'local');
});
test('tool jobs are never routed locally', async () => {
  const h = home({ verifier: 'local' });
  assert.equal(await tryLocalRoute('verifier', 'p', { tools: 'verifier', home: h, fetchImpl: okFetch('x') }), null);
});
test('local failure or empty answer falls through (null)', async () => {
  const h = home({ triage: 'local' });
  assert.equal(await tryLocalRoute('triage', 'p', { home: h, fetchImpl: async () => ({ ok: false, status: 500 }) }), null);
  assert.equal(await tryLocalRoute('triage', 'p', { home: h, fetchImpl: okFetch('   ') }), null);
  assert.equal(await tryLocalRoute('triage', 'p', { home: h, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), null);
});
test('think level maps to both template kwargs; machine file wins over shipped', async () => {
  const h = home({ triage: 'claude-checker' }, { 'claude-checker': { kind: 'claude' }, local: { kind: 'local', think: 'low' } });
  fs.writeFileSync(path.join(h, 'state', 'routing.local.json'), JSON.stringify({ routes: { triage: 'local' } }));
  assert.equal(resolveRoute('triage', h).backend, 'local');
  let body; const f = async (u, o) => { body = JSON.parse(o.body); return { ok: true, json: async () => ({ choices: [{ message: { content: 'a' } }] }) }; };
  await localCall(loadRouting(h).backends.local, 'p', { home: h, fetchImpl: f });
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: true, reasoning_effort: 'low' });
});
