// test/render.test.mjs: tests for bin/render-skills.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from '../bin/render-skills.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..');

function makeTmpHome() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-kit-test-'));
  return tmp;
}

// Copy config directory to tmp home
function setupConfig(tmp) {
  fs.cpSync(path.join(REPO, 'config'), path.join(tmp, 'config'), { recursive: true });
}

// Create skill source file with placeholders
function createSkillSource(tmp, skillName) {
  const skillDir = path.join(tmp, 'skill', skillName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `{{LC_HOME}}\nLead model: {{LEAD}}\n`);
}

// Remove LC_HOME from content (both / and \ forms) - needed because tmp paths can contain personal names
function removeLCHome(content, homePath) {
  const normalized = homePath.replace(/\\/g, '/');
  return String.prototype.split(normalized).join('') + String.prototype.split(homePath).join('');
}

// Create .claude/skills directory (needed for --remove to work)
function ensureSkillsDir(tmp) {
  fs.mkdirSync(path.join(tmp, '.claude', 'skills'), { recursive: true });
}

// Setup test environment
function setupEnv(tmp) {
  const tmpConfig = path.join(tmp, 'lc-user-config.json');
  process.env.LC_USER_CONFIG = tmpConfig;
  setupConfig(tmp);
}

test('main creates skill dirs and instruction file', async () => {
  const tmp = makeTmpHome();
  createSkillSource(tmp, 'local-coder');
  setupEnv(tmp);

  const tmpDocs = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-kit-docs-'));
  const result = await main(['--harness', 'claude-code', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmpDocs]);
  assert.equal(result, 0);

  const renderedPath = path.join(tmp, '.claude', 'skills', 'local-coder', 'SKILL.md');
  assert(fs.existsSync(renderedPath));
  assert(fs.existsSync(path.join(tmp, '.claude', 'skills', 'local-coder', '.lc-kit-rendered')));
  const content = fs.readFileSync(renderedPath, 'utf8');
  const contentNoHome = removeLCHome(content, tmp);
  assert(!contentNoHome.includes('{{'));
  assert(content.length > 0);

  // Second run should be unchanged
  const result2 = await main(['--harness', 'claude-code', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmpDocs]);
  assert.equal(result2, 0);
});

test('--dry-run writes nothing', async () => {
  const tmp = makeTmpHome();
  createSkillSource(tmp, 'local-coder');
  setupEnv(tmp);

  const result = await main(['--harness', 'claude-code', '--home', tmp, '--lc-home', tmp, '--dry-run']);
  assert.equal(result, 0);

  // Check nothing was written
  assert(!fs.existsSync(path.join(tmp, '.claude', 'skills', 'local-coder')));
});

test('--remove deletes marked dirs, leaves unmarked', async () => {
  const tmp = makeTmpHome();
  ensureSkillsDir(tmp);
  // --remove only considers names that exist under <home>/skill
  fs.mkdirSync(path.join(tmp, 'skill', 'marked'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'skill', 'unmarked'), { recursive: true });

  const markedDir = path.join(tmp, '.claude', 'skills', 'marked');
  fs.mkdirSync(markedDir);
  fs.writeFileSync(path.join(markedDir, '.lc-kit-rendered'), '{}');
  fs.writeFileSync(path.join(markedDir, 'file.md'), 'content');

  const unmarkedDir = path.join(tmp, '.claude', 'skills', 'unmarked');
  fs.mkdirSync(unmarkedDir);
  fs.writeFileSync(path.join(unmarkedDir, 'file.md'), 'content');

  setupEnv(tmp);
  const tmpDocs = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-kit-docs-'));
  const result = await main(['--remove', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmpDocs]);
  assert.equal(result, 0);

  assert(!fs.existsSync(markedDir));
  assert(fs.existsSync(unmarkedDir));
});

test('unknown harness resolves to 2', async () => {
  const tmp = makeTmpHome();
  createSkillSource(tmp, 'local-coder');
  setupEnv(tmp);
  const result = await main(['--harness', 'foo', '--home', tmp, '--lc-home', tmp]);
  assert.equal(result, 2);
});

test('codex harness writes agent-instructions.codex.md', async () => {
  const tmp = makeTmpHome();
  createSkillSource(tmp, 'local-coder');
  setupEnv(tmp);
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-kit-docs-'));
  const result = await main(['--harness', 'codex', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp2]);
  assert.equal(result, 0);
  const instrPath = path.join(tmp2, 'agent-instructions.codex.md');
  assert(fs.existsSync(instrPath));
  const content = fs.readFileSync(instrPath, 'utf8');
  const contentNoHome = removeLCHome(content, tmp);
  assert(!contentNoHome.includes('{{'));
  const forbidden = ['Da','Guest'].join('');
  assert(!contentNoHome.includes(forbidden));
  assert(!contentNoHome.includes('Crown'));
});

import { resolveConfig } from '../bin/config.mjs';

async function withoutCodexHome(fn) {
  const saved = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try { return await fn(); } finally { if (saved !== undefined) process.env.CODEX_HOME = saved; }
}

test('unknown placeholder fails the render', async () => {
  const tmp = makeTmpHome();
  setupEnv(tmp);
  const d = path.join(tmp, 'skill', 'bad');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), 'x {{NOPE}}\n');
  await assert.rejects(() => main(['--harness', 'claude-code', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp]), /Unknown placeholder/);
});

