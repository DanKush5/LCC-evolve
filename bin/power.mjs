// Idle watcher: keeps Windows awake while anything is working, stops the local model after it has been unused for a
// while, and puts the machine to sleep once nothing at all is going on (no lc tasks, no Claude chat activity, no
// shell running under a Claude session, no VM running, no user input, quiet CPU and GPU). Pure decision logic + a small
// persistent PowerShell helper for the Windows APIs; lc.mjs runs the loop (`lc watch`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

export const POWER_DEFAULTS = {
  serverIdleMin: 30,       // stop llama-server after this long with no lc task
  sleepWhenIdle: true,     // put the PC to sleep when everything has been idle this long:
  sleepIdleMin: 30,
  keepAwakeWhileWorking: true, // hold a Windows power request while tasks / chats / Claude shells are active
  cpuBusyPct: 25,          // whole-machine CPU above this counts as "something is loading"
  gpuBusyPct: 15,          // GPU utilization (nvidia-smi) above this too: e.g. a model server lc did not start
  tickSec: 60,
  ignoreShellPattern: 'mcp|npx|uvx', // long-lived helpers under claude.exe that are not work (MCP servers)
};
export const powerOpts = cfg => ({ ...POWER_DEFAULTS, ...(cfg?.power || {}), sleepIdleMin: Math.max(30, cfg?.power?.sleepIdleMin ?? POWER_DEFAULTS.sleepIdleMin) });

const mins = (now, t) => (t ? (now - t) / 60000 : Infinity);

// s: { now, serverUp, tasks, lastTaskAt, lastChatAt, claudeShells, lastCpuBusyAt, lastGpuBusyAt, userIdleMin, vmsRunning, lcVmsRunning, leasedVms }
// vmsRunning may be null (not queried yet); sleep needs it known. Other programs (games, browsers, Discord, Task
// Manager) only count through CPU or GPU load: idle ones, even ones holding a Windows keep-awake request, do not block
// sleep. lastGpuBusyAt is absent/null when no NVIDIA GPU can be read; that never blocks sleep.
export function decide(s, o) {
  const taskIdle = s.tasks > 0 ? 0 : mins(s.now, s.lastTaskAt);
  const chatIdle = mins(s.now, s.lastChatAt);
  const cpuQuiet = mins(s.now, s.lastCpuBusyAt);
  const gpuQuiet = mins(s.now, s.lastGpuBusyAt);
  const working = s.tasks > 0 || chatIdle < o.sleepIdleMin || s.claudeShells > 0;
  const uh = s.usageHold || null; // Claude usage-cap wait (usage.mjs activeHold): keep the PC awake, never sleep
  const out = { holdAwake: (o.keepAwakeWhileWorking && working) || !!uh, stopServer: false, stopLcVms: false, wantVmInfo: false, sleep: false, why: [] };
  if (s.serverUp && taskIdle >= o.serverIdleMin) { out.stopServer = true; out.why.push(`no lc task for ${Math.round(taskIdle)} min`); }
  // lc VMs are stopped (not destroyed) once neither tasks nor chats have touched anything for the idle window.
  const quietEnough = taskIdle >= o.serverIdleMin && !working;
  if (quietEnough) out.wantVmInfo = true;
  // A VM that holds an active lease belongs to a running lead: never stop it under that lead (2026-11-26).
  if (quietEnough && s.lcVmsRunning > 0 && !(s.leasedVms > 0)) out.stopLcVms = true;
  if (quietEnough && s.lcVmsRunning > 0 && s.leasedVms > 0) out.why.push(`${s.leasedVms} lc VM lease(s) active: VMs kept running`);
  const blockers = [];
  if (uh) blockers.push(`Claude usage hold (${uh.source}) until ${new Date(uh.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${uh.note ? `: ${uh.note}` : ''}`);
  if (!o.sleepWhenIdle) blockers.push('sleepWhenIdle off');
  if (s.serverUp && !out.stopServer) blockers.push('local model in use');
  if (taskIdle < o.sleepIdleMin && !s.tasks) blockers.push(`LC work active ${Math.round(taskIdle)} min ago`);
  if (s.tasks > 0) blockers.push(`${s.tasks} lc task(s)`);
  if (chatIdle < o.sleepIdleMin) blockers.push(`Claude chat active ${Math.round(chatIdle)} min ago`);
  if (s.claudeShells > 0) blockers.push(`${s.claudeShells} shell(s) running under Claude`);
  if (cpuQuiet < o.sleepIdleMin) blockers.push(`CPU busy ${Math.round(cpuQuiet)} min ago`);
  if (gpuQuiet < o.sleepIdleMin) blockers.push(`GPU busy ${Math.round(gpuQuiet)} min ago`);
  if (!(s.userIdleMin >= o.sleepIdleMin)) blockers.push(`user input ${Math.round(s.userIdleMin ?? 0)} min ago`);
  if (s.vmsRunning == null) blockers.push('VMs not checked yet');
  else if (s.vmsRunning - (out.stopLcVms ? s.lcVmsRunning : 0) > 0) blockers.push(`${s.vmsRunning} VM(s) running`);
  out.sleep = blockers.length === 0;
  out.blockers = blockers;
  if (!blockers.filter(b => b !== 'VMs not checked yet').length) out.wantVmInfo = true;
  return out;
}

