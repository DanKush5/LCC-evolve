// Check sandbox, autofix and labeled sections (pure parts; the VM side is exercised live).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { regionsOf, findRegion, sectionNeeds, markersOnly, sectionList, trimCheckOutput, newErrorLines, normErrLine,
  checkCommands, autofixText, makeReplyTask, makeExploreTools, buildFileIndex } from '../bin/lc.mjs';

const big = (n, f = i => `  const v${i} = ${i};`) => Array.from({ length: n }, (_, i) => f(i)).join('\n');

test('regions: nested, JSX style, unclosed', () => {
  const t = ['// #region top', 'a', '  // #region inner part', 'b', '  // #endregion', '// #endregion', '{/* #region jsx bit */}', 'c', '{/* #endregion */}', '// #region open', 'd'].join('\n');
  const r = regionsOf(t);
  assert.deepEqual(r.map(x => [x.name, x.start, x.end, x.depth]), [['top', 1, 6, 0], ['inner part', 3, 5, 1], ['jsx bit', 7, 9, 0], ['open', 10, 11, 0]]);
  assert.ok(r[3].unclosed);
  assert.equal(findRegion(t, 'INNER').name, 'inner part');
  assert.equal(findRegion(t, 'nope'), null);
  assert.match(sectionList(t), /^\s+top {2}\(lines 1-6, 6 lines\)/);
});

test('sectionNeeds: small ok, big unlabeled -> label, many oversized -> split', () => {
  assert.equal(sectionNeeds(big(100)).need, '');
  assert.equal(sectionNeeds(big(2000)).need, 'label');
  const sec = (name, n) => [`// #region ${name}: does ${name} things`, big(n), '// #endregion'].join('\n');
  const split = [sec('a', 700), sec('b', 700), sec('c', 700)].join('\n');
  const s = sectionNeeds(split);
  assert.equal(s.need, 'split'); assert.equal(s.oversized.length, 3);
  assert.equal(sectionNeeds([sec('a', 700), sec('b', 400), sec('c', 400)].join('\n')).need, ''); // one oversized: wait for a batch
});

test('markersOnly: inserted markers ok, any other change refused', () => {
  const orig = 'a\nb\nc\n';
  assert.ok(markersOnly(orig, '// #region x\na\nb\n// #endregion\nc\n'));
  assert.ok(markersOnly(orig, 'a\r\n  {/* #region y */}\r\nb\r\n  {/* #endregion */}\r\nc\r\n'));
  assert.ok(!markersOnly(orig, '// #region x\na\nB\n// #endregion\nc\n'));
  assert.ok(!markersOnly(orig, 'a\nc\n'));
});

