// calsweep.mjs - Coordinate-descent calibration engine
const TUNABLE_ORDER = [
  'server.parallel', 'server.ctx', 'server.ubatch', 'server.cacheTypeK',
  'server.cacheTypeV', 'server.kvUnified', 'server.flashAttn', 'server.threads'
]
const CONCURRENT_LEVELS = [2, 4, 6, 8, 10, 12, 16]

export async function sweepCalibration(opts) {
  const {
    start, locked, estimate, runTrial, measureConcurrency,
    budgetMs, signal, onProgress, now = Date.now
  } = opts ?? {}
  const limits = opts?.limits ?? { cores: 4, logical: 8 }

  if (!start && !locked) {
    throw new Error('Either start or locked must be provided')
  }
  if (!estimate || !runTrial) {
    throw new Error('estimate and runTrial are required')
  }

  const startFlat = start || {}
  const lockedSet = new Set(locked || [])
  const tunables = TUNABLE_ORDER.filter(k => !lockedSet.has(k))

  let bestFlat = startFlat
  let bestScore = 0
  const trials = []
  let mode = 'sweep-failed'
  let startScore = 0
  let partial = false

  if (Object.keys(startFlat).length > 0) {
    const result = await runTrial(startFlat)
    startScore = result.score
    bestScore = startScore
    bestFlat = { ...startFlat }
    trials.push({ axis: 'baseline', candidate: startFlat, score: startScore, ok: result.ok, reason: result.reason || 'ok' })
  } else {
    trials.push({ axis: 'baseline', candidate: {}, score: 0, ok: false, reason: 'empty' })
  }

  const endTime = now() + budgetMs
  const skipped = []

  for (let ai = 0; ai < tunables.length; ai++) {
    const axis = tunables[ai]
    if (signal?.aborted) {
      partial = true
      break
    }

    const currentVal = bestFlat[axis] ?? null
    const candidates = generateCandidates(axis, currentVal, lockedSet, bestFlat, limits)

    let consecutiveNonImproving = 0

    const validCandidates = candidates.filter(c => {
      const flat = { ...bestFlat, [axis]: c.val }
      const { vramMB, ramMB, vramCapMB, ramCapMB } = estimate(flat)
      const ok = vramMB <= vramCapMB && ramMB <= ramCapMB
      if (!ok) skipped.push({ axis, candidate: { ...bestFlat, [axis]: c.val }, reason: 'over-cap' })
      return ok
    })

    if (validCandidates.length === 0) {
      continue
    }

    // Nearest-first distance; non-numeric values (strings/booleans) get distance 0 so the sort stays consistent.
    const curr = Number(currentVal)
    const dist = v => {
      const n = Number(v)
      return Number.isFinite(n) && Number.isFinite(curr) ? Math.abs(n - curr) : 0
    }
    validCandidates.sort((a, b) => dist(a.val) - dist(b.val))

    // Axis budget = remaining time split across the axes still to run (including this one).
    const axisEnd = now() + Math.max(0, (endTime - now()) / (tunables.length - ai))
    const axisStart = now()

    for (const { val } of validCandidates) {
      if (consecutiveNonImproving >= 2) break

      if (signal?.aborted || now() >= axisEnd || now() >= endTime) {
        partial = true
        break
      }

      const candidateFlat = { ...bestFlat, [axis]: val }
      if (axis === 'server.ubatch') {
        candidateFlat['server.batch'] = Math.max(candidateFlat['server.batch'] ?? 1, val)
      }

      try {
        const result = await runTrial(candidateFlat)
        const trial = {
          axis,
          candidate: { ...candidateFlat },
          score: result.score,
          ok: result.ok,
          reason: result.reason || 'ok',
          vramMB: result.vramMB,
          ramMB: result.ramMB,
          bench: result.bench,
          ms: now() - axisStart
        }

        onProgress?.({
          phase: 'sweep',
          axis,
          trial,
          of: validCandidates.length,
          candidate: candidateFlat,
          score: trial.score,
          best: bestScore,
          etaSec: (endTime - now()) / 1000,
          msg: `${trial.score >= bestScore ? 'improvement' : 'no change'}`
        })

        if (trial.score > bestScore * 1.02) {
          bestScore = trial.score
          bestFlat = { ...candidateFlat }
          consecutiveNonImproving = 0
        } else {
          consecutiveNonImproving++
        }

        trials.push(trial)
      } catch (e) {
        const trial = {
          axis,
          candidate: { ...candidateFlat },
          score: 0,
          ok: false,
          reason: e.message || 'error',
          vramMB: 0,
          ramMB: 0,
          bench: null,
          ms: now() - axisStart
        }

        trials.push(trial)
      }
    }

  }

  if (measureConcurrency && !signal?.aborted && !lockedSet.has('coordination.maxActiveTasks')) {
    const parallelVal = bestFlat['server.parallel'] ?? 8
    const scores = []

    for (const level of CONCURRENT_LEVELS) {
      if (level > parallelVal) break
      try {
        const { score } = await measureConcurrency(bestFlat, level)
        scores.push({ level, score })
      } catch {
        // Ignore
      }
    }

    if (scores.length > 0) {
      const maxScore = Math.max(...scores.map(s => s.score))
      const threshold = 0.95 * maxScore
      const bestLevel = scores
        .filter(s => s.score >= threshold)
        .sort((a, b) => a.level - b.level)[0]?.level

      if (bestLevel !== undefined) {
        bestFlat['coordination.maxActiveTasks'] = bestLevel
      }
    }
  }

  mode = partial ? 'sweep-partial' : bestScore > 0 ? 'sweep' : 'sweep-failed'

  return {
    best: bestFlat,
    bestScore,
    startScore,
    trials,
    skipped,
    mode
  }
}

function generateCandidates(axis, currentValue, lockedSet, bestFlat, limits) {
  const candidates = []
  const [prefix, key] = axis.split('.')
  const current = currentValue ?? null

  switch (key) {
    case 'parallel': {
      for (const v of [current * 0.5, current * 1.5, current * 2]) {
        const val = Math.max(1, Math.min(16, Math.round(v)))
        if (val !== current) candidates.push({ val })
      }
      break
    }
    case 'ctx': {
      for (const v of [current * 0.5, current * 0.75, current * 1.25, current * 1.5]) {
        const val = Math.ceil(v / 4096) * 4096
        const minCtx = 16384 * (bestFlat['server.parallel'] ?? 1) / 2
        if (val >= minCtx && val !== current) candidates.push({ val })
      }
      break
    }
    case 'ubatch':
      for (const v of [512, 1024, 2048, 4096]) {
        if (v !== current) candidates.push({ val: v })
      }
      break
    case 'cacheTypeK':
      for (const v of ['q8_0', 'f16', 'q4_0']) {
        if (v !== current) candidates.push({ val: v })
      }
      break
    case 'cacheTypeV':
      for (const v of ['q8_0', 'f16', 'q4_0']) {
        if (v !== current) candidates.push({ val: v })
      }
      break
    case 'kvUnified':
      for (const v of [true, false]) {
        if (v !== current) candidates.push({ val: v })
      }
      break
    case 'flashAttn':
      for (const v of [true, false]) {
        if (v !== current) candidates.push({ val: v })
      }
      break
    case 'threads': {
      const cores = limits?.cores
      const logical = limits?.logical
      for (const v of [cores - 1, cores, logical]) {
        const val = Math.max(1, v)
        if (val !== current && !Number.isFinite(val)) continue
        candidates.push({ val })
      }
      break
    }
  }

  return candidates
}
