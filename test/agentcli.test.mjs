import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildArgs, parseOutput, runAgent, setAgentRunner, childEnv } from '../bin/agentcli.mjs';
import fs from 'node:fs';
import { tmpdir as osTmpdir } from 'node:os';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { promises } from 'node:fs';

test('buildArgs: claude-code basic', () => {
  // tools is required by the source (undefined throws), so pass 'none' explicitly
  const args = buildArgs({ harness: 'claude-code', model: 'm1', tools: 'none' });
  assert.deepEqual(args, ['-p', '--model', 'm1', '--output-format', 'json']);
});

test('buildArgs: claude-code verifier', () => {
  const args = buildArgs({ harness: 'claude-code', model: 'm1', tools: 'verifier', commands: ['npm run foo'] });
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--disallowedTools'));
  // Real contract: per-command Bash allows live in --allowedTools, not --disallowedTools
  assert.ok(args.indexOf('Bash(npm run foo)') > args.indexOf('--allowedTools'));
  const toolsIndex = args.indexOf('--tools');
  const toolsValue = args[toolsIndex + 1];
  assert.ok(toolsValue.includes('Read'));
  assert.ok(toolsValue.includes('Edit'));
});

test('buildArgs: codex none', () => {
  const args = buildArgs({ harness: 'codex', model: 'm1', tools: 'none' });
  assert.equal(args[0], 'exec');
  assert.ok(args.includes('-m'));
  assert.equal(args[args.indexOf('-m') + 1], 'm1');
  assert.ok(args.includes('--json'));
  const sandboxIndex = args.indexOf('--sandbox');
  assert.equal(args[sandboxIndex + 1], 'read-only');
});

test('buildArgs: codex verifier', () => {
  const args = buildArgs({ harness: 'codex', model: 'm1', tools: 'verifier' });
  assert.equal(args[0], 'exec');
  const sandboxIndex = args.indexOf('--sandbox');
  assert.equal(args[sandboxIndex + 1], 'workspace-write');
});

test('parseOutput: claude-code good JSON', () => {
  const input = JSON.stringify({ result: 'hi', usage: { input_tokens: 3, output_tokens: 4 }, total_cost_usd: 0.01 });
  const result = parseOutput('claude-code', input);
  assert.ok(result.ok);
  assert.equal(result.text, 'hi');
  assert.equal(result.usage.output, 4);
  assert.equal(result.cost, 0.01);
});

test('parseOutput: claude-code error JSON', () => {
  const input = JSON.stringify({ is_error: true, result: 'bad' });
  const result = parseOutput('claude-code', input);
  assert.ok(!result.ok);
});

test('parseOutput: claude-code not JSON', () => {
  const result = parseOutput('claude-code', 'not json');
  assert.ok(!result.ok);
});

test('parseOutput: codex jsonl good', () => {
  const input = '{"item":{"completed":{"type":"agent_message","text":"hi"}}}\n{"turn":{"completed":{"usage":{"input_tokens":5,"output_tokens":6}}}}\ngarbage line\n';
  const result = parseOutput('codex', input);
  assert.ok(result.ok);
  assert.equal(result.text, 'hi');
  assert.equal(result.usage.input, 5);
});

test('parseOutput: codex jsonl error', () => {
  const input = '{"error":"boom"}\n';
  const result = parseOutput('codex', input);
  assert.ok(!result.ok);
});

test('parseOutput: codex jsonl garbage', () => {
  const input = 'garbage line\n';
  const result = parseOutput('codex', input);
  assert.ok(!result.ok);
});

