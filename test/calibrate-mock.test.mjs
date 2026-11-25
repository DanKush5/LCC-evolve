import { strict as assert } from 'node:assert';
import { describe, it, before, after } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { runCalibration, sweepPreflight } from '../bin/calibrate.mjs';
import { startMockLlama } from './helpers/mock-llama.mjs';

describe('calibrate-mock', () => {
  let mockServer;
  let tempHome;
  let mockPort;

  before(async () => {
    const mock = await startMockLlama({ port: 0, context: 4096 });
    mockServer = mock;
    mockPort = mock.port;
  });

  after(() => {
    if (mockServer) mockServer.close();
  });

  it('preflight rejects when server is healthy', async (t) => {
    const cfg = { server: { port: mockPort } };
    const hw = { gpu: { freeMB: 16000 } };
    const meta = { fileBytes: 6 * 1024 * 1024 * 1024 };

    const result = await sweepPreflight({ cfg, hw, port: mockPort, meta });
    assert.strictEqual(result.ok, false);
    assert(result.message.includes('lc stop'));
  });

  it('preflight accepts when no server exists', async (t) => {
    const cfg = { server: { port: mockPort + 1 } };
    const hw = { gpu: { freeMB: 16000 } };
    const meta = { fileBytes: 6 * 1024 * 1024 * 1024 };

    const result = await sweepPreflight({ cfg, hw, port: mockPort + 1, meta });
    assert.strictEqual(result.ok, true);
  });

  it('quick mode returns numeric ctx and does not create user.json', async (t) => {
    tempHome = fs.mkdtempSync(path.join(tmpdir(), 'lc-test-'));
    fs.cpSync(fileURLToPath(new URL('../config', import.meta.url)), path.join(tempHome, 'config'), { recursive: true });
    fs.mkdirSync(path.join(tempHome, 'models'), { recursive: true });
    fs.writeFileSync(path.join(tempHome, 'models', 'test-model.gguf'), 'dummy');

    const cfg = { server: { port: mockPort, model: 'test-model' } };
    const hw = { gpu: { freeMB: 16000, vramMB: 16000 } };
    const meta = { fileBytes: 5 * 1024 * 1024 * 1024 };

    const result = await runCalibration({
      mode: 'quick',
      dryRun: true,
      home: tempHome,
      hw,
      meta,
      cfg,
      modelId: 'test-model',
    });

    assert.strictEqual(typeof result.values.server.ctx, 'number');
    assert.ok(!fs.existsSync(path.join(tempHome, 'user.json')));
  });
});
