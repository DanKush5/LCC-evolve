// Server health: config drift detection between the effective config and the live llama-server command line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serverDrift } from '../bin/lc.mjs';

const cfg = { server: { model: 'models/Qwen3.5-9B-Q4_K_M.gguf', ctx: 196608, parallel: 12, extraArgs: ['-ngl', '99', '-fa', 'on', '--jinja', '--cache-ram', '24576'] } };
test('no drift when the live command line carries every configured flag', () => {
  assert.equal(serverDrift(cfg, 'C:/x/llama-server.exe -m C:/m/Qwen3.5-9B-Q4_K_M.gguf --host 127.0.0.1 -c 196608 -np 12 --threads 6 -ngl 99 -fa on --jinja --cache-ram 24576'), '');
});
test('drift lists missing or changed flags (stale watcher restart with old settings)', () => {
  const d = serverDrift(cfg, 'llama-server.exe -m Qwen3.5-9B-Q4_K_M.gguf -c 262144 -np 8 --fit on -fa on --jinja --cache-ram 4096');
  assert.match(d, /-c 196608/); assert.match(d, /-np 12/); assert.match(d, /-ngl 99/); assert.match(d, /--cache-ram 24576/);
});
test('unreadable command line is not reported as drift', () => { assert.equal(serverDrift(cfg, ''), ''); });
