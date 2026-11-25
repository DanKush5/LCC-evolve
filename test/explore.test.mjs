// Sandbox tests for explore mode: the worker may read ONLY non-ignored, non-secret files of one repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, buildFileIndex, guardRead, makeExploreTools, decideThink, isDenied } from '../bin/lc.mjs';

const LIM = { maxCalls: 50, maxReadLines: 100, maxChars: 100000, maxGrepHits: 50 };

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lcx-')));
  const repo = path.join(base, 'repo');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'build'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'secrets'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const A = 1;\n// TOKEN_MARK in source\n');
  fs.writeFileSync(path.join(repo, 'src', 'deep', 'b.js'), 'export const B = 2;\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=TOKEN_MARK\n');
  fs.writeFileSync(path.join(repo, 'secrets', 'k.txt'), 'TOKEN_MARK\n');
  fs.writeFileSync(path.join(repo, 'server.pem'), 'TOKEN_MARK\n');
  fs.writeFileSync(path.join(repo, 'build', 'out.js'), 'TOKEN_MARK ignored build\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n');
  fs.writeFileSync(path.join(outside, 'private.txt'), 'TOKEN_MARK outside\n');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['add', '-A'], { cwd: repo });
  // junction inside the repo pointing outside it (created after `git add`, so it is untracked and not ignored)
  fs.symlinkSync(outside, path.join(repo, 'src', 'link'), 'junction');
  return { base, repo, outside };
}

test('repoRoot resolves the git top level from a subfolder', () => {
  const { repo } = fixture();
  assert.equal(repoRoot(path.join(repo, 'src', 'deep')), fs.realpathSync(repo));
});

test('index excludes ignored, secret and git files', () => {
  const { repo } = fixture();
  const idx = buildFileIndex(fs.realpathSync(repo));
  assert.ok(idx.has('src/a.js'));
  assert.ok(idx.has('src/deep/b.js'));
  for (const f of ['.env', 'secrets/k.txt', 'server.pem', 'build/out.js']) assert.ok(!idx.has(f), f);
  assert.ok(![...idx].some(f => f.startsWith('src/link')), 'junction contents must not be indexed');
  assert.ok(![...idx].some(f => f.startsWith('.git/')));
});

test('guardRead refuses everything outside the repo or not indexed', () => {
  const { repo, outside } = fixture();
  const root = fs.realpathSync(repo);
  const idx = buildFileIndex(root);
  idx.add('src/link/private.txt'); // even if a junction file slipped into the index, realpath must stop it
  assert.equal(guardRead(root, idx, 'src/a.js').rel, 'src/a.js');
  assert.equal(guardRead(root, idx, './src\\a.js').rel, 'src/a.js');
  for (const p of ['../outside/private.txt', 'src/../../outside/private.txt', path.join(outside, 'private.txt'),
    'C:/Windows/win.ini', '/etc/passwd', '.env', 'secrets/k.txt', 'build/out.js', '.git/config', 'src/link/private.txt', 'nope.js']) {
    assert.ok(guardRead(root, idx, p).error, p);
  }
});

