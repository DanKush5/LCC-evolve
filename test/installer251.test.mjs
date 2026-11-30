// test/installer251.test.mjs: kit installer for Claude Code skills, agents, CLAUDE.md block, status line (brief 251). Temp homes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installClaude, applyBlock, removeBlock, BEGIN, END } from '../bin/install-claude.mjs';
import { installPlan } from '../bin/setup-role.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-inst-'));
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
function setup() {
  const home = tmp(), rendered = tmp(), state = tmp();
  return { home, rendered, state, claude: path.join(home, '.claude'), o: { lcHome: REPO, home, renderedDir: rendered, stateFile: path.join(state, 'prev.json') } };
}
const done = t => [t.home, t.rendered, t.state].forEach(x => fs.rmSync(x, { recursive: true, force: true }));
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);

test('block: create, append, replace in place, idempotent, backup, remove', () => {
  const d = tmp(), f = path.join(d, 'CLAUDE.md');
  try {
    assert.equal(applyBlock(f, `${BEGIN}\nv1\n${END}\n`), 'created');
    fs.writeFileSync(f, '# mine\n\nkeep this\n');
    assert.equal(applyBlock(f, `${BEGIN}\nv1\n${END}\n`), 'appended');
    assert.equal(fs.readFileSync(`${f}.bak-${stamp}`, 'utf8') .includes('keep this') || fs.existsSync(`${f}.bak-${stamp}`), true);
    assert.equal(applyBlock(f, `${BEGIN}\nv1\n${END}\n`), 'unchanged');
    fs.appendFileSync(f, '\n## after\nmore\n');
    assert.equal(applyBlock(f, `${BEGIN}\nv2\n${END}\n`), 'updated');
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(t.includes('v2') && !t.includes('v1') && t.includes('keep this') && t.includes('## after'));
    assert.equal(t.split(BEGIN).length, 2);
    assert.equal(removeBlock(f), 'removed');
    const r = fs.readFileSync(f, 'utf8');
    assert.ok(!r.includes('lc-kit') && r.includes('keep this') && r.includes('## after'));
    assert.equal(removeBlock(f), 'absent');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('consent off writes nothing to CLAUDE.md or settings.json; yes writes both', () => {
  const t = setup();
  try {
    installClaude({ ...t.o, role: 'single' });
    assert.ok(!fs.existsSync(path.join(t.claude, 'CLAUDE.md')) && !fs.existsSync(path.join(t.claude, 'settings.json')));
    assert.ok(fs.existsSync(path.join(t.claude, 'agents', 'section-lead.md')));
    installClaude({ ...t.o, role: 'single', claudeMd: 'yes', statusLine: 'yes' });
    assert.ok(fs.readFileSync(path.join(t.claude, 'CLAUDE.md'), 'utf8').includes(BEGIN));
    const s = JSON.parse(fs.readFileSync(path.join(t.claude, 'settings.json'), 'utf8'));
    assert.equal(s.statusLine.refreshInterval, 60);
    assert.match(s.statusLine.command, /statusline\.mjs/);
  } finally { done(t); }
});

test('skills are links into the rendered folders; unrelated skills untouched; foreign dir refused', () => {
  const t = setup();
  try {
    const sk = path.join(t.claude, 'skills');
    fs.mkdirSync(path.join(sk, 'mine'), { recursive: true }); fs.writeFileSync(path.join(sk, 'mine', 'SKILL.md'), 'x');
    fs.mkdirSync(path.join(sk, 'qa')); fs.writeFileSync(path.join(sk, 'qa', 'SKILL.md'), 'user qa');
    const out = installClaude({ ...t.o, role: 'orchestrator' }).join('\n');
    assert.match(out, /skill qa: refused/);
    for (const n of ['local-coder', 'redteam', 'test-vms']) {
      const p = path.join(sk, n);
      assert.ok(fs.lstatSync(p).isSymbolicLink(), n);
      assert.equal(fs.realpathSync(p), fs.realpathSync(path.join(t.rendered, n)));
    }
    assert.ok(fs.existsSync(path.join(sk, 'local-coder', 'MANAGER.md')) && fs.existsSync(path.join(sk, 'local-coder', 'ref')));
    assert.equal(fs.readFileSync(path.join(sk, 'mine', 'SKILL.md'), 'utf8'), 'x');
    assert.equal(fs.readFileSync(path.join(sk, 'qa', 'SKILL.md'), 'utf8'), 'user qa');
    installClaude({ ...t.o, role: 'orchestrator', force: true });
    assert.ok(fs.lstatSync(path.join(sk, 'qa')).isSymbolicLink());
    assert.ok(fs.readdirSync(sk).some(n => n.startsWith('qa.bak-')));
    assert.match(installClaude({ ...t.o, role: 'orchestrator' }).join('\n'), /skill local-coder: unchanged/);
    installClaude({ ...t.o, role: 'orchestrator', uninstall: true });
    assert.ok(!fs.existsSync(path.join(sk, 'local-coder')) && fs.existsSync(path.join(sk, 'mine')));
  } finally { done(t); }
});

test('agents: marker updates, user-modified file refused without force (backup with force)', () => {
  const t = setup(), f = path.join(t.claude, 'agents', 'section-lead.md');
  try {
    installClaude({ ...t.o, role: 'single' });
    const first = fs.readFileSync(f, 'utf8');
    assert.match(first, /lc-kit:agent sha=/);
    assert.match(first, /model: sonnet/);
    assert.match(first, /cacheTtl: 1h/);
    assert.match(fs.readFileSync(path.join(t.claude, 'agents', 'quick-helper.md'), 'utf8'), /model: haiku\r?\ncacheTtl: 5m/);
    assert.match(installClaude({ ...t.o, role: 'single' }).join('\n'), /agent section-lead: unchanged/);
    fs.writeFileSync(f, first.replace('Be terse.', 'Be very terse.'));
    assert.match(installClaude({ ...t.o, role: 'single' }).join('\n'), /agent section-lead: refused/);
    assert.ok(fs.readFileSync(f, 'utf8').includes('very terse'));
    installClaude({ ...t.o, role: 'single', force: true });
    assert.ok(!fs.readFileSync(f, 'utf8').includes('very terse'));
    assert.ok(fs.readdirSync(path.dirname(f)).some(n => n.startsWith('section-lead.md.bak-')));
    fs.writeFileSync(f, 'mine');
    installClaude({ ...t.o, role: 'single' });
    assert.equal(fs.readFileSync(f, 'utf8'), 'mine');
  } finally { done(t); }
});

test('role matrix', () => {
  let t = setup();
  try {
    installClaude({ ...t.o, role: 'worker', claudeMd: 'yes', statusLine: 'yes' });
    assert.ok(!fs.existsSync(t.claude));
  } finally { done(t); }
  t = setup();
  try {
    const out = installClaude({ ...t.o, role: 'orchestrator', claudeMd: 'yes', statusLine: 'yes' }).join('\n');
    assert.ok(fs.existsSync(path.join(t.claude, 'skills', 'local-coder')) && fs.existsSync(path.join(t.claude, 'agents', 'quick-helper.md')));
    assert.ok(fs.readFileSync(path.join(t.claude, 'CLAUDE.md'), 'utf8').includes(BEGIN));
    assert.ok(!fs.existsSync(path.join(t.claude, 'settings.json')));
    assert.doesNotMatch(out, /setup\\vm\.ps1/);
    assert.match(out, /Project CLAUDE\.md is not installed/);
  } finally { done(t); }
  t = setup();
  try {
    const out = installClaude({ ...t.o, role: 'single', claudeMd: 'yes', statusLine: 'yes' }).join('\n');
    assert.ok(fs.existsSync(path.join(t.claude, 'settings.json')));
    assert.match(out, /setup\\vm\.ps1/);
  } finally { done(t); }
  assert.deepEqual(['orchestrator', 'single', 'worker'].map(r => installPlan(r).steps.includes('Models')), [false, true, true]);
  assert.ok(!installPlan('orchestrator').steps.includes('Runtime') && !installPlan('orchestrator').steps.includes('Vm'));
  assert.throws(() => installPlan('x'));
});

test('settings.json merge keeps unrelated keys, chains an existing status line, uninstall restores', () => {
  const t = setup(), f = path.join(t.claude, 'settings.json');
  try {
    fs.mkdirSync(t.claude, { recursive: true });
    const orig = { permissions: { allow: ['Bash(ls)'] }, env: { A: '1' }, statusLine: { type: 'command', command: 'my-status' } };
    fs.writeFileSync(f, JSON.stringify(orig));
    installClaude({ ...t.o, role: 'single', statusLine: 'yes' });
    let s = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepEqual(s.permissions, orig.permissions); assert.deepEqual(s.env, orig.env);
    assert.match(s.statusLine.command, /statusline\.mjs.* --chain "my-status"/);
    assert.ok(fs.existsSync(`${f}.bak-${stamp}`));
    installClaude({ ...t.o, role: 'single', statusLine: 'yes' });
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).statusLine.command, s.statusLine.command);
    installClaude({ ...t.o, role: 'single', uninstall: true });
    s = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepEqual(s, orig);
  } finally { done(t); }
});

// skipped inside an already rendered install (live): its skill folders are the rendered output, not templates
const SKILLS_RENDERED = !/{{LC_HOME}}/.test(fs.readFileSync(new URL('../skill/local-coder/SKILL.md', import.meta.url), 'utf8') + fs.readFileSync(new URL('../skill/local-coder/LEAD.md', import.meta.url), 'utf8'));
test('rendered output has no {{ placeholders and no user paths', { skip: SKILLS_RENDERED }, () => {
  const t = setup();
  try {
    installClaude({ ...t.o, role: 'single', claudeMd: 'yes' });
    const files = [...walk(t.rendered), ...walk(path.join(t.claude, 'agents')), path.join(t.claude, 'CLAUDE.md')].filter(f => /\.(md|txt|json|mjs)$/.test(f));
    assert.ok(files.length > 20);
    const homeFwd = t.home.replace(/\\/g, '/'), homeBack = t.home;
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8').split(homeFwd).join('').split(homeBack).join('');
      assert.equal(text.match(/\{\{(LC_HOME|SKILL_ROOT|ARCHITECT|LEAD|CHECKER|HARNESS|LEAD_SPAWN)\}\}/), null, f);
      assert.doesNotMatch(text, /DaGuest|[A-Z]:[\\/]Users[\\/][A-Za-z]/, f);
    }
  } finally { done(t); }
});
