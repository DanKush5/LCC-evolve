// Shared metrics sampler - one rolling window so the GUI, `lc monitor` and log writers show smoothed numbers
// instead of single polls. Pure ESM, node built-ins only.
import fs from 'node:fs'
import path from 'node:path'
import child_process from 'node:child_process'

/**
 * Rolling-window aggregator. Samples older than windowMs are dropped on add/read.
 * @param {{windowMs?: number, now?: () => number}} opts
 */
export function rollingWindow({ windowMs = 5000, now = Date.now } = {}) {
  const samples = [] // { t, v }
  function prune() {
    const cutoff = now() - windowMs
    let i = 0
    while (i < samples.length && samples[i].t < cutoff) i++
    if (i > 0) samples.splice(0, i)
  }
  function sumOf(key) {
    prune()
    let s = 0
    for (const sample of samples) if (key in sample.v) s += sample.v[key]
    return s
  }
  return {
    add(values, t) {
      if (t === undefined) t = now()
      samples.push({ t, v: values })
      prune()
    },
    mean(key) {
      prune()
      let sum = 0, n = 0
      for (const s of samples) if (key in s.v) { sum += s.v[key]; n++ }
      return n ? sum / n : null
    },
    sum: sumOf,
    count(key) {
      prune()
      let c = 0
      for (const sample of samples) if (key in sample.v) c++
      return c
    },
    size() { prune(); return samples.length },
    // Per-sample stats over samples with t >= since that carry ALL of keys (never mixes samples that lack a key).
    // Returns { n, last (newest sample t), mean: {key: mean}, ratio: mean of v[a]/v[b] per sample } or null.
    stats(keys, since = 0, ratioOf = null) {
      prune()
      const use = samples.filter((s) => s.t >= since && keys.every((k) => k in s.v))
      if (!use.length) return null
      const mean = {}
      for (const k of keys) mean[k] = use.reduce((a, s) => a + s.v[k], 0) / use.length
      let ratio = null
      if (ratioOf) {
        const [a, b] = ratioOf
        const r = use.filter((s) => s.v[b] > 0).map((s) => s.v[a] / s.v[b])
        if (r.length) ratio = r.reduce((x, y) => x + y, 0) / r.length
      }
      return { n: use.length, last: use[use.length - 1].t, mean, ratio }
    },
    clear() { samples.length = 0 },
    rate(key) { return sumOf(key) / (windowMs / 1000) },
    windowMs,
    prune() { prune() }
  }
}

/**
 * Count newly generated tokens in a chunk of llama.cpp server log text.
 * state is a Map (slot/task -> last n_gen) that this function updates.
 * Sources: `slot print_timing: id N | task T | n_gen = X, ...` (X minus previous X for the same N:T, X when new, never negative);
 * falls back to end-of-request lines `eval time = A ms / Y tokens` that are NOT `prompt eval time` (sum Y) when the chunk has no print_timing lines.
 * @param {string} text
 * @param {Map<string, number>} state
 * @returns {number} integer token count
 */
export function tokensFromLogChunk(text, state) {
  state = state ?? new Map()
  const lines = String(text ?? '').split('\n')
  let total = 0
  let foundTiming = false
  for (const line of lines) {
    const m = line.match(/slot print_timing:\s*id\s*(\d+)\s*\|\s*task\s*([^\s|]+?)\s*\|\s*n_gen\s*=\s*(\d+)/i)
    if (!m) continue
    foundTiming = true
    const key = m[1] + ':' + m[2]
    const prev = state.get(key) ?? 0
    const cur = parseInt(m[3], 10)
    if (cur > prev) total += cur - prev
    state.set(key, cur)
  }
  if (!foundTiming) {
    for (const line of lines) {
      if (/prompt eval time/i.test(line)) continue
      const m = line.match(/eval time\s*=\s*(?:\d+(?:\.\d+)?)\s*ms\s*\/\s*(\d+)\s*tokens/i)
      if (m) total += parseInt(m[1], 10)
    }
  }
  return total
}

/**
 * Parse one nvidia-smi CSV line into gpu fields, omitting non-numeric values like [N/A].
 * @param {string[]} parts
 * @returns {{gpuPct?: number, vramUsedMB?: number, vramTotalMB?: number, powerW?: number}|null}
 */
export function parseGpuLine(parts) {
  const nums = parts.map(p => { const n = Number(String(p).trim()); return Number.isFinite(n) ? n : null })
  const out = {}
  if (nums[0] != null) out.gpuPct = nums[0]
  if (nums[1] != null) out.vramUsedMB = nums[1]
  if (nums[2] != null) out.vramTotalMB = nums[2]
  if (nums[3] != null) out.powerW = nums[3]
  return Object.keys(out).length ? out : null
}

/** Keep only the gpu fields that are present (null/undefined dropped). */
function gpuFields(v) {
  if (!v) return null
  const out = {}
  for (const k of ['gpuPct', 'vramUsedMB', 'vramTotalMB', 'powerW']) if (v[k] != null) out[k] = v[k]
  return Object.keys(out).length ? out : null
}

/** An empty gpu stream (spawn failed): never emits, never throws. */
function emptyGpuStream() {
  return { onLine: () => () => {}, stop() {} }
}

/**
 * Default gpu-stream factory: ONE long-lived nvidia-smi process (-lms), never one spawn per sample.
 * @returns {{onLine(cb: (v: object) => void): () => void, stop(): void}}
 */