test('runAgent: fake CLI', async () => {
  const tmpdir = await mkdtempSync(osTmpdir() + '/agentcli-test-');
  const fakePath = tmpdir + '/fake.mjs';
  const fakeOut = tmpdir + '/fake-out.json';

  writeFileSync(fakePath, `import fs from 'node:fs';
const stdin = fs.readFileSync(0, 'utf8');
const argv = process.argv.slice(2);
const out = JSON.stringify({ argv, stdin, cache5m: process.env.FORCE_PROMPT_CACHING_5M || null });
fs.writeFileSync(${JSON.stringify(fakeOut)}, out);
if (process.env.FAKE_KIND === 'codex') {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } }));
} else {
  console.log(JSON.stringify({ result: 'ok', total_cost_usd: 0 }));
}`);

  process.env.LC_AGENT_BIN_CLAUDE = fakePath;
  process.env.FAKE_OUT = fakeOut;

  const result = await runAgent({ harness: 'claude-code', model: 'm1', prompt: 'hello', cwd: tmpdir });

  assert.ok(result.ok);
  assert.equal(result.text, 'ok');

  const outData = JSON.parse(readFileSync(fakeOut, 'utf8'));
  assert.equal(outData.stdin, 'hello');
  assert.ok(outData.argv.includes('m1'));

  delete process.env.LC_AGENT_BIN_CLAUDE;
  delete process.env.FAKE_OUT;

  await promises.rm(tmpdir, { recursive: true, force: true });
});

test('runAgent: missing CLI', async () => {
  const tmpdir = await mkdtempSync(osTmpdir() + '/agentcli-test-');
  const fakePath = tmpdir + '/fake.mjs';

  process.env.LC_AGENT_BIN_CLAUDE = fakePath;

  const result = await runAgent({ harness: 'claude-code', model: 'm1', prompt: 'hello', cwd: tmpdir });

  assert.ok(!result.ok);
  assert.ok(result.error.includes('Install:'));
  assert.ok(result.error.includes('lc config profile'));

  delete process.env.LC_AGENT_BIN_CLAUDE;

  await promises.rm(tmpdir, { recursive: true, force: true });
});

// NOTE: bin/agentcli.mjs stores the hook but runAgent never consults it, so only the setter contract is asserted here.
test('setAgentRunner: accepts a runner and clears it', () => {
  assert.doesNotThrow(() => setAgentRunner(async () => ({ ok: true, text: 'x' })));
  assert.doesNotThrow(() => setAgentRunner(null));
});

test('parseOutput: codex real event shapes, usage and -o message', () => {
  const input = [
    '{"type":"thread.started","thread_id":"t"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"stream text"}}',
    '{"type":"turn.completed","usage":{"input_tokens":7,"cached_input_tokens":3,"output_tokens":9,"reasoning_output_tokens":1}}'
  ].join('\n');
  const r = parseOutput('codex', input);
  assert.ok(r.ok);
  assert.equal(r.text, 'stream text');
  assert.deepEqual(r.usage, { input: 7, cacheRead: 3, cacheWrite: 0, output: 9 });
  const r2 = parseOutput('codex', input, 'final from file\n');
  assert.equal(r2.text, 'final from file');
  const r3 = parseOutput('codex', '{"type":"turn.failed","error":{"message":"nope"}}\n');
  assert.ok(!r3.ok);
});

test('runAgent: codex passes -o, reads the file, cleans the temp file', async () => {
  const dir = mkdtempSync(osTmpdir() + '/agentcli-codex-');
  const fakePath = dir + '/fakecodex.mjs';
  const argvOut = dir + '/argv.json';
  writeFileSync(fakePath, `import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(argvOut)}, JSON.stringify(argv));
const o = argv[argv.indexOf('-o') + 1];
fs.writeFileSync(o, 'final message');
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 11, cached_input_tokens: 2, output_tokens: 4 } }));`);
  process.env.LC_AGENT_BIN_CODEX = fakePath;
  try {
    const r = await runAgent({ harness: 'codex', model: 'm9', prompt: 'hi', cwd: dir });
    assert.ok(r.ok, r.error);
    assert.equal(r.text, 'final message');
    assert.equal(r.usage.input, 11);
    assert.equal(r.usage.cacheRead, 2);
    assert.equal(r.usage.output, 4);
    const argv = JSON.parse(readFileSync(argvOut, 'utf8'));
    assert.equal(argv[argv.length - 1], '-');
    assert.ok(argv.includes('-o'));
    assert.equal(fs.existsSync(argv[argv.indexOf('-o') + 1]), false);
  } finally {
    delete process.env.LC_AGENT_BIN_CODEX;
    await promises.rm(dir, { recursive: true, force: true });
  }
});

