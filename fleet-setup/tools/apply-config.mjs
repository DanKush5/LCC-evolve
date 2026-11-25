// Merge a settings snippet (snippets/*.json) into local-coder's config.json, with a backup.
// Usage:  node apply-config.mjs <snippet.json> [path\to\config.json]
// Default config path: %USERPROFILE%\local-coder\config.json
// Objects are merged key by key; lists and plain values in the snippet replace what was there.
// Refuses to run while the snippet still contains a <placeholder>.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [snipPath, cfgArg] = process.argv.slice(2);
if (!snipPath) { console.log('usage: node apply-config.mjs <snippet.json> [config.json]'); process.exit(1); }
const cfgPath = path.resolve(cfgArg || path.join(os.homedir(), 'local-coder', 'config.json'));
const raw = fs.readFileSync(snipPath, 'utf8');
let snip;
try { snip = JSON.parse(raw); } catch (e) { console.log(`STOP: ${snipPath} is not valid JSON (${e.message}). Check for a missing comma or quote near the place it names.`); process.exit(1); }
delete snip.$comment; // the explanation line may mention placeholders; only the settings must be filled in
const left = [...new Set(JSON.stringify(snip).match(/<[^<>"]{1,60}>/g) || [])];
if (left.length) { console.log(`STOP: fill in these placeholders in ${snipPath} first: ${left.join(', ')}`); process.exit(1); }
if (!fs.existsSync(cfgPath)) { console.log(`STOP: no config.json at ${cfgPath} (is local-coder installed there?)`); process.exit(1); }
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const merge = (a, b) => {
  for (const [k, v] of Object.entries(b)) {
    if (k === '$comment') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) merge(a[k], v);
    else a[k] = v;
  }
  return a;
};
const backup = `${cfgPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
fs.copyFileSync(cfgPath, backup);
fs.writeFileSync(cfgPath, JSON.stringify(merge(cfg, snip), null, 4) + '\n');
console.log(`updated ${cfgPath}\n  changed sections: ${Object.keys(snip).join(', ')}\n  backup: ${backup}\n  undo: copy the backup back over config.json`);
