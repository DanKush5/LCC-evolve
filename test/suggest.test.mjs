// LLM-friendly errors: failures say what/why and suggest the nearest valid alternative or the fixing command.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as sg from '../bin/suggest.mjs';
import * as qa from '../bin/qa.mjs';
import * as ua from '../bin/uiaudit.mjs';
import * as kit from '../bin/testkit.mjs';

const tmp = p => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const card = (name, front, body) => `---\nname: ${name}\n${front}\n---\n${body}\n`;
function mkHome() {
  const home = tmp('sghome-'), c = path.join(home, 'qa-cards');
  put(path.join(c, 'ui', 'e.md'), card('explore-ui', 'roles: browsertest\ntier: commercial\nmodel: local', 'EXPLORE'));
  put(path.join(c, 'ui', 'l.md'), card('layout-audit', 'roles: qa\ntier: commercial\nmodel: local', 'LAYOUT'));
  put(path.join(c, 'core', 'r.md'), card('qa-report', 'roles: qa,browsertest\ntier: commercial\nmodel: local', 'REPORT'));
  put(path.join(c, 'nc', 'n.md'), card('nc-card', 'roles: qa\ntier: noncommercial\nmodel: local\nlicense: CC-BY-NC', 'NC'));
  return home;
}

test('didYouMean: typo, substring, basename match for paths; nothing for unrelated input', () => {
  assert.deepEqual(sg.didYouMean('explor-ui', ['layout-audit', 'explore-ui', 'qa-report']), ['explore-ui']);
  assert.equal(sg.didYouMean('layout', ['layout-audit', 'qa-report'])[0], 'layout-audit');
  const files = ['src/ui/panels/Market.tsx', 'src/ui/panels/Tech.tsx', 'App.tsx', 'README.md'];
  assert.equal(sg.pathSuggest(files, 'src/panels/Market.tsx')[0], 'src/ui/panels/Market.tsx');
  assert.equal(sg.pathSuggest(files, 'src/ui/panels/Markt.tsx')[0], 'src/ui/panels/Market.tsx');
  assert.deepEqual(sg.didYouMean('zzzzzz', ['layout-audit', 'qa-report']), []);
  assert.equal(sg.hint('zzzzzz', ['a']), '');
});

test('cardGate: unknown card suggests; wrong role says which role/cards work; noncommercial gives the command; qa without cards lists cards', () => {
  const home = mkHome(), root = tmp('sgroot-');
  assert.match(qa.cardGate(home, { role: 'qa', cards: 'explore-u' }, root), /unknown card "explore-u": did you mean `explore-ui`\?.*lc qa cards/);
  const wrong = qa.cardGate(home, { role: 'qa', cards: 'explore-ui' }, root);
  assert.match(wrong, /is for roles browsertest, not qa/); assert.match(wrong, /role: browsertest/); assert.match(wrong, /layout-audit/);
  const nc = qa.cardGate(home, { role: 'qa', cards: 'nc-card' }, root);
  assert.match(nc, /lc qa mode noncommercial --agent <a> --reason/); assert.match(nc, /CC-BY-NC/);
  assert.match(qa.cardGate(home, { role: 'qa' }, root), /cards for qa: .*layout-audit/);
});

test('PRODUCT.md too long names the size, the excess and the longest sections', () => {
  const home = mkHome(), root = tmp('sgroot-');
  put(path.join(root, '.lc', 'qa', 'PRODUCT.md'), '# Intro\nshort\n## Big section\n' + 'x'.repeat(3200) + '\n## Other\nabc\n');
  const g = qa.cardGate(home, { role: 'qa', cards: 'layout-audit' }, root);
  assert.match(g, /limit 3000/); assert.match(g, /too long/); assert.match(g, /"## Big section"/);
});

test('near-miss FINDING lines are kept as unparsed with the reason and listed by lc qa findings --unparsed', async () => {
  assert.match(qa.diagnoseLine('FINDING: [critical][ui] x — y — evidence: z').reason, /unknown severity "critical"/);
  assert.match(qa.diagnoseLine('FINDING: [high][ui] a.tsx — broken — shot.png').reason, /missing "evidence:"/);
  assert.match(qa.diagnoseLine('FINDING: [high][ui] a.tsx broken evidence: s').reason, /separators/);
  assert.match(qa.diagnoseLine('FINDING: high ui').reason, /\[severity\]/);
  assert.equal(qa.diagnoseLine('FINDING: [high][ui] a — b — evidence: c'), null);
  assert.equal(qa.diagnoseLine('just prose'), null);
  const home = mkHome(), root = tmp('sgroot-');
  const text = 'FINDING: [high][ui] a.tsx — button clipped — evidence: s.png\nFINDING: [high][ui] b.tsx — no evidence here\nSKILL-PROPOSAL: x — steps: a';
  const r = qa.recordTask(root, home, { role: 'qa', cards: 'layout-audit' }, text, { task: 't.md', agent: 'a' });
  assert.equal(r.findings, 1); assert.equal(r.unparsed, 2);
  assert.match(r.line, /2 unparsed: missing "evidence:"/); assert.match(r.line, /lc qa findings --unparsed/);
  const out = []; await qa.cli(['findings', '--unparsed', '--root', root], { HOME: home, rootOf: p => p, log: s => out.push(s) });
  assert.match(out.join('\n'), /U1 .*missing "evidence:"[\s\S]*expected: FINDING:/);
  assert.match(out.join('\n'), /missing "when:"/);
});

