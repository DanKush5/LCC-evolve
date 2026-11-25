// Guards from the 2026-11-09 chat reviews: every bin module must parse (a duplicate const once broke lc for everyone),
// and --help on any command must only print help (`lc stop --help` once stopped the shared server).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');

test('every bin/*.mjs passes node --check', () => {
  for (const f of fs.readdirSync(BIN).filter(f => f.endsWith('.mjs'))) {
    const r = spawnSync(process.execPath, ['--check', path.join(BIN, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test('--help / -h on dangerous commands only prints usage', () => {
  for (const cmd of ['stop', 'start', 'apply', 'run', 'release', 'claim', 'vm', 'sections']) for (const h of ['--help', '-h']) {
    const r = spawnSync(process.execPath, [path.join(BIN, 'lc.mjs'), cmd, h], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, `lc ${cmd} ${h} exit ${r.status}: ${r.stderr}`);
    assert.match(r.stdout, /^\s*lc /m, `lc ${cmd} ${h} did not print usage`);
    assert.doesNotMatch(r.stdout + r.stderr, /stopped \d|stopped llama|starting local model|ready at http|released \d/i, `lc ${cmd} ${h} did something`);
  }
});

test('digest next-step hints for failed tasks', async () => {
  const { nextStepHint } = await import('../bin/lc.mjs');
  assert.match(nextStepHint({ status: 'ERROR', error: 'HTTP 500: Context size has been exceeded' }), /split/);
  assert.match(nextStepHint({ status: 'TRUNCATED', task: 'w1/a.md' }), /split.*lc show w1\/a\.md --out/);
  assert.match(nextStepHint({ status: 'CLAIMED' }), /claim a free section/);
  assert.equal(nextStepHint({ status: 'OK' }), '');
});

test('audit ignores sectioner region markers', async () => {
  const { stripSectionMarkers } = await import('../bin/lc.mjs');
  assert.equal(stripSectionMarkers('a\n  // #region x: y\nb\n  // #endregion\n{/* #region j */}\nc'), 'a\nb\nc');
});

test('apply refuses spec-FAIL tasks without a reason', async () => {
  const { specFailBlock } = await import('../bin/lc.mjs');
  const r = { checks: { spec: { verdict: 'FAIL', findings: ['[high] no Enter/Space handler'] } } };
  assert.match(specFailBlock(r), /spec review FAIL.*Enter/);
  assert.equal(specFailBlock(r, 'handled in 12-card-fix'), '');
  assert.equal(specFailBlock({ checks: { spec: { verdict: 'PASS' } } }), '');
});

test('settle candidates: only fully passing, non-spot-check, unapplied tasks', async () => {
  const { digestWave } = await import('../bin/lc.mjs');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsettle-'));
  const pass = { status: 'OK', files: [{ rel: 'a.ts' }], add: 20, del: 2, checks: { spec: { verdict: 'PASS', findings: [] }, bugs: { verdict: 'PASS', findings: [] } } };
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(dir, `t${i}.result.json`), JSON.stringify(pass));
  fs.writeFileSync(path.join(dir, 'fail.result.json'), JSON.stringify({ ...pass, checks: { spec: { verdict: 'FAIL', findings: ['x'] } } }));
  fs.writeFileSync(path.join(dir, 'done.result.json'), JSON.stringify({ ...pass, applied: true }));
  const out = {}; const txt = digestWave(dir, out);
  const names = out.ready.map(f => path.basename(f));
  assert.ok(names.length >= 4 && names.length < 8, `spot-checks excluded: ${names}`);
  assert.ok(!names.includes('fail.md') && !names.includes('done.md'));
  for (const n of names) assert.doesNotMatch(txt.split('READ FULLY:')[1].split('\n')[0], new RegExp(n.replace('.md', '') + ' '));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('@include path#section label inlines that labeled section', async () => {
  const { expandBody } = await import('../bin/lc.mjs');
  const os = await import('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lcinc-'));
  fs.writeFileSync(path.join(root, 'A.tsx'), 'x\n// #region factions turn tick: per turn\nconst t = 1;\n// #endregion\ny\n');
  const r = expandBody('@include A.tsx#factions turn tick', root, root);
  const txt = JSON.stringify(r);
  assert.match(txt, /const t = 1/); assert.doesNotMatch(txt, /\by\b\n/);
  assert.match(JSON.stringify(expandBody('@include A.tsx#nope', root, root)), /no section 'nope'/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('apply refuses new sandbox-check failures without evidence', async () => {
  const { checkFailBlock } = await import('../bin/lc.mjs');
  const r = { verify: { pass: false, results: [{ command: 'npm run test:mechanics', exit: 1 }, { command: 'npm run typecheck', exit: 1, preexisting: true }] } };
  assert.match(checkFailBlock(r), /test:mechanics/);
  assert.doesNotMatch(checkFailBlock(r), /typecheck/);
  assert.equal(checkFailBlock(r, 'fails at BASE too: <log>'), '');
  assert.equal(checkFailBlock({ verify: { pass: true, results: [] } }), '');
});

test('settle never auto-applies a task whose gate was blind (pre-existing failure)', async () => {
  const { digestWave } = await import('../bin/lc.mjs');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcblind-'));
  const base = { status: 'OK', files: [{ rel: 'a.ts' }], add: 20, del: 2, checks: { spec: { verdict: 'PASS', findings: [] }, bugs: { verdict: 'PASS', findings: [] } } };
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(dir, `b${i}.result.json`), JSON.stringify({ ...base, verify: { pass: true, rounds: 1, results: [{ command: 'npm run test:mechanics', exit: 1, preexisting: true }] } }));
  const out = {}; const txt = digestWave(dir, out);
  assert.equal(out.ready.length, 0); assert.match(txt, /gate BLIND/);
  fs.rmSync(dir, { recursive: true, force: true });
});
