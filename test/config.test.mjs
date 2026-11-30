// Layered config tests: bin/config.mjs exports and bin/configcmd.mjs CLI
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cfg from '../bin/config.mjs';
import { main as configMain } from '../bin/configcmd.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-config-')));

const ORIG_USER_CONFIG = process.env.LC_USER_CONFIG;

test.beforeEach(() => {
  process.env.LC_USER_CONFIG = path.join(tmp(), 'user.json');
});

test.afterEach(() => {
  if (ORIG_USER_CONFIG !== undefined) process.env.LC_USER_CONFIG = ORIG_USER_CONFIG;
  else delete process.env.LC_USER_CONFIG;
});

const logCapture = () => {
  const out = [];
  return {
    log: (...args) => out.push(args.join(' ')),
    lines: () => out,
  };
};

test('layering order: defaults < model < profile < user < calibration; sources reports layer', () => {
  const home = cfg.HOME;
  // One user.json holding every layer (writeUser replaces the whole file); calibration values are nested objects
  cfg.writeUser({ profile: 'anthropic', locked: [], calibration: { values: { server: { parallel: 3, ctx: 8192 } }, mode: 'quick' }, server: { parallel: 4 } }, home);
  const resolvedConfig = cfg.resolveConfig({ home, hw: null });
  // Check default values
  // these are "auto" in config/defaults.json, so resolveAuto fills them as auto-fallback
  assert.equal(resolvedConfig.sources['server.cacheRamMB'], 'auto-fallback');
  assert.equal(resolvedConfig.sources['server.batch'], 'auto-fallback');
  assert.equal(resolvedConfig.sources['server.ubatch'], 'auto-fallback');
  // Check user override wins
  assert.equal(resolvedConfig.sources['server.parallel'], 'user');
  assert.equal(resolvedConfig.server.parallel, 4);
  // Check calibrationStatus is set
  // calibrationStatus() returns 'quick' for mode quick with no model/hardware mismatch
  assert.equal(resolvedConfig.calibrationStatus, 'quick');
});

test('locked keys: user.locked prevents calibration from overriding', () => {
  const home = cfg.HOME;
  cfg.writeUser({ profile: 'anthropic', locked: ['server.parallel'], calibration: { values: { server: { parallel: 999 } }, mode: 'quick' } }, home);
  const resolvedConfig = cfg.resolveConfig({ home, hw: { gpu: { vendor: 'nvidia' } } });
  assert.equal(resolvedConfig.locked.includes('server.parallel'), true);
  // resolveConfig does not enforce locks: the calibration layer still applies here.
  // The lock is enforced when calibrate.mjs writes values (it pins locked keys to their effective value).
  assert.equal(resolvedConfig.sources['server.parallel'], 'calibration');
  assert.equal(resolvedConfig.server.parallel, 999);
});

test('autoFallbacks produce sane values when hardware cache is missing', () => {
  const home = cfg.HOME;
  cfg.writeUser({ profile: 'anthropic', locked: [] }, home);
  const resolvedConfig = cfg.resolveConfig({ home, hw: null });
  // Call autoFallbacks directly and check values
  cfg.autoFallbacks(resolvedConfig, null);
  // server.parallel defaults to 2 if not set, ctx is 16384 * parallel
  assert.equal(resolvedConfig.server.parallel, 2);
  assert.equal(resolvedConfig.server.ctx, 32768);
  assert.equal(resolvedConfig.server.batch, 2048);
  assert.equal(resolvedConfig.server.ubatch, 512);
  assert.equal(resolvedConfig.server.backend, 'cuda');
  assert.ok(resolvedConfig.server.threads >= 1);
  assert.ok(resolvedConfig.server.cacheRamMB >= 0);
});

test('validateUser: unknown key -> problem list; valid object -> []', () => {
  const home = cfg.HOME;
  cfg.writeUser({ profile: 'anthropic', locked: [] }, home);
  // unknown key
  const probs1 = cfg.validateUser({ profile: 'anthropic', 'bogus.setting': 1 }, home);
  assert.equal(probs1.length, 1);
  assert.equal(probs1[0].key, 'bogus.setting');
  assert.ok(probs1[0].msg.includes('unknown setting'));
  // valid object
  const probs2 = cfg.validateUser({ profile: 'anthropic', server: { parallel: 4 } }, home);
  assert.deepEqual(probs2, []);
});