// Newest write to any Claude Code transcript (main chats and subagents): a chat that is thinking, running tools or
// being typed into writes here; an open but idle chat does not. Bounded scan: projects/*/*.jsonl and */*/subagents.
export function lastChatActivity(dirs = [path.join(os.homedir(), '.claude', 'projects')]) {
  let newest = 0;
  const stat = f => { try { const t = fs.statSync(f).mtimeMs; if (t > newest) newest = t; } catch {} };
  for (const root of dirs) {
    let projects = [];
    try { projects = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { continue; }
    for (const p of projects) {
      const pd = path.join(root, p.name);
      let entries = [];
      try { entries = fs.readdirSync(pd, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.jsonl')) stat(path.join(pd, e.name));
        else if (e.isDirectory()) {
          const sub = path.join(pd, e.name, 'subagents');
          try { for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) stat(path.join(sub, f)); } catch {}
        }
      }
    }
  }
  return newest || null;
}

// Highest GPU utilization % over `samples` quick nvidia-smi reads (max across GPUs), or null when nvidia-smi is
// missing or fails (no NVIDIA GPU: the GPU check is then skipped, never blocking sleep).
export function gpuPercent({ samples = 3, gapMs = 1000, run = defaultNvidiaSmi } = {}) {
  return (async () => {
    let best = null;
    for (let i = 0; i < samples; i++) {
      if (i) await new Promise(r => setTimeout(r, gapMs));
      const out = await run();
      if (out == null) return best;
      const values = String(out).split(/\r?\n/).map(x => parseFloat(x)).filter(Number.isFinite);
      if (!values.length) return best;
      best = Math.max(best ?? 0, ...values);
    }
    return best;
  })();
}

function defaultNvidiaSmi() {
  return new Promise(resolve => {
    execFile('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 10000, windowsHide: true },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

// Whole-machine CPU % since the previous call (os.cpus deltas; free, no process spawn).
export function cpuSampler() {
  const snap = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); return { idle: a.idle + c.times.idle, total: a.total + t }; }, { idle: 0, total: 0 });
  let prev = snap();
  return () => { const cur = snap(); const d = cur.total - prev.total; const pct = d > 0 ? 100 * (1 - (cur.idle - prev.idle) / d) : 0; prev = cur; return pct; };
}

// Persistent helper (one PowerShell process, compiled once). Line protocol on stdin/stdout. It holds the power
// request on its own thread, so killing or orphaning it releases the request (stdin closes -> it exits).
export const HELPER_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace LcPower -Name Native -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);
[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
[DllImport("powrprof.dll")] static extern uint CallNtPowerInformation(int level, IntPtr inBuf, uint inLen, out uint outBuf, uint outLen);
public static uint IdleMs() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return unchecked((uint)Environment.TickCount - i.dwTime); }
public static void Hold() { SetThreadExecutionState(0x80000001u); }
public static void Release() { SetThreadExecutionState(0x80000000u); }
public static uint SysState() { uint s; CallNtPowerInformation(16, IntPtr.Zero, 0, out s, 4); return s; }
'@
function Out1($s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    switch ($line) {
      'hold'    { [LcPower.Native]::Hold(); Out1 'ok' }
      'release' { [LcPower.Native]::Release(); Out1 'ok' }
      'idle'    { Out1 ([LcPower.Native]::IdleMs()) }
      'state'   { Out1 ([LcPower.Native]::SysState()) }
      'shells'  {
        $all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine)
        $cl = @($all | Where-Object { $_.Name -like 'claude*.exe' } | ForEach-Object { $_.ProcessId })
        $kids = @($all | Where-Object { $cl -contains $_.ParentProcessId -and $_.Name -match '^(cmd|bash|sh|powershell|pwsh|node|python|wsl)\\.exe$' } |
          ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name; cmd = "$($_.CommandLine)" } })
        Out1 (ConvertTo-Json -Compress -InputObject @{ claude = $cl.Count; kids = $kids })
      }
      'vms'     {
        # This user has no Hyper-V rights (VMs are managed by the lc VM broker), so count running VMs by their
        # worker processes (one vmwp.exe per running VM); lc.mjs asks the broker which of them are lc VMs.
        $v = @(Get-Process vmwp -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ name = "vm-worker-$($_.Id)"; state = 'Running'; lc = $false } })
        Out1 (ConvertTo-Json -Compress -InputObject @{ vms = $v })
      }
      default   { Out1 'unknown' }
    }
  } catch { Out1 ('error ' + $_.Exception.Message) }
}
`;

// One-shot sleep, run detached after the watcher has closed everything and exited its own helper: sleep (S3), not
// hibernate. It waits 30 s first: the watcher is gone, and the GPU driver has fully released the model's memory
// (CUDA teardown) before the hardware powers down. Any keyboard/mouse input during the wait cancels the sleep.
export const SLEEP_PS = `Start-Sleep -Seconds 30
Add-Type -Namespace LcPower -Name Sleep -MemberDefinition @'
[DllImport("powrprof.dll")] public static extern bool SetSuspendState(bool hibernate, bool force, bool disableWakeEvent);
[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
public static uint IdleMs() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return unchecked((uint)Environment.TickCount - i.dwTime); }
'@
if ([LcPower.Sleep]::IdleMs() -lt 29000) { 'cancelled: keyboard/mouse input during the 30 s wait'; exit 0 }
[void][LcPower.Sleep]::SetSuspendState($false, $false, $false)
'slept and woke'`;

// A detached PowerShell gets no console and dies at once, so a detached node process runs it instead. It logs when
// the sleep call returns (= after wake) so the log shows the whole cycle.
export function sleepRelayJs(logPath) {
  return `const r = require('child_process').spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ${JSON.stringify(SLEEP_PS)}], { encoding: 'utf8', windowsHide: true });
