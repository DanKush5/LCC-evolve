// QA mode: cards (resolution, gates, composition), findings/proposal parsing + ledger, cardtest grading, init, qa role.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../bin/config.mjs';
import * as qa from '../bin/qa.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LC = path.join(HERE, '..', 'bin', 'lc.mjs');
const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const card = (name, front, body) => `---\nname: ${name}\n${front}\n---\n${body}\n`;

function mkHome() {
  const home = tmp('qahome-');
  const c = path.join(home, 'qa-cards');
  put(path.join(c, 'core', 'qa-report.md'), card('qa-report', 'roles: qa,browsertest,tester,hunter\ntier: commercial\nmodel: local', 'REPORT-FORMAT'));
  put(path.join(c, 'ui', 'layout.md'), card('layout-audit', 'roles: qa\ntier: commercial\nmodel: local', 'LAYOUT-BODY'));
  put(path.join(c, 'general', 'sense.md'), card('sense-check', 'roles: qa,tester\ntier: commercial\nmodel: local', 'SENSE-BODY'));
  put(path.join(c, 'noncommercial', 'nc.md'), card('nc-card', 'roles: qa\ntier: noncommercial\nmodel: local', 'NC-BODY'));
  put(path.join(c, 'thirdparty', 'v', 'hk.md'), card('hk-card', 'roles: qa\ntier: commercial\nmodel: haiku', 'HK-BODY'));
  put(path.join(c, 'README.md'), '# not a card\n');
  put(path.join(c, 'noncommercial', 'README.md'), card('readme-named', 'roles: qa', 'IGNORED'));
  put(path.join(c, 'proposals', 'drafts', 'd.md'), card('draft-card', 'roles: qa', 'IGNORED'));
  put(path.join(c, 'general', 'noname.md'), '# no front matter\n');
  put(path.join(c, 'tests', 'RESULTS.md'), '');
  return home;
}
const mkRoot = () => tmp('qaroot-');

test('card resolution by name across the tree; READMEs, proposals, tests, nameless files ignored', () => {
  const home = mkHome(), root = mkRoot();
  assert.deepEqual(qa.listCards(home).map(c => c.name), ['hk-card', 'layout-audit', 'nc-card', 'qa-report', 'sense-check']);
  assert.equal(qa.cardGate(home, { role: 'qa', cards: 'layout-audit' }, root), '');
  assert.equal(qa.cardGate(home, { role: 'qa', cards: 'LAYOUT-AUDIT, sense-check' }, root), '');
  assert.match(qa.cardGate(home, { role: 'qa', cards: 'layout-audt' }, root), /unknown card "layout-audt": did you mean `layout-audit`/);
  assert.match(qa.cardGate(home, { role: 'qa', cards: 'draft-card' }, root), /unknown card/);
  assert.equal(qa.cardGate(home, { role: 'coder' }, root), '', 'no cards, no gate');
});

test('gates: role, noncommercial, haiku, qa role needs cards', () => {
  const home = mkHome(), root = mkRoot();
  assert.match(qa.cardGate(home, { role: 'tester', cards: 'layout-audit' }, root), /for roles qa, not tester/);
  assert.match(qa.cardGate(home, { role: 'qa', cards: 'nc-card' }, root), /noncommercial.*ARCHITECT must decide.*lc qa mode noncommercial/);
  put(path.join(root, '.lc', 'qa', 'MODE'), 'noncommercial\n');
  assert.equal(qa.cardGate(home, { role: 'qa', cards: 'nc-card' }, root), '');
  assert.match(qa.cardGate(home, { role: 'qa', cards: 'hk-card' }, root), /checker-tier.*lc qa compose/);
  assert.match(qa.cardGate(home, { role: 'qa' }, root), /role qa needs cards/);
});

test('composition: role prompt, qa-report first, separators, PRODUCT.md on top of user message and size-gated', () => {
  const home = mkHome(), root = mkRoot();
  const c = qa.compose(home, root, { role: 'qa', cards: 'sense-check, layout-audit' }, 'ROLE-PROMPT');
  assert.equal(c.system, 'ROLE-PROMPT\n\nREPORT-FORMAT\n\n---\n\nSENSE-BODY\n\n---\n\nLAYOUT-BODY');
  assert.equal(c.prefix, '');
  put(path.join(root, '.lc', 'qa', 'PRODUCT.md'), 'A farming game.');
  assert.equal(qa.compose(home, root, { role: 'qa', cards: 'sense-check' }, 'R').prefix, '## Product (what this app is)\nA farming game.\n\n');
  assert.equal(qa.cardGate(home, { role: 'qa', cards: 'sense-check' }, root), '');
  put(path.join(root, '.lc', 'qa', 'PRODUCT.md'), 'x'.repeat(3001));
  assert.match(qa.cardGate(home, { role: 'qa', cards: 'sense-check' }, root), /PRODUCT\.md is 3001 chars/);
  assert.deepEqual(qa.compose(home, root, { role: 'coder' }, 'R'), { system: 'R', prefix: '' });
});