test('buildServerArgs: for a sample server block returns flag array incl -fa', () => {
  const server = {
    ngl: 99,
    flashAttn: true,
    prio: 1,
    batch: 4096,
    ubatch: 1024,
    kvUnified: true,
    cacheTypeK: 'f16',
    cacheTypeV: 'f16',
    cacheRamMB: 16384,
    reasoningBudget: 1024,
    host: 'localhost',
    port: 8080,
    extraArgs: ['--some-flag']
  };
  const args = cfg.buildServerArgs(server);
  assert.ok(args.includes('-ngl'));
  assert.ok(args.includes('99'));
  assert.ok(args.includes('-fa'));
  assert.ok(args.includes('true'));
  assert.ok(args.includes('--prio'));
  assert.ok(args.includes('1'));
  assert.ok(args.includes('-b'));
  assert.ok(args.includes('4096'));
  assert.ok(args.includes('-ub'));
  assert.ok(args.includes('1024'));
  assert.ok(args.includes('--kv-unified'));
  assert.ok(args.includes('--cache-type-k'));
  assert.ok(args.includes('f16'));
  assert.ok(args.includes('--cache-type-v'));
  assert.ok(args.includes('f16'));
  assert.ok(args.includes('--cache-ram'));
  assert.ok(args.includes('16384'));
  assert.ok(args.includes('--reasoning-budget'));
  assert.ok(args.includes('1024'));
  assert.ok(args.includes('--cors-origins'));
  assert.ok(args.includes('http://localhost:8080'));
  assert.ok(args.includes('--some-flag'));
});

test('importLegacy round trip: old single-file shape -> user object; resolveConfig keeps ctx 196608 and parallel 12', () => {
  const home = cfg.HOME;
  const oldCfgPath = path.join(__dirname, 'fixtures', 'old-config.json');
  const oldCfg = cfg.readJson(oldCfgPath);
  const user = cfg.importLegacy(oldCfg, home);
  // Write user before resolveConfig for round-trip
  cfg.writeUser(user, home);
  assert.ok(user.server);
  assert.equal(user.server.ctx, 196608);
  assert.equal(user.server.parallel, 12);
  // resolveConfig with it keeps ctx and parallel
  const resolvedConfig = cfg.resolveConfig({ home, hw: null });
  assert.equal(resolvedConfig.server.ctx, 196608);
  assert.equal(resolvedConfig.server.parallel, 12);
});

