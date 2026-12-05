// Monitor probes runner - ES module, node builtins only
// Exports defaultProbes with fast, full, chatDigest, changes
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { parseGpuCsv, parseComputeApps, decodeTpsFromLog, countLogHits, countCudaErrors, taskStatsFromResults, tailFile } from './monitor-probes.mjs'
import { getSharedSampler } from './metrics-sampler.mjs'
import { readState } from './monitor.mjs'
import { queueState, boardPaths } from './coord.mjs'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { digest } from './chatlog.mjs'
import { listFinishedChats } from './improve.mjs'

/** Finished subagent chat file paths (most recent first), [] on any failure. */
function recentChatFiles(home) {
  try { return (listFinishedChats(home) || []).map(c => c.file) } catch { return [] }
}

/**
 * Run a command with a timeout
 * @param {string} cmd - command name
 * @param {string[]} args - arguments
 * @param {number} timeoutMs - timeout in ms
 * @returns {Promise<{stdout: string}|null>}
 */
function defaultRun(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err || stdout === undefined) {
        clearTimeout(timer)
        resolve(null)
      } else {
        clearTimeout(timer)
        resolve({ stdout: stdout.toString() })
      }
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve(null)
    }, timeoutMs)
  })
}

/**
 * Default probes implementation
 * @param {{home: string, cfg: any, repos: string[], run: (cmd: string, args: string[], timeoutMs?: number) => Promise<{stdout: string}|null>, drift: (msg: string) => void}} opts
 * @returns {{fast: Promise<any>, full: Promise<any>, chatDigest: Promise<any>, changes: Promise<any>}}
 */