test('lc qa: unknown finding id, status, flag and subcommand suggest valid ones', async () => {
  const home = mkHome(), root = tmp('sgroot-');
  qa.recordTask(root, home, { role: 'qa', cards: 'layout-audit' }, 'FINDING: [low][ui] a — b — evidence: c', {});
  const run = async argv => { const out = []; const code = await qa.cli([...argv, '--root', root], { HOME: home, rootOf: p => p, log: s => out.push(s) }); return { code, out: out.join('\n') }; };
  let r = await run(['finding', 'F9']);
  assert.equal(r.code, 1); assert.match(r.out, /no finding F9.*did you mean `F1`/); assert.match(r.out, /findings --all/);
  r = await run(['finding', 'F1', '--set', 'fixd']); assert.match(r.out, /did you mean `fixed`.*valid: new/);
  r = await run(['findings', '--status', 'open']); assert.match(r.out, /unknown status "open"/);
  r = await run(['finding', 'F1', '--sett', 'fixed']);
  assert.match(r.out, /unknown flag --sett.*did you mean `set`/);
  r = await run(['cardz']); assert.match(r.out, /unknown subcommand "cardz".*`cards`/);
  r = await run(['add', 'FINDING: [high][ui] a — b']); assert.match(r.out, /missing "evidence:"/);
});

test('cardtest grading hints: closest answer line, count matches, forbidden line; case parse errors name the line', () => {
  const ans = 'VERDICT: pass\nThe settings button is clipped at 390px\nanother line';
  const g = qa.gradeAnswer([{ kind: 'contains', arg: 'settings buton clipped' }, { kind: 'not', arg: 'another' }, { kind: 'count', arg: 'line >= 5' }, { kind: 'regex', arg: '/verdict: fail/' }], ans);
  assert.match(g[0].hint, /closest answer line: "The settings button is clipped at 390px"/);
  assert.match(g[1].hint, /present in line: "another line"/);
  assert.match(g[2].hint, /wanted count >= 5, found 1; matching lines/);
  assert.match(g[3].hint, /regex not found; closest answer line: "VERDICT: pass"/);
  assert.match(qa.gradeAnswer([{ kind: 'contains', arg: 'x' }], '')[0].hint, /answer is empty/);
  const pc = qa.parseCase('---\nrole: qa\n---\n## Input\nhi\n## Expect\ncontain: x\ncontains: y\n');
  assert.equal(pc.expect.length, 1); assert.match(pc.errors[0], /line 7: expectation "contain: x".*did you mean `contains`/);
  assert.match(qa.parseCase('---\nrole: qa\n---\n## Input\nhi\n').errors.join(), /no "## Expect"/);
});

test('cardtest filter typos suggest existing cards and cases', async () => {
  const home = mkHome(); const t = path.join(home, 'qa-cards', 'tests', 'layout-audit');
  put(path.join(t, 'overflow.case.md'), '---\nrole: qa\n---\n## Input\nhi\n## Expect\ncontains: x\n');
  const run = async argv => { const out = []; const code = await qa.cli(['cardtest', ...argv], { HOME: home, rootOf: p => p, log: s => out.push(s), isUp: async () => false, cfg: {} }); return { code, out: out.join('\n') }; };
  assert.match((await run(['layout-audt'])).out, /did you mean `layout-audit`/);
  assert.match((await run(['layout-audit/overflw'])).out, /no case "overflw".*did you mean `overflow`/);
  const down = await run(['layout-audit']); assert.equal(down.code, 2); assert.match(down.out, /lc start/);
});

test('uiaudit summary: missing root suggests similar ids/classes and says body was audited', () => {
  const j = { viewport: { w: 390, h: 844, dpr: 1 }, url: 'x', rootMissing: true, rootSuggest: ['#market-panel'], issues: [], counts: {}, total: 0 };
  assert.match(ua.summarize(j), /audited body instead; did you mean `#market-panel`\?/);
  j.rootSuggest = []; assert.match(ua.summarize(j), /no similar id or class/);
});

test('testkit helpers: bad viewport names the expected form; step key list for did-you-mean', () => {
  assert.deepEqual(kit.parseViewport('390x844'), [390, 844]);
  assert.throws(() => kit.parseViewport('390*844'), /expected <width>x<height>.*390x844/);
  assert.ok(kit.STEP_KEYS.includes('clickText'));
  assert.equal(sg.didYouMean('clicktext', kit.STEP_KEYS)[0], 'clickText');
});

test('expandBody: @include typo suggests the real path', async () => {
  const { expandBody } = await import('../bin/lc.mjs');
  const root = tmp('sginc-'); put(path.join(root, 'src', 'ui', 'Market.tsx'), 'x\n');
  const e = expandBody('@include src/ui/Markt.tsx', root, root);
  assert.match(JSON.stringify(e), /did you mean .*src\/ui\/Market\.tsx/);
});
