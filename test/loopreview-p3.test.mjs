// loop-review P3 (D97): Haiku group verdict carries CATEGORY; loopv5-log records haikuCat + repairAdd/repairDel.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGroupVerdicts, lineDelta, REPAIR_CATEGORIES } from '../bin/loopv5.mjs';
import { logLoopRow } from '../bin/chainv5.mjs';

test('parseGroupVerdicts reads CATEGORY, strips it from the note, tolerates old/invalid lines', () => {
  const t = [
    'TASK a: FIXED [CATEGORY: import] - 2 lines, added missing import of foo',
    'TASK b: PASS [CATEGORY: none] - draft was right',
    'TASK c: FIXED - no category here',
    'TASK d: FIXED [CATEGORY: weird] - x',
    'TASK e: ESCALATE [CATEGORY: spec-gap] - WRONG: item 3 missing',
  ].join('\n');
  const v = parseGroupVerdicts(t, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual([v.get('a').result, v.get('a').cat, v.get('a').note], ['FIXED', 'import', '2 lines, added missing import of foo']);
  assert.equal(v.get('b').cat, 'none'); assert.equal(v.get('c').cat, 'unknown'); assert.equal(v.get('d').cat, 'unknown');
  assert.equal(v.get('e').cat, 'spec-gap'); assert.ok(v.get('e').note.startsWith('WRONG:'));
  assert.equal(v.get('f').result, 'NONE'); assert.equal(v.get('f').cat, '');
  assert.equal(REPAIR_CATEGORIES.length, 7);
});
test('lineDelta counts added/removed lines of a repair', () => {
  assert.deepEqual(lineDelta('a\nb\nc', 'a\nb\nc'), { add: 0, del: 0 });
  assert.deepEqual(lineDelta('a\nb', 'import x\na\nb'), { add: 1, del: 0 });
  assert.deepEqual(lineDelta('a\nb\nc', 'a\nB'), { add: 1, del: 2 });
  assert.deepEqual(lineDelta(undefined, 'x'), { add: 1, del: 1 }); // missing draft = one empty line
});
test('logLoopRow writes haikuCat/repairAdd/repairDel for a haiku stage row; none for writer rows', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lv5p3-'));
  logLoopRow(home, { task: '/w/wv/01-a.md', status: 'OK', v5: { haiku: { verdict: 'FIXED', cat: 'import', repairAdd: 1, repairDel: 0 } } }, { wave: 'wv', agent: 'x', role: 'coder' });
  logLoopRow(home, { task: '/w/wv/02-b.md', status: 'OK', v5: { haiku: { verdict: 'FIXED' } } }, { wave: 'wv', agent: 'x', role: 'coder' });
  logLoopRow(home, { task: '/w/wv/03-c.md', status: 'OK', v5: {} }, { wave: 'wv', agent: 'x', role: 'coder' });
  const rows = fs.readFileSync(path.join(home, 'state', 'loopv5-log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(rows[0].haikuCat, 'import'); assert.equal(rows[0].repairAdd, 1); assert.equal(rows[0].repairDel, 0);
  assert.equal(rows[1].haikuCat, undefined); assert.equal('haikuCat' in rows[2], false);
});