test('FINDING / SKILL-PROPOSAL parsing with all separators', () => {
  const f1 = qa.parseFinding('FINDING: [high][layout] Shop panel @390px — text overflows button — evidence: shot-3.png');
  assert.deepEqual(f1, { sev: 'high', kind: 'layout', where: 'Shop panel @390px', what: 'text overflows button', evidence: 'shot-3.png' });
  assert.equal(qa.parseFinding('- FINDING: [low][copy] a-b.ts - typo in my-title - evidence: line 4').where, 'a-b.ts');
  assert.equal(qa.parseFinding('FINDING: [Info][x] w -- what -- evidence: e').sev, 'info');
  assert.equal(qa.parseFinding('FINDING: [bogus][x] w — what — evidence: e'), null);
  assert.equal(qa.parseFinding('not a finding'), null);
  assert.deepEqual(qa.parseProposal('SKILL-PROPOSAL: tab-sweep — when: many tabs — steps: open each; screenshot; compare'), { name: 'tab-sweep', when: 'many tabs', steps: ['open each', 'screenshot', 'compare'] });
  const r = qa.parseReport('x\nFINDING: [low][a] w — z — evidence: e\nSKILL-PROPOSAL: n — when: w — steps: a; b\n');
  assert.equal(r.findings.length, 1); assert.equal(r.proposals.length, 1);
});

test('ledger: ids, dedupe on kind+where, caps, digest line, proposals to repo and inbox', () => {
  const home = mkHome(), root = mkRoot();
  const meta = { role: 'qa', cards: 'sense-check' };
  const txt = 'FINDING: [high][Layout] Shop  panel. — a — evidence: e1\nFINDING: [low][layout] shop panel — again — evidence: e2\nSKILL-PROPOSAL: s1 — when: w — steps: a; b';
  const r = qa.recordTask(root, home, meta, txt, { task: 'w/01.md', agent: 'a1' });
  assert.equal(r.findings, 2); assert.equal(r.dup, 1); assert.equal(r.proposals, 1);
  assert.equal(r.line, 'qa: 2 findings (1 high), 1 skill proposal');
  const rows = fs.readFileSync(qa.findingsFile(root), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(x => [x.id, x.status, x.dupOf]), [['F1', 'new', null], ['F2', 'dup', 'F1']]);
  assert.equal(rows[0].task, 'w/01.md'); assert.deepEqual(rows[0].notes, []);
  assert.equal(JSON.parse(fs.readFileSync(qa.proposalsFile(root), 'utf8').trim()).id, 'P1');
  assert.equal(JSON.parse(fs.readFileSync(qa.inboxFile(home), 'utf8').trim()).repo, root);
  rows[0].status = 'fixed'; fs.writeFileSync(qa.findingsFile(root), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  qa.recordTask(root, home, meta, 'FINDING: [low][layout] shop panel — again — evidence: e', {});
  assert.equal(fs.readFileSync(qa.findingsFile(root), 'utf8').trim().split('\n').map(JSON.parse)[2].status, 'new', 'a fixed finding does not absorb a new one');
  assert.equal(qa.recordTask(root, home, { role: 'coder' }, txt), null);
  const many = Array.from({ length: 20 }, (_, i) => `FINDING: [low][k${i}] w${i} — a — evidence: e`).join('\n')
    + '\n' + Array.from({ length: 4 }, (_, i) => `SKILL-PROPOSAL: p${i} — when: w — steps: a`).join('\n');
  const c = qa.recordTask(mkRoot(), home, meta, many, {});
  assert.equal(c.findings, 15); assert.equal(c.proposals, 2); assert.equal(c.dropped, 7); assert.match(c.line, /7 dropped/);
});

test('cardtest --grade: contains, not, regex, count', () => {
  const home = mkHome();
  const cs = path.join(home, 'x.case.md'), an = path.join(home, 'a.txt');
  put(cs, '---\ncard: sense-check\nrole: qa\nn: 2\n---\n## Input\nlook at this\n\n## Expect\ncontains: overflow\nnot: looks fine\nregex: ^FINDING: \\[high\\]\ncount: ^FINDING >= 2\ncount: ^SKILL <= 1\n');
  const pc = qa.parseCase(fs.readFileSync(cs, 'utf8'));
  assert.equal(pc.input, 'look at this'); assert.equal(pc.expect.length, 5);
  put(an, 'FINDING: [high][a] w — Overflow here — evidence: e\nFINDING: [low][b] w — x — evidence: e\n');
  const run = a => spawnSync(process.execPath, [LC, 'qa', 'cardtest', '--grade', cs, a], { encoding: 'utf8' });
  let r = run(an);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /PASS {2}contains: overflow[\s\S]*ALL PASS/);
  put(an, 'looks fine\n');
  r = run(an);
  assert.equal(r.status, 1); assert.match(r.stdout, /FAIL {2}contains: overflow/); assert.match(r.stdout, /FAIL {2}not: looks fine/); assert.match(r.stdout, /FAIL {2}count: \^FINDING >= 2 \(found 0\)/);
});

