// Five-second observations, independent of browser or LAN refresh frequency.
import os from 'node:os';
import { spawn } from 'node:child_process';

export const SAMPLE_MS = 5000;
export const WINDOW_MS = 300000;
const VIEW_TTL = 90000;
const keys = ['cpuPct', 'ramGiB', 'gpuPct', 'vramGiB'];

function cpuTicks() {
  const cpus = os.cpus();
  return cpus.reduce((sum, cpu) => ({
    total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0),
    idle: sum.idle + cpu.times.idle, cores: cpus.length,
  }), { total: 0, idle: 0, cores: cpus.length });
}

export function cpuPercent(before, after) {
  if (!before || before.cores !== after.cores) return null;
  const total = after.total - before.total, idle = after.idle - before.idle;
  return total > 0 && idle >= 0 && idle <= total ? 100 * (1 - idle / total) : null;
}

export function gpuSample(csv) {
  const rows = String(csv).trim().split(/\r?\n/).map(line => line.split(',').map(s => {
    const field = s.trim();
    return /^\d+(?:\.\d+)?$/.test(field) ? Number(field) : null;
  }));
  const util = rows.map(r => r[0]), memory = rows.map(r => r[1]);
  return {
    gpuPct: util.every(n => Number.isFinite(n) && n <= 100) ? Math.max(...util) : null,
    vramGiB: memory.every(Number.isFinite) ? memory.reduce((a, b) => a + b, 0) / 1024 : null,
  };
}

// End a batch at the next repeated device index. Partial lines can span stdout chunks.
export function gpuLines(emit, now = Date.now) {
  const rows = new Map();
  let since, carry = '';
  return chunk => {
    carry += chunk;
    const lines = carry.split(/\r?\n/);
    carry = lines.pop();
    if (carry.length > 4096) carry = '';
    for (const line of lines) {
      const match = /^(\d+)\s*,\s*([^,]+),\s*([^,]+)$/.exec(line.trim());
      if (!match) continue;
      const at = now();
      if (rows.has(match[1]) || at - since > 2 * SAMPLE_MS || at < since) {
        if (at >= since && at - since <= 2 * SAMPLE_MS) emit({ at: since, ...gpuSample([...rows.values()].join('\n')) });
        rows.clear();
      }
      if (!rows.size) since = at;
      rows.set(match[1], match[2] + ',' + match[3]);
    }
  };
}

// Windows exposes the same GPU engine and memory counters for AMD, Intel and NVIDIA.
// Aggregate process counters for each physical engine before taking the busiest engine.
const windowsGpuCounters = `
$ErrorActionPreference='Stop'
while ($true) {
  $engines = @{}
  foreach ($row in (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine)) {
    $engine = $row.Name -replace '^pid_\\d+_', ''
    $engines[$engine] += [double]$row.UtilizationPercentage
  }
  $mem = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory)
  $util = if ($engines.Count) { [Math]::Min(100,($engines.Values | Measure-Object -Maximum).Maximum) } else { 'N/A' }
  $mb = if ($mem.Count) { [Math]::Round(($mem | Measure-Object DedicatedUsage -Sum).Sum / 1MB) } else { 'N/A' }
  [Console]::WriteLine("0,$util,$mb")
  Start-Sleep -Seconds 5
}`;

function gpuStream(emit, ended) {
  let stopped = false, child;
  function start(cmd,args,fallback) {
    child = spawn(cmd,args,{stdio:['ignore','pipe','ignore'],windowsHide:true});
    child.stdout.setEncoding('utf8').on('data',gpuLines(emit));
    child.on('error',()=>{});
    child.once('close',()=>{
      if (!stopped && fallback && process.platform==='win32') {
        start('powershell.exe',['-NoProfile','-NonInteractive','-Command',windowsGpuCounters],false);
      } else ended();
    });
  }
  start('nvidia-smi',['--query-gpu=index,utilization.gpu,memory.used','--format=csv,noheader,nounits','--loop=5'],true);
  return ()=>{stopped=true;child.kill();};
}

export function windowStats(samples) {
  return Object.fromEntries(keys.map(key => {
    const values = samples.map(s => s[key]).filter(Number.isFinite);
    const mean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    return [key, { mean, count: values.length }];
  }));
}

export function createHostSampler({ now = Date.now, ticks = cpuTicks, ram = () => (os.totalmem() - os.freemem()) / 1024 ** 3,
  startGpu = gpuStream, schedule = setInterval, cancel = clearInterval } = {}) {
  let samples = [], last, timer, stopGpu, retryAt = 0, expires = 0, session = 0;
  const retain = at => { samples = samples.filter(s => s.at > at - WINDOW_MS && s.at <= at); };
  function stop() {
    session++;
    if (timer) cancel(timer);
    timer = null;
    if (stopGpu) stopGpu();
    stopGpu = null;
    last = null;
  }
  function sample() {
    const at = now();
    if (at >= expires) { stop(); return; }
    retain(at);
    const current = ticks();
    const continuous = last && at > last.at && at - last.at <= 2 * SAMPLE_MS;
    samples.push({ at, ramGiB: ram(), cpuPct: cpuPercent(continuous ? last.ticks : null, current) });
    last = { at, ticks: current };
    if (!stopGpu && at >= retryAt) {
      const id = session;
      stopGpu = startGpu(row => { if (id === session) samples.push(row); }, () => {
        if (id === session) { stopGpu = null; retryAt = now() + WINDOW_MS; }
      });
    }
  }
  function read() {
    const at = now();
    if (timer && (at >= expires || at < last.at)) stop();
    expires = at + VIEW_TTL;
    if (!timer) {
      sample();
      timer = schedule(sample, SAMPLE_MS);
      timer.unref?.();
    }
    retain(at);
    const host = samples.filter(s => Number.isFinite(s.ramGiB));
    return { at, sampleMs: SAMPLE_MS, windowMs: WINDOW_MS, sampleCount: host.length,
      sampledSince: host[0]?.at ?? null, averages: windowStats(samples) };
  }
  return { read, stop };
}