test('read_file by section; big file without range lists sections', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsec-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const body = ['// #region alpha part', big(300), '// #endregion', '// #region beta part', '  // #region beta one', big(100), '  // #endregion', '  // #region beta two', big(400), '  // #endregion', '// #endregion'].join('\n');
  fs.writeFileSync(path.join(repo, 'big.ts'), body);
  const t = makeExploreTools(repo, buildFileIndex(repo), { maxCalls: 20, maxChars: 500000, maxReadLines: 400, maxGrepHits: 50, bigFileLines: 600, bigReadLines: 200 });
  const top = t.call('read_file', JSON.stringify({ path: 'big.ts' }));
  assert.match(top, /SECTION INDEX[\s\S]*read ONE section at a time/); assert.match(top, /beta one {2}\(lines 304-405, 102 lines\)/);
  assert.match(t.call('read_file', JSON.stringify({ path: 'big.ts', section: 'beta one' })), /^Section "beta one"\nbig\.ts lines 304-405 of 808:/);
  assert.match(t.call('read_file', JSON.stringify({ path: 'big.ts', section: 'beta part' })), /is big; read one of its sub-sections:[\s\S]*beta two/);
  assert.match(t.call('read_file', JSON.stringify({ path: 'big.ts', section: 'gamma' })), /no section matching/);
  assert.match(t.call('outline', JSON.stringify({ path: 'big.ts' })), /Sections \(read one/);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('check output: error lines kept, pre-existing errors filtered', () => {
  const noisy = big(500, i => `line ${i} ok`) + '\nsrc/a.ts(10,5): error TS2322: bad\n' + big(500, i => `more ${i}`);
  const t = trimCheckOutput(noisy, 2000);
  assert.ok(t.length < 2300); assert.match(t, /error TS2322/); assert.match(t, /more 499/);
  const before = 'src/a.ts(10,5): error TS2322: old problem\nApp.tsx(5,1): error TS1: other';
  const after = 'src/a.ts(12,5): error TS2322: old problem\nsrc/b.ts(3,3): error TS2304: Cannot find name x\nApp.tsx(9,1): error TS1: other';
  assert.deepEqual(newErrorLines(before, after), ['src/b.ts(3,3): error TS2304: Cannot find name x']);
  assert.equal(normErrLine('x.ts:12:4 - error TS1'), normErrLine('x.ts:99:1 - error TS1'));
  assert.deepEqual(newErrorLines('Error: Command failed: C:\\Users\\a\\AppData\\Local\\Temp\\ch-sim-AAA\\sim.cjs', '  "failedCommands": 37,\n  "failures": {},\nError: Command failed: C:\\Users\\a\\AppData\\Local\\Temp\\ch-sim-BBB\\sim.cjs'), []);
});

test('check commands: auto = typecheck script, explicit list, off', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lcchk-'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc' } }));
  assert.deepEqual(checkCommands({}, repo), ['npm run typecheck']);
  assert.deepEqual(checkCommands({ check: 'npm run typecheck; npm run sim save_coverage' }, repo), ['npm run typecheck', 'npm run sim save_coverage']);
  assert.deepEqual(checkCommands({ check: 'off' }, repo), []);
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  assert.deepEqual(checkCommands({}, repo), []);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('autofix: findings become a reply task continuing the worker conversation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcaf-'));
  const task = path.join(dir, '01-x.md');
  fs.writeFileSync(task, '---\nrole: coder\nallow: a.ts\n---\nDo X\n');
  fs.writeFileSync(path.join(dir, '01-x.conv.json'), '[]');
  const r = { checks: { spec: { verdict: 'FAIL', findings: ['[high] a.ts:3: missing Y', '[low] style'] }, bugs: { verdict: 'PASS', findings: [] } } };
  const text = autofixText(r);
  assert.match(text, /\(spec\) \[high\] a\.ts:3: missing Y/); assert.doesNotMatch(text, /style/);
  assert.equal(autofixText({ checks: { spec: { verdict: 'FAIL', findings: ['[low] nit'] } } }), '');
  const f = makeReplyTask(task, text);
  assert.equal(path.basename(f), '01-x.r1.md');
  const src = fs.readFileSync(f, 'utf8');
  assert.match(src, /^---\nrole: coder\nallow: a\.ts\ncontinue: \.\.\/01-x\.conv\.json\n---\nAn independent reviewer/);
  assert.equal(path.basename(makeReplyTask(task, 'again')), '01-x.r2.md');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('revision: full set against the original, or a delta layered on the previous answer', async () => {
  const { planRevision } = await import('../bin/lc.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lcrev-'));
  fs.writeFileSync(path.join(repo, 'a.js'), 'const x = 1;\n');
  const prev = [{ file: 'n.js', search: '', replace: 'export const v = 1;\n' }, { file: 'a.js', search: 'const x = 1;', replace: 'const x = 2;' }];
  const delta = [{ file: 'n.js', search: 'export const v = 1;', replace: 'export const v = 3;' }];
  const r = planRevision(repo, prev, delta, []);
  assert.equal(r.layered, true); assert.equal(r.blocks.length, 3);
  assert.deepEqual(r.plan.files.map(f => [f.rel, f.cur.trim()]).sort(), [['a.js', 'const x = 2;'], ['n.js', 'export const v = 3;']]);
  const full = [{ file: 'n.js', search: '', replace: 'export const v = 4;\n' }];
  const r2 = planRevision(repo, prev, full, []);
  assert.equal(r2.layered, false); assert.equal(r2.plan.files.length, 1);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('report brief: only runs on the final version are listed', async () => {
  const { reportBrief } = await import('../bin/lc.mjs');
  const res = { verify: { pass: true, fixRounds: 1, selfTest: 'SELF-TEST: OK', results: [{ command: 'npm run typecheck', exit: 0 }],
    log: [{ kind: 'check', command: 'npm run typecheck', exit: 1, version: 1 }, { kind: 'run', command: 'node old.js', exit: 1, tail: 'boom', version: 1 },
      { kind: 'check', command: 'npm run typecheck', exit: 0, version: 2 }, { kind: 'run', command: 'npm run sim x', exit: 0, tail: 'all good', version: 2 }] } };
  const b = reportBrief('Do X', res, { spec: { verdict: 'PASS', findings: [] } });
  assert.match(b, /check `npm run typecheck`: PASS/); assert.match(b, /worker ran `npm run sim x` -> exit 0[\s\S]*all good/);
  assert.doesNotMatch(b, /node old\.js/); assert.match(b, /1 command\(s\) the worker ran while debugging EARLIER versions are omitted/);
  assert.match(b, /1 sandbox repair round/); assert.match(b, /- spec: PASS/);
});

test('section labels and descriptions; new split thresholds; describe mode', () => {
  const t = ['// #region tax handlers: computes taxes and logs gold', 'a', '// #endregion'].join('\n');
  const r = regionsOf(t)[0];
  assert.equal(r.name, 'tax handlers'); assert.equal(r.desc, 'computes taxes and logs gold');
  assert.match(sectionList(t), /tax handlers {2}\(lines 1-3, 3 lines\): computes taxes/);
  const sec = (name, n, d = true) => [`// #region ${name}${d ? ': does ' + name : ''}`, big(n), '// #endregion'].join('\n');
  assert.equal(sectionNeeds([sec('a', 1100), sec('b', 200), sec('c', 300), sec('d', 400)].join('\n')).need, 'split'); // one huge section
  assert.equal(sectionNeeds([sec('a', 520), sec('b', 520), sec('c', 520)].join('\n')).need, 'split');           // three over 500
  assert.equal(sectionNeeds([sec('a', 520), sec('b', 520), sec('c', 400), sec('d', 300)].join('\n')).need, '');
  assert.equal(sectionNeeds([sec('a', 400, false), sec('b', 400, false), sec('c', 400, false), sec('d', 400)].join('\n')).need, 'describe');
});

test('section scopes: edits outside the claimed sections are refused', async () => {
  const { planEdits, outsideOf } = await import('../bin/lc.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lcscope-'));
  const src = ['const top = 1;', '// #region tax handlers: taxes', 'function tax() { return 1; }', '// #endregion', '// #region citizen draw: drawing', 'function draw() { return 2; }', '// #endregion', ''].join('\n');
  fs.writeFileSync(path.join(repo, 'App.tsx'), src);
  const allow = ['App.tsx#tax handlers'];
  const ok = planEdits(repo, [{ file: 'App.tsx', search: 'function tax() { return 1; }', replace: 'function tax() { return 5; }\nconst extra = 0;' }], allow);
  assert.deepEqual(ok.errors, []);
  const bad = planEdits(repo, [{ file: 'App.tsx', search: 'function draw() { return 2; }', replace: 'function draw() { return 3; }' }], allow);
  assert.match(bad.errors[0].error, /edit outside your sections \(tax handlers\)/);
  const marker = planEdits(repo, [{ file: 'App.tsx', search: '// #region tax handlers: taxes\nfunction tax()', replace: 'function tax()' }], allow);
  assert.match(marker.errors[0].error, /outside your sections/);
  const top = planEdits(repo, [{ file: 'App.tsx', search: 'const top = 1;', replace: 'const top = 2;' }], allow);
  assert.match(top.errors[0].error, /outside your sections/);
  const legacy = planEdits(repo, [{ file: 'App.tsx', search: 'const top = 1;', replace: 'const top = 2;' }], ['App.tsx#government']);
  assert.deepEqual(legacy.errors, []); assert.match(legacy.warnings[0], /no section named government/);
  assert.deepEqual(planEdits(repo, [{ file: 'App.tsx', search: 'const top = 1;', replace: 'const top = 2;' }], ['App.tsx', 'App.tsx#tax handlers']).errors, []); // whole file also allowed
  assert.equal(outsideOf(src, ['tax handlers']).found[0], 'tax handlers');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('claims on nested sections conflict; sibling sections do not', async () => {
  await import('../bin/lc.mjs'); // registers the region resolver
  const coord = await import('../bin/coord.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lcclaim-'));
  fs.writeFileSync(path.join(repo, 'A.ts'), ['// #region outer: o', '// #region inner one: i', 'x', '// #endregion', '// #region inner two: j', 'y', '// #endregion', '// #endregion', '// #region other: z', 'z', '// #endregion'].join('\n'));
  await coord.updateBoard(repo, os.tmpdir(), {}, () => {}); // remembers the root
  const c = s => coord.normClaim(s);
  assert.equal(coord.overlaps(c('A.ts#outer'), c('A.ts#inner one')), true);
  assert.equal(coord.overlaps(c('A.ts#inner one'), c('A.ts#inner two')), false);
  assert.equal(coord.overlaps(c('A.ts#inner two'), c('A.ts#other')), false);
  assert.equal(coord.overlaps(c('A.ts'), c('A.ts#other')), true);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('insertion points: never inside strings, templates, comments, regex or parens (JSX)', async () => {
  const { insertionPoints } = await import('../bin/lc.mjs');
  const src = ['const a = 1;', 'const t = `x', 'y ${a', '} z`;', '/* c', 'd */', "const r = /['`]/;", 'function f() {', '  return (', '    <div>', '    </div>', '  );', '}', 'const s = "q";', ''].join('\n');
  const p = insertionPoints(src);
  const ok = l => p[l].ok;
  assert.equal(ok(1), true); assert.equal(ok(2), true);
  assert.equal(ok(3), false); assert.equal(ok(4), false); // inside the template literal
  assert.equal(ok(5), true); assert.equal(ok(6), false);   // inside the block comment
  assert.equal(ok(8), true);                               // the regex with a backtick did not open a template
  assert.equal(ok(9), true); assert.equal(p[9].brace, 1);  // first statement inside f
  assert.equal(ok(10), false); assert.equal(ok(11), false); // JSX inside return (...)
  assert.equal(ok(14), true); assert.equal(p[14].brace, 0);
});

test('section plan: snapped to safe boundaries, nested ok, partial overlaps and duplicate labels dropped', async () => {
  const { applySectionPlan, parseSectionPlan } = await import('../bin/lc.mjs');
  const fn = (name, n) => [`function ${name}() {`, ...Array.from({ length: n }, (_, i) => `  const v${i} = ${i};`), '}'];
  const lines = [...fn('a', 20), ...fn('b', 20), 'const t = `multi', 'line`;', ...fn('c', 20)];
  const src = lines.join('\n') + '\n';
  const plan = parseSectionPlan(['1-44 | first two | functions a and b', '1-22 | fn a: | builds a', '23-44 | fn b | builds b', '20-30 | bad overlap | crosses a and b', '45-68 | fn a | duplicate label', '46-68 | tail | template then c', 'noise line'].join('\n'));
  assert.equal(plan.length, 6); assert.equal(plan[1].label, 'fn a'); // ':' stripped from labels
  const r = applySectionPlan(src, plan);
  assert.deepEqual(r.applied.map(x => x.split(' (')[0]).sort(), ['first two', 'fn a', 'fn b', 'tail'].sort());
  assert.ok(r.dropped.some(d => /bad overlap: overlaps/.test(d))); assert.ok(r.dropped.some(d => /fn a: label already used/.test(d)));
  const { regionsOf, markersOnly } = await import('../bin/lc.mjs');
  assert.ok(markersOnly(src, r.text));
  const rs = regionsOf(r.text);
  assert.ok(rs.every(x => !x.unclosed));
  const tail = rs.find(x => x.name === 'tail');
  assert.equal(r.text.split('\n')[tail.start], 'const t = `multi'); // not moved into the template
  assert.equal(rs.find(x => x.name === 'fn a').depth, 1); assert.match(r.text, /\/\/ #region fn a: builds a/);
});

test('wait tool: bounded pause', async () => {
  const { waitTool, WAIT_TOOL } = await import('../bin/lc.mjs');
  assert.equal(WAIT_TOOL.function.name, 'wait');
  const t0 = Date.now(); const r = await waitTool(JSON.stringify({ seconds: 1, reason: 'hmr' }));
  assert.ok(Date.now() - t0 >= 950); assert.match(r, /waited 1 s \(hmr\)/);
});

test('check commands: repo default list in .lc/checks.txt, + adds to it', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lcchk2-'));
  fs.mkdirSync(path.join(repo, '.lc'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc' } }));
  fs.writeFileSync(path.join(repo, '.lc', 'checks.txt'), '# comment\nnpm run typecheck\nnpm run test:mechanics\n');
  assert.deepEqual(checkCommands({}, repo), ['npm run typecheck', 'npm run test:mechanics']);
  assert.deepEqual(checkCommands({ check: '+npm run sim x; npm run typecheck' }, repo), ['npm run typecheck', 'npm run test:mechanics', 'npm run sim x']);
  assert.deepEqual(checkCommands({ check: 'npm run sim y' }, repo), ['npm run sim y']);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('check batching: key is order-free, claimBatch takes only compatible disjoint requests', async () => {
  const { checkKey, claimBatch } = await import('../bin/lc.mjs');
  assert.equal(checkKey('b', { 'a.ts': '1', 'b.ts': '2' }, 'tc'), checkKey('b', { 'b.ts': '2', 'a.ts': '1' }, 'tc'));
  assert.notEqual(checkKey('b', { 'a.ts': '1' }, 'tc'), checkKey('b', { 'a.ts': '2' }, 'tc'));
  const crypto = await import('node:crypto');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lcbatch-'));
  const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = path.join(HOME, 'state', 'checkbatch', crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12));
  const req = (id, rels, command = 'tc', baseHash = 'B') => {
    for (const r of rels) { fs.mkdirSync(path.dirname(path.join(dir, id, r)), { recursive: true }); fs.writeFileSync(path.join(dir, id, r), id); }
    fs.writeFileSync(path.join(dir, `req-${id}.json`), JSON.stringify({ id, pid: process.pid, command, baseHash, rels }));
  };
  try {
    req('a1', ['x.ts']); req('a2', ['own.ts']); req('a3', ['x.ts']); req('a4', ['y.ts'], 'other'); req('a5', ['z.ts'], 'tc', 'C');
    const got = claimBatch(root, '1-l', 'tc', 'B', ['own.ts'], 5);
    assert.deepEqual(got.map(g => g.id), ['a1']); // a2 overlaps own, a3 overlaps a1, a4 other command, a5 other base
    assert.equal(got[0].overlay['x.ts'], 'a1');
    assert.ok(fs.existsSync(path.join(dir, 'claim-a1.1-l.json')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});
