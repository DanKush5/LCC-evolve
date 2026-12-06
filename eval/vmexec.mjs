// VM executor for the harness-mode eval: the local model's code runs INSIDE a leased lc test VM (no network, no GPU, no host
// access), never on the host. Lifecycle (create / lease / stop) is done by a Claude agent through `lc vm ...`; this module only
// uses the broker's exec on VMs that already exist and carry node at C:\lc\node\node.exe (copied in once, then `lc vm snapshot`).
// Same sandbox interface as eval/harness.mjs makeSandbox: { runs, log, write(files), async exec(cmd), async done() }.
// Per-call timings are collected in `stats` so arm wall time can be explained (broker exec ~2 s, reset ~4.5 s on this machine).
import * as B from '../vm/broker-client.mjs';

export const GUEST_NODE = 'C:\\lc\\node\\node.exe';
export const stats = { execN: 0, execMs: 0, resetN: 0, resetMs: 0 };
let seq = 0;
const psq = s => `'${String(s).replace(/'/g, "''")}'`;

export async function vmReset(name) {
  const t = Date.now(); const r = await B.op({ op: 'reset', name }, 300e3); stats.resetN++; stats.resetMs += Date.now() - t;
  if (!r.ok) throw new Error('vm reset failed: ' + (r.err || r.out));
  return r;
}
export async function vmReady(name) {
  const r = await B.exec(name, `Test-Path ${psq(GUEST_NODE)}`, 60);
  return r.ok && /True/.test(r.out || '');
}

// One sandbox = one folder C:\lc\run\<id> in the VM. Files are sent (base64, only when changed) inside the same exec that runs node.
export function vmSandbox(name, seed = {}) {
  const id = `${Date.now().toString(36)}-${++seq}`, dir = `C:\\lc\\run\\${id}`;
  const sent = new Map(), pending = { 'package.json': '{"type":"module"}' };
  const sb = { dir, runs: 0, log: [], vmMs: 0, vmN: 0,
    write(files) { for (const [n, c] of Object.entries(files)) if (!/\.\.|^[\\/]|:/.test(n)) pending[n] = String(c); },
    async exec(cmd) {
      sb.runs++;
      const m = /^node\s+([\w.\/-]+)((?:\s+[\w.=\/-]+)*)$/.exec(cmd);
      if (!m) { const o = '[sandbox] only "node <file>" can be run'; sb.log.push({ cmd, out: o }); return o; }
      if (!(m[1] in pending) && !sent.has(m[1])) { const o = '[sandbox] no such file: ' + m[1]; sb.log.push({ cmd, out: o }); return o; }
      const writes = [];
      for (const [n, c] of Object.entries(pending)) { if (sent.get(n) === c) continue; sent.set(n, c); writes.push(`$p = Join-Path $d ${psq(n.replace(/\//g, '\\'))}; New-Item -ItemType Directory -Force (Split-Path $p) | Out-Null; [IO.File]::WriteAllBytes($p, [Convert]::FromBase64String(${psq(Buffer.from(c, 'utf8').toString('base64'))}))`); }
      const args = [m[1], ...m[2].trim().split(/\s+/).filter(Boolean)].map(psq).join(',');
      const script = [
        `$ErrorActionPreference = 'Stop'; $d = ${psq(dir)}; New-Item -ItemType Directory -Force $d | Out-Null`,
        ...writes,
        `$o = Join-Path $d '__out.txt'; $e = Join-Path $d '__err.txt'`,
        `$pr = Start-Process -FilePath ${psq(GUEST_NODE)} -ArgumentList @('--max-old-space-size=256',${args}) -WorkingDirectory $d -NoNewWindow -PassThru -RedirectStandardOutput $o -RedirectStandardError $e`,
        `$null = $pr.Handle`,
        `if (-not $pr.WaitForExit(15000)) { Stop-Process -Id $pr.Id -Force; $to = 1 } else { $to = 0 }`,
        `function T($f) { if (Test-Path $f) { $t = [IO.File]::ReadAllText($f); if ($t.Length -gt 4000) { $t.Substring(0, 2000) + "\`n[...]\`n" + $t.Substring($t.Length - 1500) } else { $t } } }`,
        `"@@EXIT@@" + $(if ($to) { 'timeout' } else { $pr.ExitCode }); T $o; T $e`,
      ].join('\n');
      const t = Date.now(); const r = await B.exec(name, script, 60); stats.execN++; stats.execMs += Date.now() - t; sb.vmMs += Date.now() - t; sb.vmN++;
      let out;
      if (!r.ok) out = '[sandbox error] ' + String(r.err || r.out).slice(0, 400);
      else { const x = /@@EXIT@@(\S*)\r?\n?([\s\S]*?)(?:\r?\n)?__EXIT__=.*$/.exec(r.out || ''); out = x ? `[exit ${x[1]}]\n${x[2].trim()}` : '[sandbox error] ' + String(r.out).slice(0, 400); }
      sb.log.push({ cmd, out }); return out;
    },
    async done() {} }; // the whole VM is reset between tasks
  sb.write(seed); return sb;
}
