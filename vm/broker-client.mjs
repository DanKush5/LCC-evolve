// Client side of the lc VM broker (vm/broker/broker.mjs). lc runs as the normal user, which has NO Hyper-V
// rights; every VM operation goes through the broker over loopback HTTP. The endpoint file (port + per-start
// token) is written by the broker into a folder only this user and the broker account can read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const BROKER_ROOT = process.env.LC_VMBROKER_ROOT || 'C:/ProgramData/lc-vmbroker';
const NOT_INSTALLED = `the VM broker is not installed or not running (no ${BROKER_ROOT}/client/endpoint.json). One-time setup: run vm/broker/install-broker.ps1 in an elevated PowerShell, then reboot (see vm/README.md)`;

export function endpoint() {
  try { return JSON.parse(fs.readFileSync(path.join(BROKER_ROOT, 'client', 'endpoint.json'), 'utf8')); } catch { return null; }
}
export const installed = () => !!endpoint();

async function req(method, route, { json, body, timeoutMs = 3600e3, raw = false, query } = {}) {
  const ep = endpoint();
  if (!ep) return { ok: false, err: NOT_INSTALLED, notInstalled: true };
  const url = `http://127.0.0.1:${ep.port}${route}${query ? '?' + new URLSearchParams(query) : ''}`;
  let r;
  // `body` may be a function returning a fresh stream, so a request can be retried once when it hit a pooled
  // connection the broker had just closed (keep-alive race).
  for (let attempt = 0; ; attempt++) {
    try {
      const b = typeof body === 'function' ? body() : body;
      r = await fetch(url, { method, headers: { 'x-lc-token': ep.token, ...(json ? { 'content-type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : b, duplex: b ? 'half' : undefined, signal: AbortSignal.timeout(timeoutMs) });
      break;
    } catch (e) {
      const code = e.cause?.code || '';
      if (attempt === 0 && /UND_ERR_SOCKET|ECONNRESET|EPIPE/.test(code) && (typeof body === 'function' || !body)) { await new Promise(res => setTimeout(res, 300)); continue; }
      return { ok: false, err: `VM broker unreachable (${code || e.message}); it runs as the scheduled task "lc-vmbroker" (an administrator can restart it: Start-ScheduledTask lc-vmbroker)` };
    }
  }
  if (raw && r.ok) return { ok: true, res: r };
  let j; try { j = await r.json(); } catch { j = { ok: false, err: `HTTP ${r.status}` }; }
  return { ...j, ok: r.ok && j.ok !== false, status: r.status };
}

export async function status() {
  const r = await req('GET', '/status', { timeoutMs: 150e3 });
  if (!r.ok || r.error) return { error: r.error || r.err || 'status failed' };
  return r;
}
// PowerShell Direct sometimes fails to OPEN its session (guest busy, just booted). The command never ran then, so a
// retry is safe; anything else is returned as is.
const TRANSIENT = /Opening the remote session failed|remote session might have ended|State Broken|The virtual machine .* is not in a valid state/i;
async function retrying(fn, tries = 4) {
  let r;
  for (let i = 0; i < tries; i++) {
    r = await fn();
    if (r.ok || !TRANSIENT.test(`${r.err || ''} ${r.out || ''}`)) return r;
    await new Promise(res => setTimeout(res, 5000 * (i + 1)));
  }
  return r;
}
export const op = (o, timeoutMs = 3600e3) => retrying(() => req('POST', '/op', { json: o, timeoutMs }));
export const exec = (name, command, timeoutSec) => op({ op: 'exec', name, command, timeoutSec }, ((+timeoutSec || 600) + 120) * 1000);
export const base = iso => req('POST', '/base', { json: { iso: path.resolve(iso) }, timeoutMs: 60e3 });
export const baseLog = () => req('GET', '/base', { timeoutMs: 30e3 });
export const baseDelete = () => req('POST', '/base-delete', { timeoutMs: 300e3 });

// Copy a host file or folder into the VM: streams each file's bytes to the broker (never sends a host path).
const upload = (name, file, guest) => retrying(() => req('PUT', '/copyin', { query: { name, guest }, body: () => Readable.toWeb(fs.createReadStream(file)), timeoutMs: 1800e3 }));
const psq = s => `'${String(s).replace(/'/g, "''")}'`;
// `filter(file)` may exclude files of a folder (lc uses it to keep secrets and .git out of VMs).
// Folders travel as ONE zip (staged from the filtered files) and are unpacked in the guest: one broker round trip
// instead of one per file.
export async function copyIn(name, hostPath, guestPath, filter = () => true) {
  if (!fs.statSync(hostPath).isDirectory()) {
    const r = await upload(name, hostPath, guestPath);
    return r.ok ? { ok: true, out: `copied 1 file to ${guestPath}` } : { ok: false, err: `${path.basename(hostPath)}: ${r.err || 'failed'}` };
  }
  const files = walk(hostPath).filter(filter);
  const g = guestPath.replace(/[\\/]+$/, '');
  if (!files.length) { const r = await exec(name, `New-Item -ItemType Directory -Force ${psq(g)} | Out-Null`, 60); return r.ok ? { ok: true, out: `copied 0 files to ${g}` } : r; }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ci-'));
  try {
    for (const f of files) { const t = path.join(stage, 'p', path.relative(hostPath, f)); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(f, t); }
    const zip = path.join(stage, 'p.zip');
    const z = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path ${psq(path.join(stage, 'p') + '\\*')} -DestinationPath ${psq(zip)} -Force`], { encoding: 'utf8', windowsHide: true });
    if (z.status !== 0) return { ok: false, err: 'zip failed: ' + (z.stderr || '').slice(0, 300) };
    const r = await upload(name, zip, g + '.lcpkg.zip');
    if (!r.ok) return { ok: false, err: r.err || 'upload failed' };
    const x = await exec(name, `try { Expand-Archive -LiteralPath ${psq(g + '.lcpkg.zip')} -DestinationPath ${psq(g)} -Force -ErrorAction Stop; Remove-Item -LiteralPath ${psq(g + '.lcpkg.zip')} -Force -ErrorAction Stop; 'LC-UNPACKED' } catch { 'LC-UNPACK-FAILED: ' + $_ }`, 600);
    if (!x.ok || !/LC-UNPACKED/.test(x.out || '')) return { ok: false, err: 'unpack in VM failed: ' + (x.err || x.out || '').slice(0, 300) };
    return { ok: true, out: `copied ${files.length} file${files.length === 1 ? '' : 's'} to ${g}` };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
function walk(d) {
  const out = [];
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...walk(p)); else if (e.isFile()) out.push(p);
  }
  return out;
}
// Copy a guest file (or folder: zipped in the guest, unpacked here) to a host path.
export async function copyOut(name, guestPath, hostPath) {
  const r = await req('POST', '/copyout', { json: { name, guestPath }, raw: true, timeoutMs: 1800e3 });
  if (!r.ok) return r;
  const zip = r.res.headers.get('x-lc-kind') === 'zip';
  const target = zip ? hostPath + '.zip' : hostPath;
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  await pipeline(Readable.fromWeb(r.res.body), fs.createWriteStream(target));
  if (!zip) return { ok: true, out: `copied to ${hostPath}` };
  const x = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${target.replace(/'/g, "''")}' -DestinationPath '${path.resolve(hostPath).replace(/'/g, "''")}' -Force`], { encoding: 'utf8', windowsHide: true });
  fs.rmSync(target, { force: true });
  return x.status === 0 ? { ok: true, out: `copied folder to ${hostPath}` } : { ok: false, err: x.stderr || 'unzip failed' };
}
