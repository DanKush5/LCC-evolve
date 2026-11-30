// tools/review-metrics.mjs on a small synthetic transcript folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collect, aggregate, chatKind } from '../tools/review-metrics.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'review-metrics.mjs');
const use = (id, name, input) => ({ type: 'assistant', timestamp: '2026-11-20T12:00:00Z', cwd: 'C:/Git Repos/Game', message: { id: 'm' + id, usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 5 }, content: [{ type: 'tool_use', id: 'toolu_' + id, name, input }] } });
const res = (id, text) => ({ type: 'user', timestamp: '2026-11-20T12:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_' + id, content: text }] } });
const prompt = t => ({ type: 'user', timestamp: '2026-11-20T12:00:00Z', message: { content: t } });

function makeFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-'));
  const sd = path.join(dir, 'sess1', 'subagents'); fs.mkdirSync(sd, { recursive: true });
  const rows = [prompt('Read and follow dev-notes/briefs/9-x.md; your agent name is lead-x. LEAD.md applies.'),
    use('1', 'Read', { file_path: 'C:/Git Repos/Game/App.tsx' }), res('1', 'x'),
    use('2', 'Bash', { command: 'lc wait w1 --settle' }), res('2', 'WAIT TIMEOUT after 1800s: w1: 1/2 done'),
    use('3', 'Bash', { command: 'lc wait w1 --settle' }), res('3', 'WAIT TIMEOUT after 1801s: w1: 1/2 done'),
    use('4', 'Bash', { command: 'lc run w1 --agent lead-x' }), res('4', 'ok'),
    use('5', 'Bash', { command: 'sed -i s/a/b/ ui/P.tsx' }), res('5', '')];
  fs.writeFileSync(path.join(sd, 'agent-abcd1234.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const old = [{ ...prompt('Your agent name is tooling-1'), timestamp: '2026-10-01T00:00:00Z' }, { ...use('9', 'Read', { file_path: 'C:/x/local-coder/bin/lc.mjs' }), timestamp: '2026-10-01T00:00:00Z' }];
  fs.writeFileSync(path.join(sd, 'agent-eeee0000.jsonl'), old.map(r => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

test('collect + aggregate per kind with since and agents filters', () => {
  const dir = makeFolder();
  const chats = collect(dir, { since: '2026-11-01' });
  assert.equal(chats.length, 1);
  const c = chats[0];
  assert.equal(c.kind, 'lead'); assert.equal(c.agent, 'lead-x');
  assert.equal(c.counts['read-project-source'], 1); assert.equal(c.counts.poll, 1); assert.equal(c.counts['lc-run'], 1); assert.equal(c.counts['edit-via-shell'], 1);
  assert.equal(c.turns, 5); assert.equal(c.avgCtx, 1010); assert.equal(c.reread, 5050);
  assert.equal(aggregate(chats).lead.chats, 1);
  assert.equal(collect(dir, { agents: ['tooling'] }).length, 1);
  assert.equal(collect(dir, { agents: ['nobody'] }).length, 0);
});

test('chatKind rules', () => {
  assert.equal(chatKind('tooling-250', '', false), 'tooling');
  assert.equal(chatKind('lead-qa-cont2', '', false), 'qa');
  assert.equal(chatKind('', 'You are the architect (design only)', false), 'architect');
  assert.equal(chatKind('', 'hello', true), 'main');
});

test('CLI: --help and --json', () => {
  const h = spawnSync(process.execPath, [tool, '--help'], { encoding: 'utf8' });
  assert.equal(h.status, 0); assert.match(h.stdout, /transcript-folder/);
  const dir = makeFolder();
  const j = spawnSync(process.execPath, [tool, dir, '--since', '2026-11-01', '--json'], { encoding: 'utf8' });
  assert.equal(j.status, 0);
  const o = JSON.parse(j.stdout); assert.equal(o.chats.length, 1); assert.equal(o.kinds.lead.counts.poll, 1);
  const bad = spawnSync(process.execPath, [tool, path.join(dir, 'nope')], { encoding: 'utf8' });
  assert.equal(bad.status, 2); assert.match(bad.stderr, /folder not found/);
});