test('init is idempotent and never overwrites; mode set/log', async () => {
  const home = mkHome(), root = mkRoot();
  const logs = [];
  const deps = { HOME: home, rootOf: p => p, log: s => logs.push(s) };
  await qa.cli(['init', '--root', root], deps);
  for (const f of ['PRODUCT.md', 'INVENTORY.md', 'CHARTERS.md', 'MODE']) assert.ok(fs.existsSync(path.join(root, '.lc', 'qa', f)), f);
  assert.equal(fs.readFileSync(path.join(root, '.lc', 'qa', 'MODE'), 'utf8').trim(), 'commercial');
  fs.writeFileSync(path.join(root, '.lc', 'qa', 'PRODUCT.md'), 'mine');
  await qa.cli(['init', '--root', root], deps);
  assert.equal(fs.readFileSync(path.join(root, '.lc', 'qa', 'PRODUCT.md'), 'utf8'), 'mine');
  assert.match(logs.at(-1), /already set up/);
  assert.equal(await qa.cli(['mode', 'noncommercial', '--root', root], deps), 1, 'needs agent + reason');
  await qa.cli(['mode', 'noncommercial', '--agent', 'arch', '--reason', 'owner ok', '--root', root], deps);
  assert.equal(qa.qaMode(root), 'noncommercial');
  assert.match(fs.readFileSync(path.join(root, '.lc', 'qa', 'mode.log'), 'utf8'), /arch -> noncommercial: owner ok/);
});

test('commands: add, findings order, finding set/dup/note, proposals accept, compose, cards', async () => {
  const home = mkHome(), root = mkRoot();
  const logs = []; const deps = { HOME: home, rootOf: p => p, log: s => logs.push(s), rolePrompt: r => 'ROLE-' + r };
  const run = a => qa.cli([...a, '--root', root], deps);
  await run(['add', 'FINDING: [low][a] w1 — x — evidence: e', '--agent', 'u']);
  await run(['add', 'FINDING: [blocker][b] w2 — y — evidence: e', '--agent', 'u']);
  logs.length = 0; await run(['findings']);
  assert.match(logs[0].split('\n')[0], /F2 +blocker/);
  await run(['finding', 'F1', '--set', 'fixed', '--note', 'done', '--agent', 'u']);
  logs.length = 0; await run(['findings']); assert.doesNotMatch(logs[0], /F1/);
  logs.length = 0; await run(['findings', '--all']); assert.match(logs[0], /F1/);
  assert.equal(await run(['finding', 'F2', '--set', 'bogus']), 1);
  await run(['finding', 'F2', '--dup', 'F1']);
  assert.equal(JSON.parse(fs.readFileSync(qa.findingsFile(root), 'utf8').split('\n')[1]).status, 'dup');
  qa.addProposals(root, home, [{ name: 'n', when: 'w', steps: ['a'] }], {});
  assert.equal(await run(['proposal', 'P1', 'accept', '--note', 'ok', '--agent', 'c']), 0);
  assert.equal(JSON.parse(fs.readFileSync(qa.inboxFile(home), 'utf8').trim()).status, 'accepted');
  const inp = path.join(root, 'in.md'); put(inp, '---\nrole: qa\n---\nINPUT-TEXT');
  logs.length = 0; await run(['compose', 'sense-check', '--role', 'qa', '--input', inp]);
  assert.match(logs[0], /ROLE-qa\n\nREPORT-FORMAT[\s\S]*SENSE-BODY[\s\S]*===== USER =====\nINPUT-TEXT/);
  logs.length = 0; await run(['compose', 'hk-card', '--role', 'qa', '--input', inp]); assert.match(logs[0], /HK-BODY/, 'compose works for Haiku-tier cards');
  logs.length = 0; await run(['cards']); assert.match(logs[0], /layout-audit\s+\| ui\s+\| qa/);
});