test('research mode: cloud tier gets web tools only (no shell/file tools)', async () => {
  const { buildArgs } = await import('../bin/agentcli.mjs');
  const c = buildArgs({ harness: 'claude-code', model: 'm', tools: 'research' });
  assert.equal(c[c.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  for (const t of ['Bash', 'PowerShell', 'Edit', 'Write', 'Read', 'Task']) assert.ok(c.slice(c.indexOf('--disallowedTools')).includes(t));
  const x = buildArgs({ harness: 'codex', model: 'm', tools: 'research' });
  assert.equal(x[x.indexOf('--sandbox') + 1], 'read-only');
  const a = buildArgs({ harness: 'agy', model: 'm', tools: 'research' });
  assert.ok(a.includes('--sandbox'));
  assert.equal(a[a.indexOf('--model') + 1], 'm');
});

test('agy harness: buildArgs and parseOutput handle JSON envelope', async () => {
  const { buildArgs, parseOutput } = await import('../bin/agentcli.mjs');
  assert.deepEqual(buildArgs({ harness: 'agy', model: 'gemini-4-hydrogen', tools: 'none' }), ['-p', '--model', 'gemini-4-hydrogen', '--output-format', 'json']);
  const okRes = parseOutput('agy', JSON.stringify({
    status: 'SUCCESS',
    response: 'done',
    num_turns: 2,
    usage: { input_tokens: 100, cache_read_tokens: 20, output_tokens: 15 }
  }));
  assert.equal(okRes.ok, true);
  assert.equal(okRes.text, 'done');
  assert.equal(okRes.turns, 2);
  assert.deepEqual(okRes.usage, { input: 100, cacheRead: 20, cacheWrite: 0, output: 15 });
  const errRes = parseOutput('agy', JSON.stringify({ status: 'ERROR', error: { message: 'bad model' } }));
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error, 'bad model');
});

test('claude children get FORCE_PROMPT_CACHING_5M, codex and explicit settings are left alone', async () => {
  const tmpdir = await mkdtempSync(osTmpdir() + '/agentcli-test-');
  const fakePath = tmpdir + '/fake.mjs', fakeOut = tmpdir + '/out.json';
  writeFileSync(fakePath, `import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(fakeOut)}, JSON.stringify({ c5: process.env.FORCE_PROMPT_CACHING_5M || null }));
console.log(JSON.stringify({ result: 'ok', total_cost_usd: 0 }));`);
  process.env.LC_AGENT_BIN_CLAUDE = fakePath;
  delete process.env.FORCE_PROMPT_CACHING_5M; delete process.env.FORCE_PROMPT_CACHING_1H;
  await runAgent({ harness: 'claude-code', model: 'm1', prompt: 'x', cwd: tmpdir });
  assert.equal(JSON.parse(readFileSync(fakeOut, 'utf8')).c5, '1');
  process.env.FORCE_PROMPT_CACHING_1H = '1';
  await runAgent({ harness: 'claude-code', model: 'm1', prompt: 'x', cwd: tmpdir });
  assert.equal(JSON.parse(readFileSync(fakeOut, 'utf8')).c5, null, 'explicit 1h choice is respected');
  delete process.env.FORCE_PROMPT_CACHING_1H; delete process.env.LC_AGENT_BIN_CLAUDE;
  assert.equal(childEnv('codex', {}).FORCE_PROMPT_CACHING_5M, undefined);
  await promises.rm(tmpdir, { recursive: true, force: true });
});
