// Shared tool-call classifier (bin/callclass.mjs): synthetic cases + the labelled fixture (brief 260 step 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyCall, classifyCalls } from '../bin/callclass.mjs';
import { evaluate } from './helpers/classifier-eval.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ctx = { cwd: 'C:/Git Repos/Some-Game' };
const bash = command => ({ name: 'Bash', input: { command } });
const cls = (command, c = ctx) => classifyCall(bash(command), c);

test('reads of project source vs tool source', () => {
  assert.equal(classifyCall({ name: 'Read', input: { file_path: 'C:/Git Repos/Some-Game/App.tsx' } }, ctx), 'read-project-source');
  assert.equal(classifyCall({ name: 'Read', input: { file_path: 'C:/Users/x/local-coder/bin/lc.mjs' } }, ctx), 'read-tool-source');
  assert.equal(classifyCall({ name: 'Read', input: { file_path: 'C:/Git Repos/Some-Game/dev-notes/briefs/01-a.md' } }, ctx), 'read-doc');
  assert.equal(cls('cd "C:/Git Repos/Some-Game" && sed -n 1,40p ui/Panel.tsx | cut -c1-200'), 'read-project-source');
  assert.equal(cls('cd C:/Users/x/local-coder && grep -n "foo" bin/coord.mjs | head'), 'read-tool-source');
  assert.equal(cls('L=C:/Users/x/local-coder; sed -n 1,15p $L/test/a.test.mjs'), 'read-tool-source');
  assert.equal(cls('cd C:/Users/x/local-coder/runtime/browser && cd ../.. && grep -n x bin/lc.mjs'), 'read-tool-source');
});

test('docs, configs, logs and test output are not source reads', () => {
  assert.equal(cls('cat dev-notes/HANDOFF.md | head -40'), 'shell');
  assert.equal(cls('head -3 .lc/logs/2026-11-20.log; cat vite.qa.config.ts'), 'shell');
  assert.equal(cls('cat package.json; ls ui'), 'shell');
});

test('writes are edit-via-shell, never read-*', () => {
  assert.equal(cls('cat > test/a.test.mjs <<\'EOF\'\nimport x from "y"; cat bin/lc.mjs\nEOF'), 'edit-via-shell');
  assert.equal(cls('sed -i "s/a/b/" ui/Panel.tsx'), 'edit-via-shell');
  assert.equal(cls('node -e "require(\'fs\').writeFileSync(\'a.ts\', 1)"'), 'edit-via-shell');
  assert.equal(cls('cd C:/Users/x/local-coder; python3 --version; grep -n "fs.writeFileSync(" bin/lc.mjs'), 'read-tool-source');
  assert.equal(cls('node --test test/ > /tmp/suite.txt 2>&1; echo done >> /tmp/suite.txt'), 'direct-test');
  assert.equal(cls('lc sh -- "vite" > .lc/serve.log 2>&1 &'), 'lc-sh');
});

test('existing classes are unchanged', () => {
  assert.equal(cls('lc run .lc/w1 --agent a --settle --detach'), 'lc-run');
  assert.equal(cls('cat > w2/01.md <<\'E\'\nx\nE\nlc run w2 --agent a'), 'lc-run');
  assert.equal(cls('lc ask "what does X do?"'), 'lc-ask');
  assert.equal(cls('lc apply w1/01.md --agent a'), 'lc-apply');
  assert.equal(cls('lc claim ui/ --agent a'), 'lc-coord');
  assert.equal(classifyCall({ name: 'Edit', input: { file_path: 'a.ts' } }, ctx), 'hand-edit-source');
  assert.equal(classifyCall({ name: 'Write', input: { file_path: 'a.md' } }, ctx), 'hand-edit-doc');
});

const call = (command, result, t) => ({ name: 'Bash', input: { command }, result, ts: new Date(Date.UTC(2026, 10, 20, 12, 0, t)).toISOString(), tsEnd: new Date(Date.UTC(2026, 10, 20, 12, 0, t + 1)).toISOString() });

test('poll: only a repeat whose result is unchanged', () => {
  const same = 'WAIT TIMEOUT after 1802s: w4: 5/6 done, tasks missing results | KV est 55k/183k tokens | running 5/8';
  const later = 'WAIT TIMEOUT after 1800s: w4: 5/6 done, tasks missing results | KV est 61k/183k tokens | running 4/8';
  const progress = 'WAIT TIMEOUT after 1801s: w4: 6/6 done | KV est 10k/183k tokens';
  const out = classifyCalls([
    call('lc wait .lc/w4 --settle 2>&1 | tail -15', same, 0),
    call('lc wait .lc/w4 --settle 2>&1 | tail -15', later, 30),
    call('lc wait .lc/w4 --settle 2>&1 | tail -15', progress, 60),
  ], ctx);
  assert.deepEqual(out, ['lc-status', 'poll', 'lc-status']);
});

test('poll: first look, status after a change, other target and stale repeats are not polls', () => {
  const b = 'Updated: 12:00 | running 3/8 | queued 0 ## Claims _none_';
  assert.deepEqual(classifyCalls([call('lc board', b, 0), call('lc board | head -30', b + ' extra line that changed everything', 20)], ctx), ['lc-status', 'lc-status']);
  assert.deepEqual(classifyCalls([call('lc wait a --settle', 'x same result here long enough', 0), call('lc wait b --settle', 'x same result here long enough', 5)], ctx), ['lc-status', 'lc-status']);
  assert.deepEqual(classifyCalls([call('lc load', 'KV est 0k/183k | running 0/8 | queued 0 | idle', 0), call('lc load', 'KV est 0k/183k | running 0/8 | queued 0 | idle', 3600)], ctx), ['lc-status', 'lc-status'], 'repeat after > 10 min is a new look');
  assert.deepEqual(classifyCalls([call('lc board', b, 0), call('lc board', b, 20)], ctx), ['lc-status', 'poll']);
});

test('poll: mixed commands (other verbs) are never polls', () => {
  const r = 'KV est 0k/183k | running 0/8 | queued 0 | a new task would wait ~0s';
  assert.deepEqual(classifyCalls([call('lc load', r, 0), call('lc load; node bin/lc.mjs vm pool | head -2; diff -q a b', r, 20)], ctx).slice(1), ['lc-status']);
});

test('native waiting is its own class', () => {
  assert.equal(classifyCall({ name: 'Monitor', input: {} }, ctx), 'wait-native');
  assert.equal(cls('sleep 60'), 'wait-native');
});

test('labelled fixture: precision >= 85% (read-project-source, poll), poll recall >= 70%', t => {
  const r = evaluate(path.join(here, 'fixtures', 'classifier-labels.json'));
  if (r.missing.length || r.labelled < 100) return t.skip(`transcripts not on this machine (missing ${r.missing.length} chats)`);
  const rp = r.stat['read-project-source'], po = r.stat.poll;
  assert.ok(rp.precision >= 0.85, `read-project-source precision ${rp.precision} ${JSON.stringify(r.confusion)}`);
  assert.ok(po.precision >= 0.85, `poll precision ${po.precision} ${JSON.stringify(r.confusion)}`);
  assert.ok(po.recall >= 0.7, `poll recall ${po.recall} ${JSON.stringify(r.confusion)}`);
});
