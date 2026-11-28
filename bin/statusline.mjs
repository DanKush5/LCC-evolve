// Claude Code status-line command (see lc usage). Reads the status JSON on stdin, records the rate-limit gauge in
// state/claude-usage.json (atomic) and prints a short status. Never fails: a status line must always answer.
// Optional: `node statusline.mjs --chain "<command>"` prepends the output of an existing status-line command.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { extractUsage, writeAtomic, usageFiles, gauge, fmtClock } from './usage.mjs';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let raw = ''; try { raw = fs.readFileSync(0, 'utf8'); } catch {}
let j = null; try { j = JSON.parse(raw); } catch {}
let out = '';
const ci = process.argv.indexOf('--chain');
if (ci > 0 && process.argv[ci + 1]) { try { out = (spawnSync(process.argv[ci + 1], { input: raw, shell: true, encoding: 'utf8', timeout: 4000 }).stdout || '').trim(); } catch {} }
try {
  const rec = extractUsage(j);
  if (rec) writeAtomic(process.env.LC_USAGE_STATE || usageFiles(HOME).state, JSON.stringify(rec));
  const g = gauge(rec, undefined);
  if (rec) {
    const mine = `5h:${g.five ? Math.round(g.five.pct) + '%' : '-'}${g.five && g.five.resetsAt ? '@' + fmtClock(g.five.resetsAt) : ''} 7d:${g.seven ? Math.round(g.seven.pct) + '%' : '-'}`;
    out = out ? `${out} | ${mine}` : mine;
  }
} catch {}
process.stdout.write(out);
