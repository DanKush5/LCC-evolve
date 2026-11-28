// Owner 2026-11-27: past ~30k tokens, old reads of EDITABLE files that were not used for a while become stubs (re-read
// before editing); force (hard cap) stubs every old editable read. Files in use and recent turns stay verbatim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planCompaction, editableStub, estimateTokens } from '../bin/compact.mjs';

const big = n => 'x'.repeat(n);
function hist(turns) { // turns: [{file, chars}] each one read_file call + result
  const m = [{ role: 'system', content: 's' }, { role: 'user', content: 'brief' }];
  turns.forEach((t, k) => {
    m.push({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + k, function: { name: 'read_file', arguments: JSON.stringify({ path: t.file }) } }] });
    m.push({ role: 'tool', tool_call_id: 'c' + k, content: `${t.file} lines 1-100 of 900:\n${big(t.chars)}` });
  });
  return m;
}
const allow = ['src/edit.ts'];
test('under 30k: editable reads stay', () => {
  const p = planCompaction(hist([{ file: 'src/edit.ts', chars: 20000 }, { file: 'a.ts', chars: 100 }, { file: 'b.ts', chars: 100 }, { file: 'c.ts', chars: 100 }, { file: 'd.ts', chars: 100 }, { file: 'e.ts', chars: 100 }]), { allow });
  assert.equal(p.sections.filter(s => s.kind === 'editable').length, 0);
});
test('over 30k: an idle old editable read is stubbed, a recently used one is kept', () => {
  const h = hist([{ file: 'src/edit.ts', chars: 60000 }, { file: 'a.ts', chars: 50000 }, { file: 'b.ts', chars: 100 }, { file: 'c.ts', chars: 100 }, { file: 'd.ts', chars: 100 }, { file: 'e.ts', chars: 100 }]);
  assert.ok(estimateTokens(h) > 30000);
  const p = planCompaction(h, { allow });
  const ed = p.sections.filter(s => s.kind === 'editable');
  assert.equal(ed.length, 1); assert.equal(p.needed, true);
  assert.match(editableStub(ed[0]), /read_file it again before editing/);
  const used = hist([{ file: 'src/edit.ts', chars: 60000 }, { file: 'a.ts', chars: 50000 }, { file: 'b.ts', chars: 100 }, { file: 'c.ts', chars: 100 }, { file: 'src/edit.ts', chars: 100 }, { file: 'e.ts', chars: 100 }]);
  assert.equal(planCompaction(used, { allow }).sections.filter(s => s.kind === 'editable').length, 0); // touched 2 turns ago: in use
});
test('force stubs old editable reads even when in use; the last turns stay whole', () => {
  const h = hist([{ file: 'src/edit.ts', chars: 3000 }, { file: 'src/edit.ts', chars: 3000 }, { file: 'b.ts', chars: 3000 }]);
  const p = planCompaction(h, { allow, keepTurns: 2, thresholdTokens: 0, minToolChars: 400, force: true });
  assert.deepEqual(p.sections.map(s => s.kind), ['editable']); // only the first turn is outside the last 2
});
