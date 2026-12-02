// test/cost-policy.test.mjs: cost policy 2026-12 wording and agent types (pattern based; temp homes only).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installClaude } from '../bin/install-claude.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = p => fs.readFileSync(path.join(REPO, p), 'utf8');
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);

test('agent types: architect and reviewer 5m, section-lead 1h, placeholder models', () => {
  for (const f of ['architect', 'reviewer']) {
    const t = rd(`skill/agents/${f}.md`);
    assert.match(t, new RegExp(`name: ${f}\r?\n`));
    assert.match(t, /cacheTtl: 5m/);
    assert.match(t, /model: \{\{(ARCHITECT|LEAD|CHECKER)\}\}/);
  }
  assert.match(rd('skill/agents/section-lead.md'), /cacheTtl: 1h/);
});

test('installer places architect and reviewer', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cp-')), rendered = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cp-r-')), state = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cp-s-'));
  try {
    installClaude({ lcHome: REPO, home, renderedDir: rendered, stateFile: path.join(state, 'prev.json'), role: 'single' });
    for (const f of ['architect', 'reviewer']) {
      const t = fs.readFileSync(path.join(home, '.claude', 'agents', `${f}.md`), 'utf8');
      assert.ok(!t.includes('{{') && /cacheTtl: 5m/.test(t));
    }
  } finally { for (const x of [home, rendered, state]) fs.rmSync(x, { recursive: true, force: true }); }
});

test('rulebook wording', () => {
  assert.match(rd('skill/local-coder/ref/BRIEFS.md'), /Slices/);
  assert.match(rd('skill/local-coder/ref/BRIEFS.md'), /100-300/);
  assert.match(rd('skill/local-coder/LEAD.md'), /FAILED TWICE[^\n]*\{\{CHECKER\}\} subagent repairs/);
  for (const f of ['skill/local-coder/ref/ARCH-CALL.md', 'skill/local-coder/MANAGER.md']) {
    const t = rd(f);
    assert.ok(!/under ~150k|within ~55 min|resume it \(`SendMessage`\)/.test(t), f);
  }
  const tiers = rd('skill/local-coder/ref/MGR-TIERS.md');
  assert.match(tiers, /\+ 15/);
  assert.match(tiers, /at most 3 concurrent DIRECT/);
});

test('no absolute user paths in skills', () => {
  for (const f of walk(path.join(REPO, 'skill'))) {
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!/C:[\/]+Users/i.test(t), f);
  }
});