test('cardtest: server down exits 2 without running; passing run is recorded in RESULTS.md', async () => {
  const home = mkHome();
  const cp = path.join(home, 'qa-cards', 'tests', 'sense-check', 'a.case.md');
  put(cp, '---\ncard: sense-check\nrole: qa\n---\n## Input\nx\n## Expect\ncontains: y\n');
  const logs = []; const base = { HOME: home, cfg: {}, rootOf: p => p, log: s => logs.push(s), rolePrompt: r => r };
  assert.equal(await qa.cli(['cardtest', 'sense-check'], { ...base, isUp: async () => false, runTask: async () => { throw new Error('must not run'); } }), 2);
  assert.match(logs[0], /server down: cardtest needs the local model/);
  const outs = {};
  const deps = { ...base, isUp: async () => true, runTask: async (c, tf) => { assert.match(fs.readFileSync(tf, 'utf8'), /cards: sense-check/); outs[tf] = 'yes y'; return {}; }, outOf: tf => outs[tf] || '' };
  assert.equal(await qa.cli(['cardtest', 'sense-check', '--n', '2'], deps), 0);
  assert.match(fs.readFileSync(path.join(home, 'qa-cards', 'tests', 'RESULTS.md'), 'utf8'), /\| sense-check \| a \| 2\/2 \|/);
  logs.length = 0; await qa.cli(['cards'], deps); assert.match(logs[0], /sense-check[^\n]*pass/);
});

test('role qa: configured, text role, refused without cards or with unknown card before any model call', () => {
  const cfg = resolveConfig({ home: path.join(HERE, '..') });
  assert.equal(cfg.roles.qa.prompt, 'prompts/qa.md'); assert.equal(cfg.roles.qa.max_tokens, 8000); assert.equal(cfg.roles.qa.temperature, 0.4);
  assert.match(fs.readFileSync(LC, 'utf8'), /const TEXT_ROLES = new Set\([^)]*'qa'/);
  const root = tmp('qagate-'); spawnSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'w'));
  fs.writeFileSync(path.join(root, 'w', '01.md'), '---\nrole: qa\nexplore: off\n---\nCheck the shop.\n');
  fs.writeFileSync(path.join(root, 'w', '02.md'), '---\nrole: qa\ncards: no-such-card\nexplore: off\n---\nCheck.\n');
  for (const [f, re] of [['w/01.md', /ERROR[\s\S]*role qa needs cards/], ['w/02.md', /ERROR[\s\S]*unknown card "no-such-card"/]]) {
    const r = spawnSync(process.execPath, [LC, 'run', f, '--agent', 'qa-t', '--no-review', '--no-learn'], { cwd: root, encoding: 'utf8', timeout: 120000 });
    assert.match(r.stdout, re, r.stdout + r.stderr);
  }
});

test('cardtest: browsertest case with site runs as a serve+vm task only with --vm, else SKIP-VM', async () => {
  const home = mkHome();
  put(path.join(home, 'qa-cards', 'ui', 'ex.md'), card('explore-x', 'roles: browsertest\ntier: commercial\nmodel: local', 'EX-BODY'));
  put(path.join(home, 'qa-cards', 'tests', 'explore-x', 'shop.case.md'), '---\ncard: explore-x\nrole: browsertest\nsite: _sites/shop\nn: 2\n---\n## Input\nCHARTER: shop\n## Expect\ncontains: covered\n## Note\nneeds a VM\n');
  put(path.join(home, 'qa-cards', 'tests', '_sites', 'shop', 'index.html'), '<html>shop</html>');
  const logs = []; const tasks = []; const outs = {};
  const deps = { HOME: home, cfg: {}, rootOf: p => p, log: s => logs.push(s), rolePrompt: r => r, isUp: async () => true,
    runTask: async (c, tf, root, agent) => { const t = fs.readFileSync(tf, 'utf8'); tasks.push({ t, agent, site: fs.readFileSync(path.join(root, /serve: (\S+)/.exec(t)[1], 'index.html'), 'utf8') }); outs[tf] = 'FINDING: covered'; return {}; },
    outOf: tf => outs[tf] || '' };
  assert.equal(await qa.cli(['cardtest', 'explore-x'], deps), 0);
  assert.match(logs.join('\n'), /SKIP-VM explore-x\/shop: needs --vm \(lease: lc vm open <vm> --agent cardtest\)/);
  assert.equal(tasks.length, 0);
  logs.length = 0;
  assert.equal(await qa.cli(['cardtest', 'explore-x', '--vm', 'v1'], deps), 0);
  assert.equal(tasks.length, 2, 'n=2 runs');
  assert.match(tasks[0].t, /role: browsertest\ncards: explore-x\nserve: qa-site\/explore-x-shop\nvm: v1\n---\nCHARTER: shop/);
  assert.equal(tasks[0].agent, 'cardtest'); assert.equal(tasks[0].site, '<html>shop</html>');
  assert.match(fs.readFileSync(path.join(home, 'qa-cards', 'tests', 'RESULTS.md'), 'utf8'), /\| explore-x \| shop \| 2\/2 \|/);
  // --all must not treat _sites as a card
  logs.length = 0; assert.equal(await qa.cli(['cardtest', '--all'], { ...deps, runTask: async () => ({}), outOf: () => '' }), 0);
  assert.doesNotMatch(logs.join('\n'), /_sites/);
});
