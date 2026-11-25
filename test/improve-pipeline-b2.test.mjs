import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, unlinkSync } from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { join } from 'path';

import {
  reviewRun,
  applyProposal,
  revertProposal,
  listProposals,
  setImproveRunner,
  setRenderHook,
  addSuggestion,
  listSuggestions,
} from '../bin/improve.mjs';

import { readApplied } from '../bin/improve-ledger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function mkHome() {
  const home = join(tmpdir(), 'improve-b2-' + randomUUID());
  const skillDir = join(home, 'skill', 'local-coder');
  const docsDir = join(home, 'docs', 'history');
  const stateDir = join(home, 'state', 'improve');

  mkdirSync(join(skillDir, 'ref'), { recursive: true });
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(join(skillDir, 'LEAD.md'),
    '# Lead Guidelines\n\n' +
    'Wait only with lc wait.\n\n' +
    'Other prose content here to make the file longer than 600 chars.\n\n' +
    'This is a placeholder for the actual lead content.\n\n' +
    'The lead agent should follow these guidelines when reviewing code.\n\n' +
    'Additional context for the lead agent to consider during reviews.\n\n' +
    'More content to ensure the file meets the minimum size requirement.\n\n' +
    'Final lines of the lead document.\n'
  );
  writeFileSync(join(skillDir, 'ref', 'LOOP.md'), 'Loop processing notes\n');
  writeFileSync(join(docsDir, 'CHANGELOG.md'), '');

  return home;
}

function seed(home) {
  addSuggestion(home, {
    from: 'lead',
    agent: 'a1',
    target: 'skill:LEAD.md',
    kind: 'tokens',
    text: 'Agents poll lc wait repeatedly; say never poll.',
    evidence: 'chat x shows 12 polls in lead-core transcript'
  });
  addSuggestion(home, {
    from: 'lead',
    agent: 'a2',
    target: 'skill:LEAD.md',
    kind: 'tokens',
    text: 'Agents poll lc wait repeatedly; say never poll.',
    evidence: 'chat y shows 5 polls in lead-core transcript'
  });
}

function makeMock(verdictRef, calls, refinerReplace) {
  return async function({ role, prompt }) {
    calls.push(role);
    if (prompt.includes('analyse how the lc coding harness')) {
      return { ok: true, text: '[]' };
    }
    if (prompt.includes('You are the REFINER')) {
      return { ok: true, text: JSON.stringify({
        edits: [{
          search: 'Wait only with lc wait.',
          replace: refinerReplace ?? 'Wait only with lc wait; never poll.'
        }],
        reasoning: 'r',
        expected: 'e',
        measure: 'm',
        objective: 'efficiency'
      }) };
    }
    if (prompt.includes('You are the JUDGE')) {
      const matches = prompt.match(/PROPOSAL (p[0-9a-f]+)/g) || [];
      return { ok: true, text: JSON.stringify(matches.map(m => {
        const idMatch = m.match(/PROPOSAL (p[0-9a-f]+)/);
        return { id: idMatch[1], verdict: verdictRef.v, reasons: 'ok' };
      })) };
    }
    return { ok: true, text: '[]' };
  };
}

test('case 7: revertProposal restores LEAD.md and sets status to reverted', async () => {
  const home = mkHome();
  seed(home);
  setRenderHook(() => ({ ok: true }));
  setImproveRunner(makeMock({ v: 'APPLY' }, []));

  try {
    const cfg = {};
    const leadOriginal = readFileSync(join(home, 'skill', 'local-coder', 'LEAD.md'), 'utf8');
    const result = await reviewRun(home, cfg, { chats: [] });

    const proposals = listProposals(home);
    const appliedProposals = proposals.filter(p => p.status === 'applied');
    assert.ok(appliedProposals.length > 0, 'should have at least one applied proposal');

    const id = appliedProposals[0].id;

    const leadApplied = readFileSync(join(home, 'skill', 'local-coder', 'LEAD.md'), 'utf8');
    assert.notStrictEqual(leadApplied, leadOriginal, 'LEAD.md should carry the applied edit before revert');

    const revertResult = await revertProposal(home, id, cfg);
    assert.ok(revertResult.ok, `revertProposal should succeed, got: ${revertResult.error}`);

    const leadAfter = readFileSync(join(home, 'skill', 'local-coder', 'LEAD.md'), 'utf8');
    assert.strictEqual(leadAfter, leadOriginal, 'LEAD.md should be restored to original content');

    const proposalAfter = listProposals(home).find(p => p.id === id);
    assert.strictEqual(proposalAfter.status, 'reverted', 'proposal status should be reverted');
  } finally {
    rmSync(home, { recursive: true, force: true });
    setRenderHook(null);
    setImproveRunner(null);
  }
});

test('case 8: applyProposal refuses when LEAD.md was modified after proposal', async () => {
  const home = mkHome();
  seed(home);
  setRenderHook(() => ({ ok: true }));
  setImproveRunner(makeMock({ v: 'APPLY' }, []));

  try {
    // autoApply off: the judge-approved proposal stays 'needs-human' (not applied), so applyProposal reaches the file-changed check
    const cfg = { improve: { autoApply: false } };
    const result = await reviewRun(home, cfg, { chats: [] });

    const proposals = listProposals(home);
    const pending = proposals.filter(p => p.status === 'needs-human');
    assert.ok(pending.length > 0, 'should have at least one needs-human proposal');

    const id = pending[0].id;

    const leadContent = readFileSync(join(home, 'skill', 'local-coder', 'LEAD.md'), 'utf8');
    const modifiedContent = leadContent.replace('Wait only with lc wait.', 'Modified content after proposal');
    writeFileSync(join(home, 'skill', 'local-coder', 'LEAD.md'), modifiedContent);

    const applyResult = await applyProposal(home, id, cfg, { fromJudge: true, human: true });
    assert.strictEqual(applyResult.ok, false, 'applyProposal should refuse when file changed');
    assert.ok(applyResult.error?.includes('changed'), 'error message should mention changed');
  } finally {
    rmSync(home, { recursive: true, force: true });
    setRenderHook(null);
    setImproveRunner(null);
  }
});
