// Monitor probe parsers - pure functions for parsing monitoring data
// ES module, node builtins only
import fs from 'node:fs'

/**
 * Parse throttle reasons from hex mask
 * @param {string} hex - hex string like '0x0000000000000004' or '[N/A]' or ''
 * @returns {string[]} array of reason names
 */
export function parseThrottle(hex) {
  if (!hex || hex === '' || hex === '[N/A]') return []
  
  hex = hex.toLowerCase().replace(/^0x/, '')
  
  const reasons = []
  if (parseInt(hex, 16) & 0x4) reasons.push('sw_power_cap')
  if (parseInt(hex, 16) & 0x8) reasons.push('hw_slowdown')
  if (parseInt(hex, 16) & 0x20) reasons.push('sw_thermal')
  if (parseInt(hex, 16) & 0x40) reasons.push('hw_thermal')
  if (parseInt(hex, 16) & 0x80) reasons.push('hw_power_brake')
  
  return reasons
}

/**
 * Parse GPU CSV data
 * @param {string} text - CSV with util, used, total, hexmask columns
 * @returns {{gpuUtilPct: number, vramUsedMB: number, vramTotalMB: number, throttle: string[]}}
 */
export function parseGpuCsv(text) {
  const lines = text.split('\n').filter(l => l.trim())
  
  let maxUtil = 0
  let vramUsed = 0
  let vramTotal = 0
  let throttleHex = ''
  
  for (const line of lines) {
    const parts = line.split(',')
    if (parts.length >= 4) {
      const util = parseFloat(parts[0].trim())
      const used = parseFloat(parts[1].trim())
      const total = parseFloat(parts[2].trim())
      const hexmask = parts[3].trim()
      
      if (!isNaN(util)) maxUtil = Math.max(maxUtil, util)
      if (!isNaN(used)) vramUsed += used
      if (!isNaN(total)) vramTotal += total
      if (hexmask && hexmask !== '[N/A]' && hexmask !== '') throttleHex = hexmask
    }
  }
  
  return {
    gpuUtilPct: maxUtil,
    vramUsedMB: vramUsed,
    vramTotalMB: vramTotal,
    throttle: parseThrottle(throttleHex)
  }
}

/**
 * Parse compute apps output
 * @param {string} text - text with pid, name, memory columns
 * @returns {Array<{pid: number, name: string, mb: number}>}
 */
export function parseComputeApps(text) {
  const apps = []
  
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    
    const parts = line.split(',')
    if (parts.length >= 3) {
      const pid = parseInt(parts[0], 10)
      const name = parts[1]
      const mb = parseFloat(parts[2]) || 0
      
      if (!isNaN(pid) && name) {
        apps.push({ pid, name, mb })
      }
    }
  }
  
  return apps
}

/**
 * Decode tokens per second from log
 * @param {string} text - log text
 * @param {number} n - number of last lines to consider (default 5)
 * @returns {number|null} mean TPS or null if none found
 */
export function decodeTpsFromLog(text, n = 5) {
  const lines = text.split('\n')
  const matches = []

  // Total throughput across slots: when lines carry llama.cpp timestamps
  // (MM.SS.mmm.uuu), sum tokens over the last n generations and divide by the
  // union of their generation intervals, so concurrent slots add up.
  const iv = []
  for (let i = lines.length - 1; i >= 0 && iv.length < n; i--) {
    const m = lines[i].match(/^\s*(\d+)\.(\d+)\.(\d+)\.\d+\s.*?(?:^|[|:])\s*eval time\s*=\s*(\d+(?:\.\d+)?) ms\s*\/\s*(\d+) tokens/i)
    if (!m || /prompt eval time/i.test(lines[i])) continue
    const end = (+m[1] * 60 + +m[2]) * 1000 + +m[3]
    iv.push({ s: end - parseFloat(m[4]), e: end, tok: +m[5] })
  }
  if (iv.length >= 1 && iv.length === Math.min(n, iv.length) && iv.every(x => x.e > x.s)) {
    iv.sort((a, b) => a.s - b.s)
    let busy = 0, curS = iv[0].s, curE = iv[0].e
    for (const x of iv.slice(1)) {
      if (x.s <= curE) curE = Math.max(curE, x.e)
      else { busy += curE - curS; curS = x.s; curE = x.e }
    }
    busy += curE - curS
    return iv.reduce((a, x) => a + x.tok, 0) / (busy / 1000)
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/(?:^|[|:])\s*eval time\b.*?(\d+(?:\.\d+)?) tokens per second/i)
    if (m) {
      matches.push(parseFloat(m[1]))
      if (matches.length >= n) break
    }
  }
  
  if (matches.length === 0) return null
  
  const sum = matches.reduce((a, b) => a + b, 0)
  return sum / matches.length
}