export function defaultProbes({ home, cfg, repos, run = defaultRun, drift = () => {} }) {
  const timeoutMs = 10000

  const fast = async () => {
    try {
      // Rolling-window averages from the shared sampler (same smoothed numbers as the GUI):
      // decode tok/s, GPU util and VRAM. Falls back to nvidia-smi below when the sampler
      // has no gpu data yet.
      let since = 0
      try { since = readState(home).serverStartAt || 0 } catch {}
      const sm = getSharedSampler(home, cfg).read({ since })
      const hasGpu = sm.gpuPct != null && sm.vramAt != null

      // nvidia-smi only for throttle (the sampler lacks it) or as a fallback for decode
      // tps / gpu util / VRAM when the sampler has no gpu data.
      const nvidiaSmis = []
      try {
        const out = await run('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total,clocks_throttle_reasons.active', '--format=csv,noheader,nounits'], timeoutMs)
        if (out?.stdout) nvidiaSmis.push(out.stdout)
      } catch { nvidiaSmis.push('') }

      const parseGpu = nvidiaSmis.find(x => x !== null && x !== undefined && x !== '')
      const fallbackGpu = parseGpu ? parseGpuCsv(parseGpu) : null
      const throttle = fallbackGpu?.throttle ?? []

      const apps = await run('nvidia-smi', ['--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits'], timeoutMs)
      const procs = apps?.stdout ? parseComputeApps(apps.stdout) : []

      const logContent = await tailFile(path.join(home, 'logs', 'server.log'), 512 * 1024)
      const logTps = decodeTpsFromLog(logContent, 5)

      const q = queueState(home, 600000)
      const tasksRunning = q.entries.filter(e => e.state === 'running').length
      const queueWaitMaxMin = q.entries
        .filter(e => e.state === 'queued' && e.lastActivity)
        .reduce((max, e) => {
          const waitMin = (Date.now() - Date.parse(e.lastActivity)) / 60000
          return Math.max(max, waitMin)
        }, 0)

      let calib = { utilPct: null, tps: null, ctx: null }
      try {
        const calibPath = path.join(home, 'state', 'calibration.json')
        if (fs.existsSync(calibPath)) {
          const c = JSON.parse(fs.readFileSync(calibPath, 'utf8'))
          calib = c
        }
      } catch {}

      const maxActiveTasks = cfg?.coordination?.maxActiveTasks
      const ctxNow = cfg?.server?.ctx

      return {
        gpuUtilPct: hasGpu ? sm.gpuPct : fallbackGpu?.gpuUtilPct ?? null,
        vramUsedMB: hasGpu ? sm.vramUsedMB : fallbackGpu?.vramUsedMB ?? null,
        vramTotalMB: hasGpu ? sm.vramTotalMB : fallbackGpu?.vramTotalMB ?? null,
        vramPct: hasGpu ? sm.vramPct : null,
        vramAt: hasGpu ? sm.vramAt : Date.now(),
        vramProcs: procs,
        throttle,
        decodeTps: hasGpu ? sm.tps : logTps,
        tasksRunning,
        calibUtilPct: calib.utilPct,
        calibTps: calib.tps,
        maxActiveTasks,
        ctxNow,
        p95TaskCtx: null
      }
    } catch {
      return { gpuUtilPct: null, vramUsedMB: null, vramTotalMB: null, vramProcs: [], throttle: [], decodeTps: null, tasksRunning: null, calibUtilPct: null, calibTps: null, maxActiveTasks: null, ctxNow: null, p95TaskCtx: null }
    }
  }

  const full = async () => {
    const ramPct = (1 - os.freemem() / os.totalmem()) * 100
    let diskFreeGB = null
    try {
      const diskStat = fs.statfsSync(home)
      diskFreeGB = (diskStat.bavail * diskStat.bsize) / 1e9
    } catch {}

    const logPath = path.join(home, 'logs', 'server.log')
    const logContent = await tailFile(logPath, 512 * 1024)
    const logHits = countLogHits(logContent)
    // only log bytes written after the last lc start/stop count as fresh (state.logOffset)
    let cudaErrors = null
    try {
      const off = readState(home).logOffset
      if (off != null) { const size = fs.statSync(logPath).size; const fresh = size >= off ? size - off : size; cudaErrors = countCudaErrors(logContent.slice(Math.max(0, logContent.length - fresh))) }
    } catch {}

    const pidPath = path.join(home, 'logs', 'server.pid')
    let serverPid = null
    try {
      if (fs.existsSync(pidPath)) {
        serverPid = parseInt(fs.readFileSync(pidPath, 'utf8'), 10)
      }
    } catch {}

    const results = []
    repos.forEach(repo => {
      try {
        const dir = path.join(repo, '.lc')
        if (!fs.existsSync(dir)) return
        const subdirs = fs.readdirSync(dir)
        subdirs.forEach(subdir => {
          try {
            const taskDir = path.join(dir, subdir)
            if (!fs.statSync(taskDir).isDirectory()) return
            const files = fs.readdirSync(taskDir)
            files.forEach(file => {
              try {
                const fullPath = path.join(taskDir, file)
                if (!fullPath.endsWith('.result.json')) return
                const stat = fs.statSync(fullPath)
                const content = fs.readFileSync(fullPath, 'utf8')
                const data = JSON.parse(content)
                if (stat.mtimeMs > Date.now() - 300000) {
                  results.push({ status: data.status, mtimeMs: stat.mtimeMs })
                }
              } catch {}
            })
          } catch {}
        })
      } catch {}
    })

    const taskStats = taskStatsFromResults(results, Date.now())

    const queue = queueState(home, 600000)
    const entries = queue.entries
    const stuckMin = entries.filter(e => e.state === 'running').reduce((acc, e) => {
      if (e.lastActivity) {
        const min = (Date.now() - Date.parse(e.lastActivity)) / 60000
        return Math.max(acc, min)
      }
      return acc
    }, 0)

    const boardPathsList = boardPaths(home).json
    let claimsExpired = []
    let claimsOrphaned = []
    let testFailures = 0
    let outsideAllow = []
    let chat = []
    let driftMsg = ''
    
    try {
      // Read and parse board paths JSON
      if (boardPathsList && fs.existsSync(boardPathsList)) {
        const board = JSON.parse(fs.readFileSync(boardPathsList, 'utf8'))
        const ttlMin = cfg?.coordination?.claimTtlMin || 15
        const liveClaims = new Set(board.liveClaims || [])
        const expired = []
        for (const c of board.claims) {
          if (Date.now() - Date.parse(c.lastSeen) > ttlMin * 60000) expired.push(c)
        }
        claimsExpired = expired.map(c => c.file)
        claimsOrphaned = expired.filter(c => !liveClaims.has(c.agent)).map(c => `${c.agent}: ${c.file}`)
      }
      
      // Count test failures from results
      testFailures = results.filter(r => r.status === 'fail').length
      
      // Check tasks outside allowed repos
      const runningTasks = entries.filter(e => e.state === 'running')
      for (const t of runningTasks) {
        if (t.repo && !repos.includes(t.repo)) {
          outsideAllow.push(`${t.task}: ${t.file || 'unknown'}`)
        }
      }
      
      // Collect chat messages per agent from digest
      try {
        for (const file of recentChatFiles(home)) {
          try {
            const text = digest(file)?.text
            if (text) chat.push(text.split('\n').slice(0, 6).join('\n'))
          } catch {}
        }
      } catch {}
      
      // Generate drift message from drift callback
      if (typeof drift === 'function') {
        driftMsg = drift() || ''
      }
    } catch {}

    const tasksQueued = entries.filter(e => e.state === 'queued').length

    return {
      ramPct,
      diskFreeGB,
      serverUp: serverPid !== null,
      serverRestarts: null,
      kvAdmissionFailures: logHits.kvAdmissionFailures,
      ctxExceeded: logHits.ctxExceeded,
      cudaErrors,
      taskStats,
      queueWaitMaxMin,
      stuckMin,
      claimsExpired,
      claimsOrphaned,
      testFailures,
      outsideAllow,
      chat,
      driftMsg,
      tasksQueued
    }
  }

  const chatDigest = async () => {
    try {
      const lines = []
      for (const file of recentChatFiles(home)) {
        try {
          const text = digest(file)?.text
          if (text) lines.push(...text.trim().split('\n').slice(0, 6))
        } catch {}
      }
      return lines.join('\n') || ''
    } catch {
      return ''
    }
  }

  const changes = async () => {
    try {
      const lcPath = path.join(dirname(fileURLToPath(import.meta.url)), 'lc.mjs')
      const out = await run(process.execPath, [lcPath, 'changes', '--analyze'], 60000)
      return out?.stdout ?? null
    } catch {
      return null
    }
  }

  return { fast, full, chatDigest, changes }
}