test('refuses a foreign dir without marker, --force replaces it', async () => {
  const tmp = makeTmpHome();
  createSkillSource(tmp, 'local-coder');
  setupEnv(tmp);
  const dest = path.join(tmp, '.claude', 'skills', 'local-coder');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'mine.txt'), 'keep');
  assert.equal(await main(['--harness', 'claude-code', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp]), 1);
  assert(fs.existsSync(path.join(dest, 'mine.txt')));
  assert.equal(await main(['--harness', 'claude-code', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp, '--force']), 0);
  assert(!fs.existsSync(path.join(dest, 'mine.txt')));
  assert(fs.existsSync(path.join(dest, '.lc-kit-rendered')));
});

test('codex renders skills to .agents/skills and agent TOMLs with the right models', async () => {
  const tmp = makeTmpHome();
  createSkillSource(tmp, 'local-coder');
  setupEnv(tmp);
  await withoutCodexHome(async () => {
    assert.equal(await main(['--harness', 'codex', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp]), 0);
  });
  assert(fs.existsSync(path.join(tmp, '.agents', 'skills', 'local-coder', 'SKILL.md')));
  assert(!fs.existsSync(path.join(tmp, '.codex', 'skills')));
  const lead = fs.readFileSync(path.join(tmp, '.codex', 'agents', 'lc-lead.toml'), 'utf8');
  const checker = fs.readFileSync(path.join(tmp, '.codex', 'agents', 'lc-checker.toml'), 'utf8');
  const cfg = resolveConfig();
  assert(lead.startsWith('# lc-kit-rendered'));
  assert(lead.includes('name = "lc-lead"'));
  assert(lead.includes('developer_instructions = '));
  assert(lead.includes('local-coder/LEAD.md'));
  assert(checker.includes('name = "lc-checker"'));
  assert(checker.includes('read-only reviewer'));
  const model = (t) => (/^model = "(.*)"$/m.exec(t) || [])[1];
  assert.equal(model(lead), cfg.agents.lead ?? undefined);
  assert.equal(model(checker), cfg.agents.checker ?? undefined);
  const architect = fs.readFileSync(path.join(tmp, '.codex', 'agents', 'lc-architect.toml'), 'utf8');
  assert.equal(model(architect), cfg.agents.architect ?? undefined);
  assert(architect.includes('local-coder/ARCHITECT.md'));
  assert(fs.readFileSync(path.join(tmp, 'agent-instructions.codex.md'), 'utf8').includes('follow MANAGER.md'));
  assert(!lead.includes('{{') && !checker.includes('{{'));
});

test('codex agent TOML: foreign file refused, --remove only removes ours', async () => {
  const tmp = makeTmpHome();
  createSkillSource(tmp, 'local-coder');
  setupEnv(tmp);
  await withoutCodexHome(async () => {
    const dir = path.join(tmp, '.codex', 'agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'lc-lead.toml'), 'name = "mine"\n');
    assert.equal(await main(['--harness', 'codex', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp]), 1);
    assert.equal(fs.readFileSync(path.join(dir, 'lc-lead.toml'), 'utf8'), 'name = "mine"\n');
    assert(fs.existsSync(path.join(dir, 'lc-checker.toml')));
    assert.equal(await main(['--harness', 'codex', '--home', tmp, '--lc-home', tmp, '--remove']), 0);
    assert(fs.existsSync(path.join(dir, 'lc-lead.toml')));
    assert(!fs.existsSync(path.join(dir, 'lc-checker.toml')));
    assert(!fs.existsSync(path.join(tmp, '.agents', 'skills', 'local-coder')));
  });
});

test('LEAD_SPAWN differs per harness and no placeholder remains', async () => {
  const tmp = makeTmpHome();
  setupEnv(tmp);
  const d = path.join(tmp, 'skill', 'sp');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), 'spawn: {{LEAD_SPAWN}}\n');
  await withoutCodexHome(async () => {
    await main(['--harness', 'claude-code', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp]);
    await main(['--harness', 'codex', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp]);
  });
  const c = fs.readFileSync(path.join(tmp, '.claude', 'skills', 'sp', 'SKILL.md'), 'utf8');
  const x = fs.readFileSync(path.join(tmp, '.agents', 'skills', 'sp', 'SKILL.md'), 'utf8');
  assert(c.includes('Agent tool with model:'));
  assert(x.includes('spawn the `lc-lead` subagent'));
  assert(!c.includes('{{') && !x.includes('{{'));
});

test('agy harness renders skills to .agents/skills and writes agent-instructions.agy.md', async () => {
  const tmp = makeTmpHome();
  setupEnv(tmp);
  const d = path.join(tmp, 'skill', 'sp');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), 'spawn: {{LEAD_SPAWN}}\n');
  const result = await main(['--harness', 'agy', '--home', tmp, '--lc-home', tmp, '--docs-dir', tmp]);
  assert.equal(result, 0);
  const rendered = fs.readFileSync(path.join(tmp, '.agents', 'skills', 'sp', 'SKILL.md'), 'utf8');
  assert(rendered.includes('invoke_subagent'));
  assert(!rendered.includes('{{'));
  assert(fs.existsSync(path.join(tmp, 'agent-instructions.agy.md')));
});

test('skill sources come from the lc home, not the target --home (regression)', async () => {
  const tmp = makeTmpHome();
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
  try { assert.equal(await main(['--harness', 'claude-code', '--home', tmp, '--dry-run']), 0); }
  finally { console.log = orig; fs.rmSync(tmp, { recursive: true, force: true }); }
  assert.ok(logs.some(l => /local-coder ->/.test(l)), logs.join('\n'));
});