/**
 * Total decode speed across all slots, from llama.cpp `slot print_timing` lines
 * (`MM.SS.mmm.uuu I slot print_timing: id N | task T | n_gen = X, tg = A t/s, tg_3s = B t/s`).
 * Takes each slot's newest line within windowMs of the newest line in the text and sums its tg_3s (the slot's rate over its
 * last 3 s). Returns null when the text has no such lines (callers fall back to decodeTpsFromLog).
 * @param {string} text - log text
 * @param {number} [windowMs=6000]
 */
export function totalDecodeTpsFromLog(text, windowMs = 6000) {
  const re = /^\s*(\d+)\.(\d+)\.(\d+)\.\d+\s.*?slot print_timing:\s*id\s*(\d+)\s*\|.*?tg_3s\s*=\s*(\d+(?:\.\d+)?)\s*t\/s/
  const lines = text.split('\n')
  const last = new Map()
  let newest = null
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(re)
    if (!m) continue
    const t = (+m[1] * 60 + +m[2]) * 1000 + +m[3]
    if (newest === null) newest = t
    const age = (newest - t + 3600000) % 3600000
    if (age > windowMs) continue
    if (!last.has(m[4])) last.set(m[4], parseFloat(m[5]))
  }
  if (!last.size) return null
  return [...last.values()].reduce((a, b) => a + b, 0)
}

/**
 * Count log hits for context and KV issues
 * @param {string} text - log text
 * @returns {{ctxExceeded: number, kvAdmissionFailures: number}}
 */
/** CUDA error / OOM lines in a chunk of server log text. */
export function countCudaErrors(text) {
  return (text.match(/CUDA error|out of memory|cudaMalloc failed|ggml_cudaw*.*(failed|error)/gi) || []).length
}

export function countLogHits(text) {
  const ctxExceeded = (text.match(/\bexceeds the available context size\b/g) || []).length
  const kvAdmissionFailures = (text.match(/failed to find a memory slot/gi) || []).length +
                               (text.match(/kv admission/gi) || []).length
  
  return { ctxExceeded, kvAdmissionFailures }
}

/**
 * Compute task stats from results
 * @param {Array<{status: string, mtimeMs: number}>} results - list of task results
 * @param {number} sinceMs - timestamp in ms
 * @returns {{total: number, error: number, timeout: number, truncated: number, noEdits: number}}
 */
export function taskStatsFromResults(results, sinceMs) {
  const stats = {
    total: 0,
    error: 0,
    timeout: 0,
    truncated: 0,
    noEdits: 0
  }
  
  for (const result of results) {
    if (!result || !result.status) continue
    
    stats.total++
    
    if (result.status === 'ERROR' || result.status === 'FAIL') {
      stats.error++
    } else if (result.status === 'TIMEOUT') {
      stats.timeout++
    } else if (result.status === 'TRUNCATED') {
      stats.truncated++
    } else if (result.status === 'NO_EDITS') {
      stats.noEdits++
    }
  }
  
  return stats
}

/**
 * Read last bytes of a file
 * @param {string} path - file path
 * @param {number} bytes - number of bytes to read
 * @returns {string} file content or '' on error
 */
export function tailFile(path, bytes) {
  let fd = null
  try {
    const size = fs.statSync(path).size
    if (bytes <= 0 || size === 0) return ''
    const len = Math.min(bytes, size)
    const buf = Buffer.alloc(len)
    fd = fs.openSync(path, 'r')
    const n = fs.readSync(fd, buf, 0, len, size - len)
    return buf.subarray(0, n).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}