export function spawnGpuStream() {
  let child = null
  try {
    child = child_process.spawn('nvidia-smi', [
      '-lms', '250',
      '--query-gpu=utilization.gpu,memory.used,memory.total,power.draw',
      '--format=csv,noheader,nounits'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return emptyGpuStream()
  }
  child.on('error', () => {}) // nvidia-smi missing: no crash, stream just stays silent
  child.unref?.()
  child.stdout?.unref?.() // an open pipe would otherwise keep node (and test runs) alive
  return {
    onLine(cb) {
      const onData = (buf) => {
        for (const raw of buf.toString('utf8').split('\n')) {
          if (!raw.trim()) continue
          const parsed = parseGpuLine(raw.split(','))
          if (parsed) cb(parsed)
        }
      }
      child.stdout.on('data', onData)
      return () => { child.stdout.off('data', onData) }
    },
    stop() {
      try { child.stdout.destroy() } catch {}
      try { child.kill() } catch {}
    }
  }
}

/** Current size of a file, or 0 when missing. */
function fileSize(file) {
  try { return fs.statSync(file).size } catch { return 0 }
}

/**
 * Read new log bytes appended since offset (starts over if the file shrank). Injectable for tests.
 * @param {string} file
 * @param {number} offset
 * @returns {{text: string, size: number}}
 */
function readNewDefault(file, offset) {
  if (!file) return { text: '', size: 0 }
  let fd = null
  try {
    const size = fs.statSync(file).size
    if (size <= 0) return { text: '', size }
    const start = offset > size ? 0 : Math.max(0, offset)
    const len = size - start
    if (len <= 0) return { text: '', size }
    const buf = Buffer.alloc(len)
    fd = fs.openSync(file, 'r')
    const n = fs.readSync(fd, buf, 0, len, start)
    return { text: buf.subarray(0, n).toString('utf8'), size: start + n }
  } catch {
    return { text: '', size: 0 }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch {} }
  }
}

/**
 * One sampler tying a rolling window to a log file and an optional gpu stream.
 * Log history before start() is NOT counted: the read offset begins at the current end of the file.
 * Idle = 0 tokens/s (samples age out of the window), never a stale value.
 */
export function createSampler({
  logFile, gpuStream, smoothSec = 5, hz = 4,
  now = Date.now, setInterval: setIv = globalThis.setInterval, clearInterval: clrIv = globalThis.clearInterval,
  readNew
} = {}) {
  const clock = now
  const win = rollingWindow({ windowMs: smoothSec * 1000, now: clock })
  const doRead = readNew ?? readNewDefault
  const logState = new Map()
  let offset = logFile && !readNew ? fileSize(logFile) : 0
  let startedAt = null
  let started = false
  let timer = null
  let offGpu = null
  let ticks = 0

  function onGpu(v) {
    const f = gpuFields(v)
    if (f) win.add(f, clock())
  }

  function start() {
    if (started) return
    started = true
    startedAt = clock()
    if (gpuStream && typeof gpuStream.onLine === 'function') offGpu = gpuStream.onLine(onGpu)
    timer = setIv(() => { tick() }, 1000 / hz)
    timer?.unref?.()
  }

  function stop() {
    if (timer != null) { clrIv(timer); timer = null }
    if (offGpu) { try { offGpu() } catch {} ; offGpu = null }
    if (gpuStream && typeof gpuStream.stop === 'function') { try { gpuStream.stop() } catch {} }
  }

  function tick() {
    let text = ''
    if (logFile) {
      const res = doRead(logFile, offset)
      text = res.text
      offset = res.size
    }
    const tokens = tokensFromLogChunk(text, logState)
    win.add({ tokens }, clock())
    ticks++
    return tokens
  }

  function read({ since = 0 } = {}) {
    if (!started) start()
    // VRAM per sample (used/total of the SAME sample; samples without a total are skipped), never mean(used)/mean(total)
    const vs = win.stats(['vramUsedMB', 'vramTotalMB'], since, ['vramUsedMB', 'vramTotalMB'])
    const elapsedSec = Math.max(1, Math.min(win.windowMs, clock() - startedAt) / 1000)
    const total = win.sum('tokens')
    return {
      tps: total > 0 ? total / elapsedSec : 0,
      gpuPct: win.mean('gpuPct'),
      vramUsedMB: vs ? vs.mean.vramUsedMB : null,
      vramTotalMB: vs ? vs.mean.vramTotalMB : null,
      vramPct: vs && vs.ratio != null ? vs.ratio * 100 : null,
      vramAt: vs ? vs.last : null,
      powerW: win.mean('powerW'),
      windowMs: win.windowMs,
      samples: win.size(),
      startedAt
    }
  }

  function raw() {
    return { tokenTotal: win.sum('tokens'), tokensInWindow: win.sum('tokens'), ticks, samples: win.size(), gpuSamples: win.count('gpuPct') }
  }

  function reset() { win.clear() }

  return { start, stop, tick, read, raw, reset }
}

/** One shared sampler per home (keyed by home dir). */
const samplers = new Map()

/**
 * Per-process singleton sampler per home. Creates and starts on first call.
 * @param {string} home
 * @param {{gui?: {smoothSec?: number, sampleHz?: number}}} cfg
 */
export function getSharedSampler(home, cfg) {
  const key = home ?? process.cwd()
  let s = samplers.get(key)
  if (!s) {
    s = createSampler({
      logFile: path.join(key, 'logs', 'server.log'),
      gpuStream: spawnGpuStream(),
      smoothSec: cfg?.gui?.smoothSec ?? 5,
      hz: cfg?.gui?.sampleHz ?? 4
    })
    s.start()
    samplers.set(key, s)
  }
  return s
}

/** Drop the pre-restart samples of every in-process shared sampler. */
export function resetSharedSamplers() {
  for (const s of samplers.values()) s.reset()
}

/** Stop every shared sampler. */
export function stopSharedSamplers() {
  for (const s of samplers.values()) s.stop()
  samplers.clear()
}
