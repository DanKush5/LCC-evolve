// Windows: every child process lc starts (git, powershell, taskkill, npm checks, claude -p, ...) gets windowsHide: true
// unless a call explicitly passes windowsHide: false. Without it each spawn flashes a console window that steals focus
// from whatever the owner is typing. Imported first by bin/lc.mjs; patches node:child_process once per process and
// syncs the ESM named exports so `import { spawnSync } from 'node:child_process'` in any module sees the patched version.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const isOpts = x => x && typeof x === 'object' && !Array.isArray(x);
export function withHidden(name, args) {
  const a = [...args];
  const optAt = (name === 'exec' || name === 'execSync') ? 1 : (Array.isArray(a[1]) ? 2 : 1);
  if (isOpts(a[optAt])) { if (a[optAt].windowsHide === undefined) a[optAt] = { ...a[optAt], windowsHide: true }; }
  else if (typeof a[optAt] === 'function' || a[optAt] === undefined || a[optAt] === null) {
    if (optAt === 2 && a[1] === undefined) a[1] = [];
    a.splice(optAt, a[optAt] === undefined || a[optAt] === null ? 1 : 0, { windowsHide: true });
  }
  return a;
}

if (process.platform === 'win32' && !cp.__lcWindowsHidden) {
  for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const orig = cp[k];
    if (typeof orig !== 'function') continue;
    cp[k] = function (...args) { return orig.apply(this, withHidden(k, args)); };
  }
  cp.__lcWindowsHidden = true;
  syncBuiltinESMExports();
}

// Every child lc starts can find the node that runs lc: checks like `node check.mjs` / `npm run typecheck` and lead
// commands call `node` by name, and node is often not on the user PATH (e.g. a conda env), which made
// e2e tests and fleet jobs fail with "node missing". Prepend lc's own node directory once per process.
import path from 'node:path';
export function withNodeOnPath(envPath, execPath = process.execPath, sep = path.delimiter) {
  const dir = path.dirname(execPath);
  const parts = String(envPath || '').split(sep).filter(Boolean);
  const norm = p => path.resolve(p).toLowerCase(); // resolve drops trailing separators
  return parts.some(p => norm(p) === norm(dir)) ? String(envPath || '') : [dir, ...parts].join(sep);
}
process.env.PATH = withNodeOnPath(process.env.PATH);
