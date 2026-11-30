#!/usr/bin/env node
// Optional: install a trimmed, pinned copy of the Ponytail plugin (github.com/DietrichGebert/ponytail, MIT)
// for Claude Code. Reads like a recipe on purpose: see skill/local-coder/ref/PLUGINS.md for what it does and why.
//   node tools/install-ponytail.mjs [--dir <marketplace dir>] [--yes]
// Without --yes it only builds the trimmed copy and prints what it WOULD register. Never edits settings.json.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PIN = 'ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10'; // reviewed commit; bump only after re-reading the hooks
const REPO = 'https://github.com/DietrichGebert/ponytail.git';
const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const yes = args.includes('--yes');
const mkt = resolve(opt('--dir') || join(homedir(), '.claude', 'lc-plugins', 'marketplace'));
const dest = join(mkt, 'ponytail');

const run = (cmd, a, cwd) => {
  const q = x => (process.platform === 'win32' && /[ 	]/.test(x) ? `"${x}"` : x); // shell:true concatenates args
  const r = spawnSync(cmd, a.map(q), { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.status !== 0) { console.error(`${cmd} ${a.join(' ')} failed:\n${r.stderr || r.stdout}`); process.exit(1); }
  return r.stdout;
};

const tmp = mkdtempSync(join(tmpdir(), 'ponytail-'));
try {
  run('git', ['clone', '--quiet', REPO, join(tmp, 'src')]);
  run('git', ['checkout', '--quiet', PIN], join(tmp, 'src'));
  const src = join(tmp, 'src');
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(join(dest, '.claude-plugin'), { recursive: true });
  // hooks only (no band/ledger/webhook module, no non-Claude hosts), all six skills
  mkdirSync(join(dest, 'hooks'), { recursive: true });
  for (const f of ['claude-codex-hooks.json', 'ponytail-activate.js', 'ponytail-config.js', 'ponytail-instructions.js',
    'ponytail-mode-tracker.js', 'ponytail-runtime.js', 'ponytail-subagent.js', 'ponytail-statusline.sh', 'ponytail-statusline.ps1'])
    cpSync(join(src, 'hooks', f), join(dest, 'hooks', f));
  for (const s of ['ponytail', 'ponytail-review', 'ponytail-audit', 'ponytail-debt', 'ponytail-gain', 'ponytail-help'])
    cpSync(join(src, 'skills', s), join(dest, 'skills', s), { recursive: true });
  cpSync(join(src, 'LICENSE'), join(dest, 'LICENSE'));
  writeFileSync(join(dest, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'ponytail', version: `5.3.3-lc-${PIN.slice(0, 7)}`,
    description: `Ponytail @ ${PIN.slice(0, 7)} trimmed for local-coder: 6 skills + hooks, no band/ledger/webhook module.`,
    author: { name: 'Dietrich Gebert', url: 'https://github.com/DietrichGebert' }, hooks: ['./hooks/claude-codex-hooks.json'],
  }, null, 2));
  mkdirSync(join(mkt, '.claude-plugin'), { recursive: true });
  writeFileSync(join(mkt, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'lc-local', description: 'Reviewed, trimmed third-party plugins', owner: { name: 'local' },
    plugins: [{ name: 'ponytail', description: 'Lean-code rules + over-build review (trimmed copy).', source: './ponytail', category: 'productivity' }],
  }, null, 2));
} finally { rmSync(tmp, { recursive: true, force: true }); }

console.log(`Built trimmed copy at ${dest}`);
if (yes) {
  run('claude', ['plugin', 'marketplace', 'add', mkt]);
  run('claude', ['plugin', 'install', 'ponytail@lc-local']);
  console.log('Installed ponytail@lc-local (user scope). Restart Claude Code or /reload-plugins.');
} else {
  console.log(`Not registered yet. Re-run with --yes, or: claude plugin marketplace add "${mkt}" && claude plugin install ponytail@lc-local`);
}
console.log(`\nRecommended env (add to the "env" block of ~/.claude/settings.json yourself; nothing was edited):
  "PONYTAIL_SUBAGENT_MATCHER": "section-lead",
  "PONYTAIL_QUIET_STARTUP": "1",
  "PONYTAIL_HIDE_STATUS": "1"`);
