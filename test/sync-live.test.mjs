// Brief 250: tools/sync-live.mjs against a FAKE live tree (never a real install).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sync from '../tools/sync-live.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const w = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const r = f => fs.readFileSync(f, 'utf8');

function fakeLive() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsync-'));
  w(path.join(d, 'bin', 'lc.mjs'), '// old lc\n');
  w(path.join(d, 'bin', 'live-only-tool.mjs'), '// only live\n');
  w(path.join(d, 'config.json'), JSON.stringify({ server: { exe: 'runtime/llama.cpp/llama-server.exe', model: 'models/Ornith-1.5-9B-Q4_K_M.gguf', port: 8088, ctx: 65536, parallel: 4, threads: 6, extraArgs: ['-ngl', '99', '-fa', 'on'] }, loop: 'v5' }));
  w(path.join(d, 'README.md'), '# live readme with machine notes\n');
  w(path.join(d, 'FINDINGS.md'), 'live record\n');
  w(path.join(d, 'MODEL-EVAL.md'), 'live eval record\n');
  w(path.join(d, 'models', 'x.gguf'), 'weights');
  w(path.join(d, 'state', 'keep.json'), '{}');
  w(path.join(d, 'secrets', 'api-key.txt'), 'secret');
  w(path.join(d, 'skill', 'local-coder', 'LIVE-NOTES.md'), 'live skill notes\n');
  w(path.join(d, 'tools', 'sims', 'caretaker.ts'), '// live-only sim\n');
  return d;
}

