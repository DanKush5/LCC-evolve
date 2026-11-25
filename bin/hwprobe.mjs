// hwprobe.mjs - hardware probe for lc-kit
// Exports: probeHardware, parseNvidiaCsv, readGgufMeta, kvBytesPerToken
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HOME, paths } from './config.mjs';
import { readGgufMeta, kvBytesPerToken } from './gguf.mjs';

/**
 * Parse nvidia-smi CSV output into GPU objects.
 * Returns the largest GPU by vramMB, or null.
 * "[N/A]" fields are converted to null.
 */
export function parseNvidiaCsv(text) {
  if (!text || typeof text !== 'string') return null;
  
  const lines = text.trim().split('\n').filter(line => line.trim());
  if (lines.length === 0) return null;
  
  const gpus = [];
  for (const line of lines) {
    const parts = line.split(',').map(p => p.trim());
    if (parts.length < 5) continue;
    
    const gpu = {
      vendor: 'nvidia',
      name: parts[0] || null,
      vramMB: parts[1] === '[N/A]' ? null : (parseInt(parts[1], 10) || null),
      freeMB: parts[2] === '[N/A]' ? null : (parseInt(parts[2], 10) || null),
      driver: parts[3] === '[N/A]' ? null : parts[3] || null,
      powerLimitW: parts[4] === '[N/A]' ? null : (parseInt(parts[4], 10) || null),
    };
    gpus.push(gpu);
  }
  
  if (gpus.length === 0) return null;
  // Return the GPU with largest vramMB (non-null)
  return gpus.reduce((best, gpu) => {
    if (!best.vramMB && !gpu.vramMB) return best;
    if (!best.vramMB && gpu.vramMB) return gpu;
    if (best.vramMB && gpu.vramMB && gpu.vramMB > best.vramMB) return gpu;
    return best;
  });
}

/**
 * Probe hardware with cache support.
 * @param {{ refresh?: boolean, home?: string, exec?: (cmd, args) => string|null }} opts
 * @returns {{ gpu: {vendor: 'nvidia', name, vramMB, freeMB, driver, powerLimitW}|null, ramMB, freeRamMB, cpu: {name, cores, threads}, os, probedAt }}
 */
export function probeHardware(opts = {}) {
  const { refresh = false, home = HOME, exec } = opts;
  const cacheFile = paths(home).hwCache;
  const CACHE_TTL = 60 * 60 * 1000; // 1 hour in ms
  
  // Try to load cached result
  if (!refresh && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const probedAt = cached.probedAt;
      if (probedAt && (Date.now() - probedAt) < CACHE_TTL) {
        return cached;
      }
    } catch (e) {
      // Ignore cache errors
    }
  }
  
  // Probe hardware
  const result = {
    gpu: null,
    ramMB: 0,
    freeRamMB: 0,
    cpu: { name: 'unknown', cores: 0, threads: 0 },
    os: os.type(),
    probedAt: Date.now(),
  };
  
  // Probe GPU via nvidia-smi
  let nvidiaOutput = null;
  try {
    if (exec) {
      nvidiaOutput = exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.free,driver_version,power.limit', '--format=csv,noheader,nounits']);
    } else {
      nvidiaOutput = execFileSync('nvidia-smi', [
        '--query-gpu=name,memory.total,memory.free,driver_version,power.limit',
        '--format=csv,noheader,nounits'
      ], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true
      });
    }
  } catch (e) {
    // nvidia-smi not available or error
  }
  
  if (nvidiaOutput) {
    result.gpu = parseNvidiaCsv(nvidiaOutput);
  }
  
  // Probe CPU
  if (os.platform() === 'win32') {
    try {
      let output;
      if (exec) {
        output = exec('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Processor | Select Name,NumberOfCores,NumberOfLogicalProcessors | ConvertTo-Json']);
      } else {
        output = execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Processor | Select Name,NumberOfCores,NumberOfLogicalProcessors | ConvertTo-Json'], {
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true
        });
      }
      if (output) {
        const json = JSON.parse(output);
        if (Array.isArray(json)) {
          const totalCores = json.reduce((sum, p) => sum + (p.NumberOfCores || 0), 0);
          const totalThreads = json.reduce((sum, p) => sum + (p.NumberOfLogicalProcessors || 0), 0);
          result.cpu = {
            name: json[0]?.Name || 'unknown',
            cores: totalCores,
            threads: totalThreads,
          };
        } else if (json && typeof json === 'object') {
          result.cpu = {
            name: json.Name || 'unknown',
            cores: json.NumberOfCores || (json.NumberOfLogicalProcessors || 0) / 2,
            threads: json.NumberOfLogicalProcessors || 0,
          };
        }
      }
    } catch (e) {
      // Fallback to os.cpus()
      const cpus = os.cpus();
      const totalThreads = cpus.reduce((sum, cpu) => sum + (cpu.threads || 0), 0);
      result.cpu = {
        name: 'unknown',
        cores: Math.floor(totalThreads / 2) || 1,
        threads: totalThreads,
      };
    }
  } else {
    // Non-Windows: use os.cpus() with cores = threads/2
    const cpus = os.cpus();
    const totalThreads = cpus.reduce((sum, cpu) => sum + (cpu.threads || 0), 0);
    result.cpu = {
      name: 'unknown',
      cores: Math.floor(totalThreads / 2) || 1,
      threads: totalThreads,
    };
  }
  
  // Probe RAM
  result.ramMB = Math.round(os.totalmem() / (1024 * 1024));
  result.freeRamMB = Math.round(os.freemem() / (1024 * 1024));
  
  // Write cache
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2));
  
  return result;
}

// Re-export from gguf.mjs
export { readGgufMeta, kvBytesPerToken };