require('fs').appendFileSync(${JSON.stringify(logPath)}, new Date().toISOString() + ' sleep one-shot: ' + ((r.stdout || '').trim() || 'no output') + ' (exit ' + r.status + (r.stderr ? ', ' + r.stderr.trim().slice(0, 200) : '') + ')\\n');`;
}

export function startHelper() {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', HELPER_PS], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let buf = '';
  const waiters = [];
  child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); const w = waiters.shift(); if (w) w(l); } });
  const ask = (cmd, timeoutMs = 60000) => new Promise(resolve => {
    const t = setTimeout(() => { const i = waiters.indexOf(done); if (i >= 0) waiters.splice(i, 1); resolve(null); }, timeoutMs);
    const done = l => { clearTimeout(t); resolve(l); };
    waiters.push(done);
    child.stdin.write(cmd + '\n');
  });
  return { child, ask, close: () => { try { child.stdin.end(); child.kill(); } catch {} } };
}

// Shells under claude.exe that are real work (running tool calls, background shells), not long-lived MCP servers.
export function workingShells(json, ignorePattern) {
  let j; try { j = JSON.parse(json); } catch { return null; }
  const re = ignorePattern ? new RegExp(ignorePattern, 'i') : null;
  // Claude Code's own tool shells (Bash tool: shell-snapshots; PowerShell tool: chcp 65001) always count; the ignore
  // pattern only filters other children (their command text could contain anything, e.g. a script mentioning npx).
  const tool = /shell-snapshots|chcp\.com"?\s+65001/i;
  return [].concat(j.kids || []).filter(Boolean).filter(k => tool.test(k.cmd || '') || !(re && re.test(k.cmd || '')));
}
