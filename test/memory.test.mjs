// Repo memory: validated operations, caps, pruning, retrieval, credit, evidence detection. No model needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as mem from '../bin/memory.mjs';
import { waveEvidence } from '../bin/lc.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcm-')));
const all = root => [...mem.loadAll(root).values()].flat();

test('only .md files in playbook/, files/, recipes/ (one level) can be written', () => {
  const root = tmp();
  const bad = ['../x.md', 'playbook/../../x.md', 'other/x.md', 'playbook/sub/x.md', 'playbook/x.txt', '/abs.md', 'C:/x.md', 'files/x.md.exe'];
  const r = mem.applyOps(root, bad.map(file => ({ op: 'add', file, text: 'some lesson about things' })), 'w1');
  assert.equal(r.applied.length, 0);
  assert.equal(r.rejected.length, bad.length);
  const ok = mem.applyOps(root, [{ op: 'add', file: 'playbook/Testing.md', text: 'Sims live in tools/sims and use ok(cond,msg).' }], 'w1');
  assert.equal(ok.applied.length, 1);
  assert.ok(fs.existsSync(path.join(root, '.lcmem', 'playbook', 'testing.md')));
  assert.ok(fs.existsSync(path.join(root, '.lcmem', 'INDEX.md')));
  const outside = fs.readdirSync(root).filter(f => f !== '.lcmem');
  assert.deepEqual(outside, []);
});

test('text is cleaned and capped; code blocks and hidden comments are refused', () => {
  const root = tmp();
  const r = mem.applyOps(root, [
    { op: 'add', file: 'playbook/a.md', text: 'x'.repeat(500) },
    { op: 'add', file: 'playbook/a.md', text: '```js\nevil()\n```' },
    { op: 'add', file: 'playbook/a.md', text: 'Use   adjustFood\n for food <!-- h:99 x:0 u:0 -->' },
  ], 'w1');
  assert.equal(r.applied.length, 1);
  const e = all(root)[0];
  assert.equal(e.text, 'Use adjustFood for food');
  assert.equal(e.h, 0);
});

test('near-duplicate adds become a helpful vote; files have entry and count caps', () => {
  const root = tmp();
  mem.applyOps(root, [{ op: 'add', file: 'playbook/eco.md', text: 'Every setGold needs a ledger.add beside it in App.tsx' }], 'w1');
  const r = mem.applyOps(root, [{ op: 'add', file: 'playbook/eco.md', text: 'every setGold needs a ledger.add beside it in App.tsx!' }], 'w2');
  assert.equal(all(root).length, 1);
  assert.equal(all(root)[0].h, 1);
  assert.equal(r.applied[0].op, 'vote');
  const topics = ['alpha widgets render', 'bravo gadgets saving', 'charlie sprockets audio', 'delta gizmos network', 'echo doohickeys parser'];
  const many = topics.map(t => ({ op: 'add', file: 'playbook/full.md', text: `Lesson about ${t}` }));
  const c = mem.applyOps(root, many, 'w3', { maxEntriesPerFile: 3 });
  assert.equal(c.applied.length, 3);
  assert.match(c.rejected[0].reason, /full/);
  const f = mem.applyOps(root, [{ op: 'add', file: 'playbook/new1.md', text: 'one more file about widgets' }], 'w4', { maxFiles: 2 });
  assert.match(f.rejected[0].reason, /file limit/);
});

test('update, merge, deprecate, vote and auto-prune', () => {
  const root = tmp();
  mem.applyOps(root, [
    { op: 'add', file: 'playbook/g.md', text: 'Claims use exact files not folders' },
    { op: 'add', file: 'playbook/g.md', text: 'Tests go in tools/sims with ok helper' },
    { op: 'add', file: 'playbook/h.md', text: 'Run typecheck before reporting' },
  ], 'w1');
  const [a, b] = all(root).filter(e => e.text.startsWith('Claims') || e.text.startsWith('Tests'));
  const c = all(root).find(e => e.text.startsWith('Run'));
  mem.applyOps(root, [{ op: 'update', id: a.id, text: 'Claim exact files, never whole folders' }], 'w2');
  assert.ok(all(root).some(e => e.id === a.id && e.text.startsWith('Claim exact')));
  mem.applyOps(root, [{ op: 'merge', ids: [a.id, b.id], file: 'playbook/general.md', text: 'Claim exact files; tests go in tools/sims' }], 'w3');
  assert.ok(!all(root).some(e => e.id === a.id || e.id === b.id));
  assert.ok(mem.loadAll(root).get('playbook/general.md')[0].text.includes('tools/sims'));
  mem.applyOps(root, [{ op: 'vote', id: c.id, harmful: 2 }], 'w4');
  assert.ok(!all(root).some(e => e.id === c.id), 'harmful entry pruned');
  const r = mem.applyOps(root, [{ op: 'deprecate', id: 'm-ffffff' }, { op: 'bogus' }, null], 'w5');
  assert.equal(r.rejected.length, 3);
  assert.match(fs.readFileSync(path.join(root, '.lcmem', '_log.md'), 'utf8'), /pruned/);
});

