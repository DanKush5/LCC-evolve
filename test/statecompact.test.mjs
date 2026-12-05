import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sections, plan, archive, check, mustKeep, missing, shrink, apply, protectedUnits, candidates, digestBlock } from '../bin/statecompact.mjs';

const doc = `# MANAGER-STATE
Updated 2026-11-30
## Situation
- lead-x brief 301 running, see D12.
## Next actions
1. run \`lc board\`
## Architect check 2026-11-30
old narration D5 in dev-notes/briefs/300-x.md
## 2026-12-02 NEW SESSION
more old text commit abc1234
## HANDOFF (2026-12-03, owner)
live handoff. STOP: do not touch X.
`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));

test('plan keeps schema sections; protection is explicit (no auto-keep of newest/handover)', () => {
  const { move } = plan(doc);
  assert.deepEqual(move.map(s => s.title), ['Architect check 2026-11-30', '2026-12-02 NEW SESSION', 'HANDOFF (2026-12-03, owner)']);
  assert.deepEqual(plan(doc.replace('## HANDOFF (2026-12-03, owner)', '## HANDOFF (2026-12-03, owner) {keep}')).move.length, 2);
});
test('archive is verbatim, idempotent, leaves pointers', () => {
  const d = tmp(), f = path.join(d, 'MANAGER-STATE.md'), log = path.join(d, 'MANAGER.md');
  fs.writeFileSync(f, doc); fs.writeFileSync(log, 'log\n');
  const r = archive(f, log, { stamp: '2026-12-04', force: true });
  assert.equal(r.moved, 3);
  const out = fs.readFileSync(f, 'utf8'), lg = fs.readFileSync(log, 'utf8');
  assert.match(out, /-> archived "Architect check 2026-11-30" to MANAGER\.md#archived-from-manager-state-md-2026-12-04-architect-check-2026-11-30/);
  assert.ok(lg.includes('old narration D5 in dev-notes/briefs/300-x.md') && lg.includes('commit abc1234'));
  assert.ok(!out.includes('## 2026-12-02 NEW SESSION') && lg.includes('live handoff. STOP'));
  assert.equal(archive(f, log, { force: true }).moved, 0); // second run: nothing left
  assert.equal(fs.readFileSync(log, 'utf8'), lg);
});
test('dry run writes nothing; refuses DECISIONS.md', () => {
  const d = tmp(), f = path.join(d, 'MANAGER-STATE.md'); fs.writeFileSync(f, doc);
  archive(f, path.join(d, 'L.md'), { dryRun: true, force: true });
  assert.equal(fs.readFileSync(f, 'utf8'), doc); assert.ok(!fs.existsSync(path.join(d, 'L.md')));
  assert.throws(() => archive(path.join(d, 'DECISIONS.md'), path.join(d, 'L.md')), /refusing/);
});
test('check reports cap overrun', () => {
  const d = tmp(), f = path.join(d, 'MANAGER-STATE.md'); fs.writeFileSync(f, doc + 'x'.repeat(7000));
  assert.equal(check(f).over, true);
});
test('mustKeep extracts ids, paths, commands, shas', () => {
  const { tokens } = mustKeep('lead-foo did D12 on brief 301 in systems/x/y.ts with `lc sh` sha abc1234f at 2026-12-03 saving 20%');
  for (const t of ['lead-foo', 'D12', 'brief 301', 'systems/x/y.ts', '`lc sh`', 'abc1234f', '2026-12-03', '20%']) assert.ok(tokens.includes(t), t);
});
test('shrink repairs lost tokens and re-appends verbatim; apply swaps', async () => {
  const d = tmp(), f = path.join(d, 'ARCHITECT-STATE.md');
  fs.writeFileSync(f, '# A\n## Situation\n' + 'Narration that is long. '.repeat(30) + '\n- D12 brief 301 in dev-notes/x.md\n');
  let n = 0;
  const call = async () => (++n, 'short summary'); // never restores tokens
  const r = await shrink(f, { call, minChars: 100 });
  assert.equal(n, 2); assert.equal(r.lost.length, 0);
  const s = fs.readFileSync(f + '.shrunk', 'utf8');
  assert.ok(s.includes('Kept verbatim:') && s.includes('D12') && s.includes('dev-notes/x.md'));
  assert.ok(fs.existsSync(f + '.DROPPED.md'));
  apply(f); assert.equal(fs.readFileSync(f, 'utf8'), s); assert.ok(!fs.existsSync(f + '.shrunk'));
});

const mdoc = '# S\n## Situation\nx\n## Old notes\nnarration one\nRule: pool is 5 max <!-- keep -->\n[keep] NEVER delete X\n<!-- keep -->\nblock line A\n\nblock line B\n<!-- /keep -->\nplain filler\n## Law {keep}\nwhole section\n\ntext\n## Other\nfiller 2\n';
test('3 marker forms stay verbatim in place; rest archived', () => {
  const d = tmp(), f = path.join(d, 'MANAGER-STATE.md'), log = path.join(d, 'MANAGER.md'); fs.writeFileSync(f, mdoc);
  archive(f, log, { force: true, stamp: '2026-12-04' });
  const out = fs.readFileSync(f, 'utf8');
  for (const u of protectedUnits(mdoc)) assert.ok(out.includes(u), u);
  assert.ok(out.includes('## Law {keep}\nwhole section\n\ntext') && !out.includes('narration one') && !out.includes('plain filler'));
  assert.ok(fs.readFileSync(log, 'utf8').includes('narration one'));
});
test('verbatim check aborts and writes nothing when a protected unit cannot stay verbatim', () => {
  // an unclosed block runs to the end of its section; a unit that the output cannot contain is simulated by a lone \r heading
  const d = tmp(), f = path.join(d, 'MANAGER-STATE.md'), log = path.join(d, 'L.md');
  const bad = '# S\n## Old\n[keep] a\r\nfiller\n';
  fs.writeFileSync(f, bad);
  const r = archive(f, log, { force: true });
  assert.ok(r.moved === 1 && fs.readFileSync(f, 'utf8').includes('[keep] a')); // verbatim holds even with CR
  const f2 = path.join(d, 'M2-STATE.md'); fs.writeFileSync(f2, mdoc);
  assert.throws(() => archive(f2, log, { force: true, _mutate: o => o.replace('NEVER delete X', 'never delete x') }), /aborted, nothing written/);
  assert.equal(fs.readFileSync(f2, 'utf8'), mdoc); assert.ok(!fs.readFileSync(log, 'utf8').includes('narration one'));
});
test('digest keeps whole lines of the 305-miss types, clips at 240, caps at 600', () => {
  const t = '## S\n- Pool: never more than 5 workers at once\n- To sleep when idle run `lc config set idle.sleep true` now\n- kit port is commit e35ad8f in lc-kit\n- reviewer for D74 is Haiku\n- ' + 'z'.repeat(300) + ' D5\n';
  const c = candidates(t);
  assert.ok(c.some(x => x.line.includes('`lc config set idle.sleep true`')) && c.some(x => x.line.includes('commit e35ad8f')) && c.some(x => x.line.includes('reviewer for D74')));
  assert.ok(c.every(x => x.line.length <= 240));
  const big = '## S\n' + Array.from({ length: 30 }, (_, i) => '- run `lc cmd' + i + '` and also pad pad pad pad pad pad').join('\n');
  const b = digestBlock(big, 'M.md#x'); assert.match(b, /\+\d+ more lines in M\.md#x/); assert.ok(b.length < 800);
});
test('check --candidates lists lines, warns on unprotected policy headings, reports protected over cap', () => {
  const d = tmp(), f = path.join(d, 'STEERING.md'); fs.writeFileSync(f, '# s\n## Owner decisions\n- NEVER x `lc sh`\n## Big {keep}\n' + 'y'.repeat(2500) + '\n');
  const r = check(f, { candidates: true }).lines.join('\n');
  assert.match(r, /WARN: "Owner decisions"/); assert.match(r, /cand t0: NEVER x/); assert.match(r, /protected text alone is/);
});
test('refuse list unchanged', () => {
  for (const n of ['DECISIONS.md', 'BATCH-1.md', 'FINAL-REVIEW.md', 'HANDOFF.md']) assert.throws(() => archive(path.join(os.tmpdir(), n), 'x'), /refusing/);
});