test('tools never return outside or secret content', () => {
  const { repo } = fixture();
  const root = fs.realpathSync(repo);
  const t = makeExploreTools(root, buildFileIndex(root), LIM);
  const g = t.call('grep', JSON.stringify({ pattern: 'TOKEN_MARK' }));
  assert.match(g, /src\/a\.js:2/);
  assert.doesNotMatch(g, /\.env|secrets|pem|build|outside/);
  assert.match(t.call('read_file', JSON.stringify({ path: '../outside/private.txt' })), /refused/);
  assert.match(t.call('read_file', JSON.stringify({ path: 'src/link/private.txt' })), /not readable|refused/);
  assert.match(t.call('read_file', JSON.stringify({ path: '.env' })), /not readable/);
  assert.match(t.call('list_dir', JSON.stringify({ path: '..' })), /refused/);
  const root_ls = t.call('list_dir', '{}');
  assert.match(root_ls, /src\//);
  assert.doesNotMatch(root_ls, /\.env|secrets|build|server\.pem/);
  const rd = t.call('read_file', JSON.stringify({ path: 'src/a.js', start_line: 2, end_line: 2 }));
  assert.equal(rd.replace(/\n\[explore: \d+\/\d+ calls used\]$/, ''), 'src/a.js lines 2-2 of 3:\n// TOKEN_MARK in source'); // the budget note is appended to every result
});

test('big files: no-range read returns the outline; ranged reads are capped', () => {
  const { repo } = fixture();
  const body = Array.from({ length: 900 }, (_, i) => (i % 100 === 0 ? `export function f${i}() {` : `  // line ${i + 1}`)).join('\n');
  fs.writeFileSync(path.join(repo, 'src', 'big.ts'), body);
  const root = fs.realpathSync(repo);
  const t = makeExploreTools(root, buildFileIndex(root), { ...LIM, maxReadLines: 400, bigFileLines: 600, bigReadLines: 200 });
  const top = t.call('read_file', JSON.stringify({ path: 'src/big.ts' }));
  assert.match(top, /has 900 lines: too big to read from the top/);
  assert.match(top, /^\s+101: export function f100\(\) \{/m);
  assert.doesNotMatch(top, /line 2\b/);
  const r = t.call('read_file', JSON.stringify({ path: 'src/big.ts', start_line: 100, end_line: 700 }));
  assert.match(r, /^src\/big\.ts lines 100-299 of 900:/);
  // small files keep the full read limit and still read from the top
  assert.match(t.call('read_file', JSON.stringify({ path: 'src/a.js' })), /^src\/a\.js lines 1-3 of 3:/);
});

test('allow entries with a #region suffix allow the plain file', async () => {
  const { safeRel } = await import('../bin/lc.mjs');
  const root = fs.realpathSync(fixture().repo);
  assert.equal(safeRel(root, 'App.tsx', ['App.tsx#government']).rel, 'App.tsx');
  assert.match(safeRel(root, 'Other.tsx', ['App.tsx#government']).error, /not in allow list/);
  assert.equal(safeRel(root, 'src/x/y.ts', ['src/**/*.ts']).rel, 'src/x/y.ts');
});

test('grace read: works past the budget, small ranges only, read tools only', () => {
  const { repo } = fixture();
  fs.writeFileSync(path.join(repo, 'src', 'mid.ts'), Array.from({ length: 500 }, (_, i) => `// l${i + 1}`).join('\n'));
  const root = fs.realpathSync(repo);
  const t = makeExploreTools(root, buildFileIndex(root), { ...LIM, maxCalls: 1 });
  t.call('list_dir', '{}'); t.call('list_dir', '{}');
  assert.match(t.call('read_file', JSON.stringify({ path: 'src/a.js' })), /BUDGET EXHAUSTED/);
  const g = t.grace('read_file', JSON.stringify({ path: 'src/mid.ts', start_line: 10, end_line: 400 }));
  const m = /^src\/mid\.ts lines 10-(\d+) of 500:/.exec(g);
  assert.ok(m && +m[1] <= 129, g.slice(0, 60)); // at most 120 lines, whatever the read limit
  assert.equal(t.grace('vm_exec', '{}'), null);
  assert.match(t.grace('read_file', JSON.stringify({ path: '.env' })), /not readable/);
});

test('budget stops further tool calls', () => {
  const { repo } = fixture();
  const root = fs.realpathSync(repo);
  const t = makeExploreTools(root, buildFileIndex(root), { ...LIM, maxCalls: 2 });
  t.call('list_dir', '{}'); t.call('list_dir', '{}');
  assert.match(t.call('list_dir', '{}'), /BUDGET EXHAUSTED/);
});

test('deny list basics', () => {
  for (const f of ['.env', 'a/.env.local', 'config/secrets/x', 'k.key', 'id_rsa', '.npmrc', 'my_api_key.txt']) assert.ok(isDenied(f), f);
  for (const f of ['src/env.ts', 'src/keyboard.ts', 'App.tsx', 'systems/economy/market.ts']) assert.ok(!isDenied(f), f);
});

test('thinking decision', () => {
  const auto = { think: 'auto' };
  assert.equal(decideThink({ think: 'off' }, auto, 'refactor everything').think, false);
  assert.equal(decideThink({ think: 'on' }, auto, 'tiny').think, true);
  assert.equal(decideThink({}, { think: true }, 'tiny').think, true);
  assert.equal(decideThink({}, auto, 'Add a getter for name.').think, false);
  assert.equal(decideThink({}, auto, 'Handle the edge cases of empty input.').think, true);
  assert.equal(decideThink({ explore: 'on' }, auto, 'Add a getter.').think, true);
  assert.equal(decideThink({}, auto, 'x'.repeat(3000)).think, true);
  assert.equal(decideThink({}, auto, '@include src/bug.ts:1-9\nAdd a getter.').think, false);
});