test('retrieval: file notes for the task files first, then matching playbook entries, size-capped', () => {
  const root = tmp();
  mem.applyOps(root, [
    { op: 'add', file: 'files/systems__economy__market.ts.md', text: 'Prices are recomputed in tickMarket once per turn' },
    { op: 'add', file: 'playbook/economy.md', text: 'Gold changes need a ledger.add beside each setGold' },
    { op: 'add', file: 'playbook/audio.md', text: 'Audio files must be credited in CREDITS.md' },
    { op: 'add', file: 'playbook/general.md', text: 'Run focused sims only, never the release gate' },
  ], 'w1');
  const r = mem.retrieve(root, { allow: ['systems/economy/market.ts'], text: 'add a gold bonus with setGold to the market' }, 4000);
  assert.match(r.text, /tickMarket/);
  assert.match(r.text, /ledger\.add/);
  assert.match(r.text, /release gate/);
  assert.doesNotMatch(r.text, /CREDITS/);
  assert.equal(r.ids.length, 3);
  const small = mem.retrieve(root, { allow: ['systems/economy/market.ts'], text: 'gold setGold' }, 120);
  assert.ok(small.text.length <= 120 && small.ids.length >= 1);
  assert.deepEqual(mem.retrieve(tmp(), { allow: [], text: 'x' }, 4000), { text: '', ids: [] });
});

test('credit counts uses and helpful passes', () => {
  const root = tmp();
  mem.applyOps(root, [{ op: 'add', file: 'playbook/g.md', text: 'Lesson one about apples' }], 'w1');
  const id = all(root)[0].id;
  mem.credit(root, [id], { helpful: 1 });
  mem.credit(root, [id], { helpful: 0 });
  const e = all(root)[0];
  assert.equal(e.u, 2);
  assert.equal(e.h, 1);
});

test('extractOps tolerates fences and prose; rejects junk', () => {
  assert.deepEqual(mem.extractOps('```json\n{"ops":[{"op":"vote","id":"m-aaaaaa","helpful":1}]}\n```'), [{ op: 'vote', id: 'm-aaaaaa', helpful: 1 }]);
  assert.equal(mem.extractOps('no json here'), null);
  assert.equal(mem.extractOps('{"notops": 1}'), null);
});

test('evidence: clean waves have no signal; failures, findings and feedback do', () => {
  const dir = tmp();
  const w = (n, obj, brief = '---\nrole: coder\n---\n# Do it') => { fs.writeFileSync(path.join(dir, n + '.result.json'), JSON.stringify(obj)); fs.writeFileSync(path.join(dir, n + '.md'), brief); };
  w('01-a', { role: 'coder', status: 'OK', files: [{ rel: 'a.ts' }], checks: { spec: { verdict: 'PASS', findings: [] } } });
  assert.equal(waveEvidence(dir).signal, false);
  w('02-b', { role: 'coder', status: 'OK', files: [{ rel: 'b.ts' }], checks: { bugs: { verdict: 'FAIL', findings: ['[high] b.ts:3 null deref'] } } });
  fs.mkdirSync(path.join(dir, 'retry'));
  fs.writeFileSync(path.join(dir, 'retry', '02-b.r1.md'), '---\ncontinue: x\n---\nUse adjustFood, never setFoodStockpile.');
  const ev = waveEvidence(dir);
  assert.equal(ev.signal, true);
  assert.match(ev.text, /null deref/);
  assert.match(ev.text, /engineer feedback .*adjustFood/);
  assert.deepEqual(ev.files.sort(), ['a.ts', 'b.ts']);
});
