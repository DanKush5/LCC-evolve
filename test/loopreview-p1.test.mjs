// loop-review P1 (D96): task-log rows carry a run id; stats keeps one logical row per run; v5 promptTokens recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { taskRecord, dedupeTasks, buildStats } from '../bin/stats.mjs';

test('taskRecord carries run and promptTokens', () => {
  const r = taskRecord({ task: '/w/wv/01-a.md', status: 'OK', run: '2026-12-03T10:00:00.000Z', promptTokens: 900, tokens: 50, add: 2, del: 0 });
  assert.equal(r.run, '2026-12-03T10:00:00.000Z'); assert.equal(r.promptTok, 900);
  assert.equal(taskRecord({ task: '/w/wv/01-a.md', status: 'OK' }).run, '');
});
test('dedupeTasks: last row per (task, run) wins; distinct runs kept', () => {
  const mk = (t, run, outcome, extra = {}) => ({ t, agent: 'a', wave: 'w', task: '01', run, outcome, genTok: 10, ...extra });
  const out = dedupeTasks([mk('2026-12-03T10:00:00.000Z', 'R1', 'ESCALATE'), mk('2026-12-03T10:05:00.000Z', 'R1', 'PASS'), mk('2026-12-03T10:06:00.000Z', 'R2', 'FAIL')]);
  assert.equal(out.length, 2); assert.equal(out[0].outcome, 'PASS'); assert.equal(out[1].run, 'R2');
});
test('dedupeTasks legacy: same task+genTok within 3 s collapses; later retry kept', () => {
  const mk = t => ({ t, agent: 'a', wave: 'w', task: '01', outcome: 'PASS', genTok: 10 });
  const out = dedupeTasks([mk('2026-12-03T10:00:00.000Z'), mk('2026-12-03T10:00:00.002Z'), mk('2026-12-03T10:30:00.000Z')]);
  assert.equal(out.length, 2);
});
test('buildStats counts one task per logical run and sums promptTok', () => {
  const rows = [{ t: '2026-12-03T10:00:00Z', agent: 'a', wave: 'w', task: '01', run: 'R', kind: 'coder', outcome: 'ESCALATE', promptTok: 0 }, { t: '2026-12-03T10:00:01Z', agent: 'a', wave: 'w', task: '01', run: 'R', kind: 'coder', outcome: 'PASS', promptTok: 500 }];
  const st = buildStats(rows, []);
  assert.equal(st.totals.tasks, 1); assert.equal(st.groups.coder.promptTok, 500);
});
test('dedupeTasks drops .w/.fixN sub-result rows when the task row exists, keeps orphans', () => {
  const mk = (task, t = '2026-12-03T10:00:00Z') => ({ t, agent: 'a', wave: task.includes('.') ? '.v5' : 'w', task, outcome: 'PASS', genTok: 5 + task.length });
  const out = dedupeTasks([mk('01.w'), mk('01.fix1'), mk('01'), mk('02.w')]);
  assert.deepEqual(out.map(r => r.task), ['01', '02.w']);
});
