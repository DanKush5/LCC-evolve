import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as arch from '../bin/chatarchive.mjs';

test('chat archive: layout, content, cap eviction by oldest repo', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lcarch-'));
  const cfg = { chatArchive: { dir: path.join(tmp, 'chats'), capGB: 50 } };
  const mk = (name) => {
    const root = path.join(tmp, name), w = path.join(root, '.lc', 'sess-1109', 'w1');
    fs.mkdirSync(w, { recursive: true });
    fs.writeFileSync(path.join(w, 't1.md'), 'brief');
    fs.writeFileSync(path.join(w, 't1.conv.json'), JSON.stringify([{ role: 'user', content: 'x'.repeat(5000) }, { role: 'assistant', content: 'done' }]));
    return { root, res: path.join(w, 't1.result.json') };
  };
  const a = mk('repoA'), b = mk('repoB');
  const fa = arch.archiveTask(tmp, cfg, a.res, { root: a.root, agent: 'lead-x', status: 'OK' });
  assert.ok(fa.endsWith(path.join('lead-x', 'sess-1109', 'w1', 't1.json.gz')));
  const rec = arch.readArchive(fa);
  assert.equal(rec.brief, 'brief'); assert.equal(rec.conv.length, 2); assert.equal(rec.result.status, 'OK');
  assert.match(arch.renderChat(rec), /--- assistant\ndone/);
  const old = Date.now() / 1000 - 3600; fs.utimesSync(fa, old, old);
  arch.archiveTask(tmp, cfg, b.res, { root: b.root, status: 'OK' });
  const deleted = arch.maybeEnforceCap(cfg.chatArchive.dir, { chatArchive: { capGB: 1e-7 } }, true); // ~107 bytes cap
  assert.equal(deleted[0], arch.repoKey(a.root));
  assert.equal(arch.archiveTask(tmp, cfg, path.join(tmp, 'elsewhere.result.json'), { root: a.root }), null);
  fs.rmSync(tmp, { recursive: true, force: true });
});