test('kitFiles never lists machine data or live-record files', () => {
  const files = sync.kitFiles(KIT);
  for (const f of files) {
    assert.ok(!/^(models|runtime|state|logs|library|chats|secrets|archive|qa-cards|\.lc|\.lcmem|dev|local)\//.test(f), f);
    assert.ok(!['user.json', 'config.json', 'MODEL-EVAL.md', 'FINDINGS.md', 'EXPERIMENTS.md'].includes(f), f);
  }
  assert.ok(files.includes('bin/lc.mjs') && files.includes('skill/local-coder/SKILL.md') && files.includes('tools/sync-live.mjs'));
});

test('dry run changes nothing; stage keeps live data out, renders skills, generates user.json', async () => {
  const live = fakeLive(), st = path.join(os.tmpdir(), 'lcsync-st-' + Date.now());
  const before = r(path.join(live, 'bin', 'lc.mjs'));
  const d = await sync.stage({ live, staging: st, dry: true });
  assert.ok(d.dry && d.counts.add > 50 && d.counts.update >= 1 && d.user === 'add');
  assert.ok(!fs.existsSync(st));
  assert.equal(r(path.join(live, 'bin', 'lc.mjs')), before);

  const s = await sync.stage({ live, staging: st });
  assert.ok(s.liveOnly.includes('bin/live-only-tool.mjs') && s.liveOnly.includes('skill/local-coder/LIVE-NOTES.md') && s.liveOnly.includes('tools/sims/caretaker.ts'));
  assert.ok(!fs.existsSync(path.join(st, 'models')) && !fs.existsSync(path.join(st, 'secrets')), 'heavy/secret dirs are not copied into staging');
  assert.equal(r(path.join(st, 'FINDINGS.md')), 'live record\n');
  assert.equal(r(path.join(st, 'MODEL-EVAL.md')), 'live eval record\n');
  assert.notEqual(r(path.join(st, 'bin', 'lc.mjs')), before);
  assert.equal(r(path.join(st, 'bin', 'live-only-tool.mjs')), '// only live\n');
  const lead = r(path.join(st, 'skill', 'local-coder', 'LEAD.md'));
  assert.ok(!/\{\{\w+\}\}/.test(lead), 'no placeholders left');
  // (when this test runs inside an already rendered install, the skill "templates" have no placeholders left to render)
  const kitIsTemplate = /\{\{LC_HOME\}\}/.test(r(path.join(KIT, 'skill', 'local-coder', 'LEAD.md')) + r(path.join(KIT, 'skill', 'local-coder', 'SKILL.md')));
  if (kitIsTemplate) assert.ok(lead.includes(live.split(path.sep).join('/')), 'rendered with the live path');
  const user = JSON.parse(r(path.join(st, 'user.json')));
  assert.equal(user.server.ctx, 65536); assert.equal(user.power.serviceHours, ''); assert.equal(user.loop, 'v5');
  assert.equal(r(path.join(st, 'docs', 'history', 'README-pre-sync.md')), '# live readme with machine notes\n');
  assert.ok(fs.existsSync(path.join(st, 'state', 'node-path.txt')));
  assert.equal(r(path.join(live, 'bin', 'lc.mjs')), before, 'live untouched by staging');
  fs.rmSync(live, { recursive: true, force: true }); fs.rmSync(st, { recursive: true, force: true });
});

test('swap backs up, copies, keeps live-only data; rollback restores; stale staging is refused', async () => {
  const live = fakeLive(), st = path.join(os.tmpdir(), 'lcsync-st2-' + Date.now());
  const oldLc = r(path.join(live, 'bin', 'lc.mjs'));
  await sync.stage({ live, staging: st });
  const bk = path.join(live, 'state', 'backup-test');
  const dry = sync.swap({ live, staging: st, backup: bk, dry: true });
  assert.ok(dry.dry && !fs.existsSync(bk));
  const res = sync.swap({ live, staging: st, backup: bk });
  assert.ok(res.files > 50 && res.user && res.nodePath);
  assert.notEqual(r(path.join(live, 'bin', 'lc.mjs')), oldLc);
  assert.equal(r(path.join(live, 'bin', 'live-only-tool.mjs')), '// only live\n');
  assert.equal(r(path.join(live, 'models', 'x.gguf')), 'weights');
  assert.equal(r(path.join(live, 'secrets', 'api-key.txt')), 'secret');
  assert.ok(fs.existsSync(path.join(live, 'user.json')) && fs.existsSync(path.join(live, 'bin', 'gui.mjs')));
  assert.equal(r(path.join(bk, 'files', 'bin', 'lc.mjs')), oldLc);
  // a second swap of the same staging after live changed under it is refused
  w(path.join(live, 'bin', 'lc.mjs'), '// edited meanwhile\n');
  assert.throws(() => sync.swap({ live, staging: st, backup: bk + '2' }), /live changed after the staging copy/);
  // rollback
  w(path.join(live, 'bin', 'lc.mjs'), r(path.join(st, 'bin', 'lc.mjs')));
  const rb = sync.rollback({ live, backup: bk });
  assert.ok(rb.restore >= 1 && rb.remove > 50);
  assert.equal(r(path.join(live, 'bin', 'lc.mjs')), oldLc);
  assert.ok(!fs.existsSync(path.join(live, 'user.json')) && !fs.existsSync(path.join(live, 'bin', 'gui.mjs')));
  assert.equal(r(path.join(live, 'bin', 'live-only-tool.mjs')), '// only live\n');
  fs.rmSync(live, { recursive: true, force: true }); fs.rmSync(st, { recursive: true, force: true });
});

test('an existing live user.json is never overwritten', async () => {
  const live = fakeLive(), st = path.join(os.tmpdir(), 'lcsync-st3-' + Date.now());
  w(path.join(live, 'user.json'), '{"loop":"v4"}\n');
  const s = await sync.stage({ live, staging: st });
  assert.equal(s.user, 'keep');
  sync.swap({ live, staging: st, backup: path.join(live, 'state', 'b') });
  assert.equal(r(path.join(live, 'user.json')), '{"loop":"v4"}\n');
  fs.rmSync(live, { recursive: true, force: true }); fs.rmSync(st, { recursive: true, force: true });
});