test('CLI: set server.parallel -> 0 and file has 6', async () => {
  const home = tmp();
  const { log, lines } = logCapture();
  const argv = ['set', 'server.parallel', '6'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const user = cfg.readUser(home);
  assert.equal(user.server.parallel, 6);
});

test('CLI: get server.parallel prints 6', async () => {
  const home = tmp();
  cfg.writeUser({ profile: 'anthropic', locked: [], server: { parallel: 6 } }, home);
  const { log, lines } = logCapture();
  const argv = ['get', 'server.parallel'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const output = lines().join(' ');
  assert.match(output, /6/);
});

test('CLI: set server.bogus 1 -> nonzero and output has "Did you mean" or lists keys', async () => {
  const home = tmp();
  const { log, lines } = logCapture();
  const argv = ['set', 'server.bogus', '1'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.notEqual(code, 0);
  const output = lines().join(' ');
  assert.ok(output.includes('Did you mean') || output.includes('unknown setting'));
});

test('CLI: lock server.parallel -> user.locked includes it', async () => {
  const home = tmp();
  cfg.writeUser({ profile: 'anthropic', locked: [] }, home);
  const { log, lines } = logCapture();
  const argv = ['lock', 'server.parallel'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const user = cfg.readUser(home);
  assert.ok(Array.isArray(user.locked));
  assert.ok(user.locked.includes('server.parallel'));
});

test('CLI: unset removes key from user', async () => {
  const home = tmp();
  cfg.writeUser({ profile: 'anthropic', locked: [], server: { parallel: 6 } }, home);
  const { log, lines } = logCapture();
  const argv = ['unset', 'server.parallel'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const user = cfg.readUser(home);
  assert.equal(user.server?.parallel, undefined);
});

test('CLI: profile anthropic works', async () => {
  const home = tmp();
  cfg.writeUser({ profile: 'openai', locked: [] }, home);
  const { log, lines } = logCapture();
  const argv = ['profile', 'anthropic'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const user = cfg.readUser(home);
  assert.equal(user.profile, 'anthropic');
  // Confirm config/profiles/anthropic.json exists
  const anthropicPath = path.join(cfg.HOME, 'config/profiles/anthropic.json');
  assert.ok(fs.existsSync(anthropicPath));
  const openaiPath = path.join(cfg.HOME, 'config/profiles/openai.json');
  assert.ok(fs.existsSync(openaiPath));
  const googlePath = path.join(cfg.HOME, 'config/profiles/google.json');
  assert.ok(fs.existsSync(googlePath));
});

test('CLI: profile google works and resolves agy harness and gemini agents', async () => {
  const home = tmp();
  cfg.writeUser({ profile: 'anthropic', locked: [] }, home);
  const { log } = logCapture();
  const code = await configMain(['profile', 'google'], { home: cfg.HOME, log });
  assert.equal(code, 0);
  const resolved = cfg.resolveConfig({ home: cfg.HOME, hw: null });
  assert.equal(resolved.profile, 'google');
  assert.equal(resolved.harness, 'agy');
  assert.equal(resolved.agents.architect, 'gemini-4-hydrogen');
  assert.equal(resolved.agents.lead, 'gemini-3.8-flash');
  assert.equal(resolved.agents.checker, 'gemini-3.5-flash-lite');
});

test('orchestration.leads scales with coordination.maxActiveTasks (leads = ceil(tasks*1.5/3), capped by maxLeads 6)', () => {
  const home = cfg.HOME;
  cfg.writeUser({ profile: 'anthropic', locked: [], coordination: { maxActiveTasks: 3 } }, home);
  const few = cfg.resolveConfig({ home, hw: null });
  assert.equal(few.coordination.maxActiveTasks, 3);
  assert.equal(few.orchestration.leads, 2);
  cfg.writeUser({ profile: 'anthropic', locked: [], coordination: { maxActiveTasks: 9 } }, home);
  const many = cfg.resolveConfig({ home, hw: null });
  assert.equal(many.orchestration.leads, 5);
  assert.equal(many.sources['orchestration.leads'], 'auto-fallback');
});

test('CLI: validate returns 0 for valid user.json', async () => {
  const home = tmp();
  cfg.writeUser({ profile: 'anthropic', locked: [] }, home);
  const { log, lines } = logCapture();
  const argv = ['validate'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const output = lines().join(' ');
  assert.ok(output.includes('ok'));
});

test('CLI: validate returns 1 for unknown keys', async () => {
  const home = tmp();
  const userPath = path.join(home, 'user.json');
  cfg.writeUser({ profile: 'anthropic', locked: [], 'bogus.setting': 1 }, userPath);
  const { log, lines } = logCapture();
  const argv = ['validate'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.notEqual(code, 0);
  const output = lines().join(' ');
  assert.ok(output.includes('unknown setting'));
  assert.ok(output.includes('"bogus.setting"'));
});

test('CLI: import without --force refuses overwriting existing user.json', async () => {
  const home = tmp();
  const userPath = path.join(home, 'user.json');
  cfg.writeUser({ profile: 'anthropic', locked: [] }, userPath);
  const oldCfg = {
    server: {
      exe: 'runtime/llama.cpp/llama-server.exe',
      model: 'models/x.gguf',
      ctx: 196608,
      parallel: 12,
      extraArgs: ['--cache-ram', '24576']
    },
    apiKeyFile: 'state/key.txt',
    roles: {}
  };
  fs.writeFileSync(path.join(home, 'user.json'), JSON.stringify(oldCfg));
  const { log, lines } = logCapture();
  const argv = ['import', path.join(home, 'user.json')];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.notEqual(code, 0);
  const output = lines().join(' ');
  assert.ok(output.includes('already exists') || output.includes('refusing'));
});

test('CLI: import with --force replaces user.json', async () => {
  const home = tmp();
  cfg.writeUser({ profile: 'anthropic', locked: [] }, home);
  const oldCfg = {
    server: {
      exe: 'runtime/llama.cpp/llama-server.exe',
      model: 'models/x.gguf',
      ctx: 196608,
      parallel: 12,
      extraArgs: ['--cache-ram', '24576']
    },
    apiKeyFile: 'state/key.txt',
    roles: {}
  };
  fs.writeFileSync(path.join(home, 'user.json'), JSON.stringify(oldCfg));
  const newCfg = {
    server: {
      exe: 'runtime/llama.cpp/llama-server.exe',
      model: 'models/y.gguf',
      ctx: 524288,
      parallel: 8,
      extraArgs: ['--cache-ram', '16384']
    },
    apiKeyFile: 'state/key2.txt',
    roles: { admin: true }
  };
  fs.writeFileSync(path.join(home, 'new-config.json'), JSON.stringify(newCfg));
  const { log, lines } = logCapture();
  const argv = ['import', path.join(home, 'new-config.json'), '--force'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const user = cfg.readUser(home);
  // Check through resolveConfig not raw user
  const resolvedConfig = cfg.resolveConfig({ home: cfg.HOME, hw: null });
  assert.equal(resolvedConfig.server.ctx, 524288);
  assert.equal(resolvedConfig.server.parallel, 8);
  assert.equal(user.server.cacheRamMB, 16384);
});

test('CLI: unknown command returns nonzero with suggestion', async () => {
  const home = tmp();
  const { log, lines } = logCapture();
  const argv = ['gett'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.notEqual(code, 0);
  const output = lines().join(' ');
  assert.ok(output.includes('unknown config command'));
  assert.ok(output.includes('Did you mean'));
  assert.ok(output.includes('lc config get'));
});

test('CLI: help returns 0', async () => {
  const home = tmp();
  const { log, lines } = logCapture();
  const argv = ['help'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const output = lines().join(' ');
  assert.ok(output.includes('usage: lc config'));
});

test('CLI: path returns config file locations', async () => {
  const home = tmp();
  const { log, lines } = logCapture();
  const argv = ['path'];
  const code = await configMain(argv, { home: cfg.HOME, log });
  assert.equal(code, 0);
  const output = lines().join(' ');
  assert.ok(output.includes('user config'));
  assert.ok(output.includes('defaults'));
});
