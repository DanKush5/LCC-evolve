// bin/monitor-checks.mjs (pure, no I/O)

// MONITOR_DEFAULTS: all keys with defaults as per docs/monitor-spec.md
const MONITOR_DEFAULTS = {
  everyBusyMin: 30,
  baselineEveryHours: 3,
  modelMaxPerDay: 6,
  notifyOwner: true,
  unattendedAction: 'none', // owner 2026-11-29: monitor alerts never halt production; they go to the manager -> architect. 'hold' is opt-in.
  unattendedMin: 15,
  holdClearMin: 10,
  realertMin: 60,
  gpuLowPct: 30,
  gpuLowFracOfCalib: 0.5,
  // vram-high alert at 98% (owner 2026-11-30; was off 2026-11-29, 85 before). Severity 'act' so a waiting manager is woken
  // at once; it only notifies (drain hold policy is monitor.unattendedAction, default none). Set monitor.vramPct to 101 to disable.
  vramPct: 101, // owner 2026-12-04: raw VRAM percent is INFO only (llama.cpp preallocates, ~96% is normal) and off by default; real trouble = vram-crowding, vram-rise, cuda-error, kv/spill
  vramRiseMarginPct: 3, // vram-rise act: used% this far above the post-start baseline
  vramBaselineMin: 5, // minutes after server start when the baseline used% is recorded
  crowdVramPct: 97,
  alertTtlMin: 30, // server-scoped alerts (vram/kv/spill) with no fresh reading resolve after this
  resolveHysteresisPct: 2, // a fresh VRAM reading this far below the threshold resolves the alert
  crowdTpsFrac: 0.5,
  errRatePct: 25,
  noEditsRatePct: 30,
  rateBaselineFactor: 2,
  ctxExceededMax: 3,
  kvAdmissionMax: 1,
  queueWaitMaxMin: 20,
  stuckMin: 10,
  restartsMax: 2,
  ramPct: 92,
  diskFreeGB: 5,
  pollingMax: 8,
  sourceReadsMax: 10,
  handShareMax: 0.25,
  testFailMax: 3,
  // Hard throttle reasons -> act on their own. sw_power_cap is the GPU's normal power limit under full load, so it is
  // only a "soft" reason: act when it comes with a measured decode collapse (decodeTps < crowdTpsFrac * calibTps).
  throttleReasons: ['hw_slowdown', 'sw_thermal', 'hw_thermal', 'hw_power_brake'],
  softThrottleReasons: ['sw_power_cap'],
};

// monitorOpts(cfg) -> defaults merged with cfg.monitor, vramPct from cfg.limits.maxVramPct when present
function monitorOpts(cfg) {
  const m = cfg?.monitor ?? {};
  return {
    everyBusyMin: m.everyBusyMin ?? MONITOR_DEFAULTS.everyBusyMin,
    baselineEveryHours: m.baselineEveryHours ?? MONITOR_DEFAULTS.baselineEveryHours,
    modelMaxPerDay: m.modelMaxPerDay ?? MONITOR_DEFAULTS.modelMaxPerDay,
    notifyOwner: m.notifyOwner ?? MONITOR_DEFAULTS.notifyOwner,
    unattendedAction: m.unattendedAction ?? MONITOR_DEFAULTS.unattendedAction,
    unattendedMin: m.unattendedMin ?? MONITOR_DEFAULTS.unattendedMin,
    holdClearMin: m.holdClearMin ?? MONITOR_DEFAULTS.holdClearMin,
    realertMin: m.realertMin ?? MONITOR_DEFAULTS.realertMin,
    gpuLowPct: m.gpuLowPct ?? MONITOR_DEFAULTS.gpuLowPct,
    gpuLowFracOfCalib: m.gpuLowFracOfCalib ?? MONITOR_DEFAULTS.gpuLowFracOfCalib,
    // The monitor's own threshold (default 98). limits.maxVramPct is the calibration budget for sizing the model/KV fit
    // (its anti-spill margin) and is no longer reused as an alert threshold.
    vramPct: m.vramPct ?? MONITOR_DEFAULTS.vramPct,
    vramRiseMarginPct: m.vramRiseMarginPct ?? MONITOR_DEFAULTS.vramRiseMarginPct,
    vramBaselineMin: m.vramBaselineMin ?? MONITOR_DEFAULTS.vramBaselineMin,
    crowdVramPct: m.crowdVramPct ?? MONITOR_DEFAULTS.crowdVramPct,
    alertTtlMin: m.alertTtlMin ?? MONITOR_DEFAULTS.alertTtlMin,
    resolveHysteresisPct: m.resolveHysteresisPct ?? MONITOR_DEFAULTS.resolveHysteresisPct,
    crowdTpsFrac: m.crowdTpsFrac ?? MONITOR_DEFAULTS.crowdTpsFrac,
    errRatePct: m.errRatePct ?? MONITOR_DEFAULTS.errRatePct,
    noEditsRatePct: m.noEditsRatePct ?? MONITOR_DEFAULTS.noEditsRatePct,
    rateBaselineFactor: m.rateBaselineFactor ?? MONITOR_DEFAULTS.rateBaselineFactor,
    ctxExceededMax: m.ctxExceededMax ?? MONITOR_DEFAULTS.ctxExceededMax,
    kvAdmissionMax: m.kvAdmissionMax ?? MONITOR_DEFAULTS.kvAdmissionMax,
    queueWaitMaxMin: m.queueWaitMaxMin ?? MONITOR_DEFAULTS.queueWaitMaxMin,
    stuckMin: m.stuckMin ?? MONITOR_DEFAULTS.stuckMin,
    restartsMax: m.restartsMax ?? MONITOR_DEFAULTS.restartsMax,
    ramPct: m.ramPct ?? MONITOR_DEFAULTS.ramPct,
    diskFreeGB: m.diskFreeGB ?? MONITOR_DEFAULTS.diskFreeGB,
    pollingMax: m.pollingMax ?? MONITOR_DEFAULTS.pollingMax,
    sourceReadsMax: m.sourceReadsMax ?? MONITOR_DEFAULTS.sourceReadsMax,
    handShareMax: m.handShareMax ?? MONITOR_DEFAULTS.handShareMax,
    testFailMax: m.testFailMax ?? MONITOR_DEFAULTS.testFailMax,
    throttleReasons: m.throttleReasons ?? MONITOR_DEFAULTS.throttleReasons,
    softThrottleReasons: m.softThrottleReasons ?? MONITOR_DEFAULTS.softThrottleReasons,
  };
}

// severityRank(s) -> ok=0, watch=1, act=2
function severityRank(s) {
  const map = { ok: 0, watch: 1, act: 2 };
  return map[s] ?? 0;
}

// worst(findings) -> 'ok'|'watch'|'act'
function worst(findings) {
  if (!findings || findings.length === 0) return 'ok';
  return findings.reduce((best, f) => {
    const cur = severityRank(f.sev);
    const bestRank = severityRank(best);
    return cur > bestRank ? f.sev : best;
  }, 'ok');
}

// rollRates(base, taskStats, alpha=0.3) -> new base.taskRates {errPct, noEditsPct}
// first window sets value directly; no taskRates yet means no baseline
function rollRates(base, taskStats, alpha = 0.3) {
  const total = taskStats?.total ?? 0;
  const error = taskStats?.error ?? 0;
  const timeout = taskStats?.timeout ?? 0;
  const truncated = taskStats?.truncated ?? 0;
  const noEdits = taskStats?.noEdits ?? 0;

  // No tasks in this window: keep the existing baseline (may be undefined)
  if (total <= 0) return { taskRates: base?.taskRates };

  const newErr = (error + timeout + truncated) / total * 100;
  const newNoEdits = noEdits / total * 100;
  const prev = base?.taskRates;

  // First window sets the value directly
  if (prev == null) return { taskRates: { errPct: newErr, noEditsPct: newNoEdits } };

  // Exponential average
  return {
    taskRates: {
      errPct: (1 - alpha) * (prev.errPct ?? 0) + alpha * newErr,
      noEditsPct: (1 - alpha) * (prev.noEditsPct ?? 0) + alpha * newNoEdits,
    },
  };
}

// crowdingOptions(snap, o) -> Option[]
function crowdingOptions(snap, o) {
  const options = [];
  // wait (cmd '')
  options.push({ label: 'wait', cmd: '' });
  // pause new tasks
  options.push({ label: 'pause', cmd: 'lc server hold --minutes 30' });
  // shrink pool: N = max(8192, maxActiveTasks * p95TaskCtx) rounded up to multiple of 1024
  const maxActiveTasks = snap?.maxActiveTasks ?? null;
  const p95TaskCtx = snap?.p95TaskCtx ?? null;
  if (maxActiveTasks != null && p95TaskCtx != null) {
    const N = Math.ceil(Math.max(8192, maxActiveTasks * p95TaskCtx) / 1024) * 1024;
    options.push({ label: 'shrink', cmd: `lc server drain-restart --ctx ${N}` });
  }
  // lower concurrency: M = max(1, floor(maxActiveTasks / 2))
  if (maxActiveTasks != null) {
    const M = Math.max(1, Math.floor(maxActiveTasks / 2));
    options.push({ label: 'lower', cmd: `lc config set coordination.maxActiveTasks ${M}` });
  }
  // regrow when free: C = ctxNow
  const ctxNow = snap?.ctxNow ?? null;
  if (ctxNow != null) {
    options.push({ label: 'regrow', cmd: `lc server drain-restart --ctx ${ctxNow}` });
  }
  // release
  options.push({ label: 'release', cmd: 'lc server release' });
  return options;
}

// runChecks(snap, o, base={}) -> array of findings
// Every field of snap is optional; missing (null/undefined) skips check
function runChecks(snap, o, base = {}) {
  const findings = [];

  // gpu-low: tasksRunning >= 2 and gpuUtilPct < o.gpuLowPct, or < o.gpuLowFracOfCalib * calibUtilPct -> watch
  const gpuUtilPct = snap?.gpuUtilPct ?? null;
  const calibUtilPct = snap?.calibUtilPct ?? null;
  const tasksRunning = snap?.tasksRunning ?? null;
  if (tasksRunning != null && tasksRunning >= 2 && gpuUtilPct != null) {
    const belowPct = gpuUtilPct < o.gpuLowPct;
    const belowFrac = calibUtilPct != null && gpuUtilPct < o.gpuLowFracOfCalib * calibUtilPct;
    if (belowPct || belowFrac) {
      findings.push({
        key: 'gpu-low',
        sev: 'watch',
        title: 'GPU utilization low while tasks running',
        evidence: [
          `tasksRunning: ${tasksRunning}`,
          `gpuUtilPct: ${gpuUtilPct}`,
          `gpuLowPct threshold: ${o.gpuLowPct}`,
          calibUtilPct != null ? `calibUtilPct: ${calibUtilPct} (frac threshold: ${o.gpuLowFracOfCalib * calibUtilPct})` : '',
        ].filter(Boolean),
        options: [],
      });
    }
  }

  // vram-high: vramUsedMB / vramTotalMB * 100 > o.vramPct -> act
  const vramUsedMB = snap?.vramUsedMB ?? null;
  const vramTotalMB = snap?.vramTotalMB ?? null;
  if (o.vramPct != null && vramUsedMB != null && vramTotalMB != null && vramTotalMB > 0) {
    const vramPct = snap.vramPct ?? (vramUsedMB / vramTotalMB) * 100;
    if (vramPct > o.vramPct) {
      findings.push({
        key: 'vram-info',
        sev: 'info', // never wakes a waiting manager, never blocks the fill gate
        title: 'VRAM usage above info threshold',
        evidence: [
          `vramUsedMB: ${vramUsedMB}`,
          `vramTotalMB: ${vramTotalMB}`,
          `vramPct: ${vramPct.toFixed(1)}`,
          `threshold: ${o.vramPct}%`,
        ],
        options: [],
      });
    }
  }

  // vram-rise: used% above the post-start baseline (snap.vramBasePct) by o.vramRiseMarginPct -> act
  if (snap?.vramBasePct != null && vramUsedMB != null && vramTotalMB > 0) {
    const vramPct = snap.vramPct ?? (vramUsedMB / vramTotalMB) * 100;
    if (vramPct > snap.vramBasePct + o.vramRiseMarginPct) {
      findings.push({
        key: 'vram-rise',
        sev: 'act',
        title: 'VRAM usage rose above the post-start baseline',
        evidence: [`vramPct: ${vramPct.toFixed(1)}`, `baseline: ${snap.vramBasePct.toFixed(1)}% (+${o.vramRiseMarginPct} allowed)`, `vramProcs: ${(snap.vramProcs ?? []).map((p) => `${p.name || 'unnamed'}:${p.mb}MB`).join('; ') || 'none'}`],
        options: [],
      });
    }
  }

  // cuda-error: a CUDA error / out-of-memory line written to the server log since the last server start -> act
  if ((snap?.cudaErrors ?? 0) > 0) {
    findings.push({
      key: 'cuda-error',
      sev: 'act',
      title: 'CUDA error or out-of-memory in the server log',
      evidence: [`cudaErrors since server start: ${snap.cudaErrors}`, 'see logs/server.log; restart with lc stop && lc start'],
      options: [],
    });
  }

  // vram-crowding: vram used pct >= o.crowdVramPct AND decodeTps != null AND calibTps > 0 AND decodeTps < o.crowdTpsFrac * calibTps -> act
  const decodeTps = snap?.decodeTps ?? null;
  const calibTps = snap?.calibTps ?? null;
  const vramProcs = snap?.vramProcs ?? [];
  if (vramUsedMB != null && vramTotalMB != null && vramTotalMB > 0 && decodeTps != null && calibTps > 0) {
    const vramPct = snap.vramPct ?? (vramUsedMB / vramTotalMB) * 100;
    if (vramPct >= o.crowdVramPct && decodeTps < o.crowdTpsFrac * calibTps) {
      // Sort vramProcs desc by mb, non-llama marked first
      const sortedProcs = vramProcs
        .map(p => ({ ...p, isLlama: p.name?.toLowerCase().includes('llama') ?? false }))
        .sort((a, b) => b.mb - a.mb);
      // Separate non-llama and llama
      const nonLlama = sortedProcs.filter(p => !p.isLlama);
      const llama = sortedProcs.filter(p => p.isLlama);
      const procStr = [...nonLlama, ...llama].map(p => `${p.name || 'unnamed'} (pid ${p.pid}): ${p.mb}MB`).join('; ');

      findings.push({
        key: 'vram-crowding',
        sev: 'act',
        title: 'VRAM crowding with decode slowdown',
        evidence: [
          `vramUsedMB: ${vramUsedMB} / ${vramTotalMB} (${vramPct.toFixed(1)}%)`,
          `decodeTps: ${decodeTps} vs calibTps: ${calibTps} (threshold: ${o.crowdTpsFrac * calibTps})`,
          `vramProcs: ${procStr || 'none'}`,
          ...(snap?.crowdingMin != null ? [`crowdingMin: ${snap.crowdingMin}`] : []),
        ],
        options: crowdingOptions(snap, o),
      });
    }
  }

  // throttle: a hard reason (o.throttleReasons) -> act; a soft reason (o.softThrottleReasons, e.g. sw_power_cap) -> act
  // only with a measured decode collapse (decodeTps < o.crowdTpsFrac * calibTps); soft reason alone -> nothing.
  const throttle = snap?.throttle ?? [];
  const hard = throttle.filter(t => o.throttleReasons.includes(t));
  const soft = throttle.filter(t => (o.softThrottleReasons || []).includes(t));
  const slowDecode = decodeTps != null && calibTps > 0 && decodeTps < o.crowdTpsFrac * calibTps;
  if (hard.length || (soft.length && slowDecode)) {
    findings.push({
      key: 'throttle',
      sev: 'act',
      title: 'Server throttled',
      evidence: [
        `throttle reasons: ${throttle.join(', ') || 'unknown'}`,
        `active reasons matching policy: ${[...hard, ...(slowDecode ? soft : [])].join(', ')}`,
        ...(soft.length && slowDecode ? [`decodeTps: ${decodeTps} vs calibTps: ${calibTps} (threshold: ${o.crowdTpsFrac * calibTps})`] : []),
      ],
      options: [
        { label: 'wait', cmd: '' },
        { label: 'hold', cmd: 'lc server hold' },
        ...(tasksRunning != null ? [{ label: 'lower', cmd: `lc config set coordination.maxActiveTasks ${Math.max(1, Math.floor(tasksRunning / 2))}` }] : []),
      ],
    });
  }

  // server-restarts: serverRestarts > o.restartsMax -> act
  const serverRestarts = snap?.serverRestarts ?? null;
  if (serverRestarts != null && serverRestarts > o.restartsMax) {
    findings.push({
      key: 'server-restarts',
      sev: 'act',
      title: 'Server crash loop detected',
      evidence: [
        `serverRestarts: ${serverRestarts}`,
        `threshold: ${o.restartsMax}`,
      ],
      options: [
        { label: 'hold', cmd: 'lc server hold --minutes 30' },
        { label: 'logs', cmd: 'read logs/server.log' },
      ],
    });
  }

  // server-down: serverUp === false and tasksQueued > 0 -> act
  const serverUp = snap?.serverUp ?? null;
  const tasksQueued = snap?.tasksQueued ?? null;
  if (serverUp === false && tasksQueued != null && tasksQueued > 0) {
    findings.push({
      key: 'server-down',
      sev: 'act',
      title: 'Server down with queued tasks',
      evidence: [
        `serverUp: false`,
        `tasksQueued: ${tasksQueued}`,
      ],
      options: [{ label: 'start', cmd: 'lc start' }],
    });
  }

  // drift: driftMsg truthy -> watch
  const driftMsg = snap?.driftMsg ?? null;
  if (driftMsg) {
    findings.push({
      key: 'drift',
      sev: 'watch',
      title: 'Drift detected',
      evidence: [driftMsg],
      options: [],
    });
  }

  // kv-admission: kvAdmissionFailures >= o.kvAdmissionMax -> watch
  // ctx-exceeded: ctxExceeded > o.ctxExceededMax -> watch
  const kvAdmissionFailures = snap?.kvAdmissionFailures ?? null;
  const ctxExceeded = snap?.ctxExceeded ?? null;
  if (kvAdmissionFailures != null && kvAdmissionFailures >= o.kvAdmissionMax) {
    findings.push({
      key: 'kv-admission',
      sev: 'watch',
      title: 'KV admission failures',
      evidence: [
        `kvAdmissionFailures: ${kvAdmissionFailures}`,
        `threshold: ${o.kvAdmissionMax}`,
      ],
      options: [],
    });
  }
  if (ctxExceeded != null && ctxExceeded > o.ctxExceededMax) {
    findings.push({
      key: 'ctx-exceeded',
      sev: 'watch',
      title: 'Context exceeded too often',
      evidence: [
        `ctxExceeded: ${ctxExceeded}`,
        `threshold: ${o.ctxExceededMax}`,
      ],
      options: [],
    });
  }

  // task-errors and task-noedits: taskStats and base.taskRates
  const taskStats = snap?.taskStats ?? null;
  if (taskStats != null && taskStats.total >= 4) {
    const errPct = (taskStats.error + taskStats.timeout + taskStats.truncated) / taskStats.total * 100;
    const noEditsPct = taskStats.noEdits / taskStats.total * 100;
    const baseErr = base?.taskRates?.errPct ?? 0;
    const baseNoEdits = base?.taskRates?.noEditsPct ?? 0;

    if (errPct >= o.errRatePct && errPct >= o.rateBaselineFactor * baseErr) {
      findings.push({
        key: 'task-errors',
        sev: 'watch',
        title: 'Task error rate high',
        evidence: [
          `taskStats: total=${taskStats.total}, error=${taskStats.error}, timeout=${taskStats.timeout}, truncated=${taskStats.truncated}, noEdits=${taskStats.noEdits}`,
          `errPct: ${errPct.toFixed(1)}%`,
          `errRatePct threshold: ${o.errRatePct}%`,
          `baseline errPct: ${baseErr.toFixed(1)}%`,
          `rateBaselineFactor: ${o.rateBaselineFactor}`,
        ],
        options: [],
      });
    }
    if (noEditsPct >= o.noEditsRatePct && noEditsPct >= o.rateBaselineFactor * baseNoEdits) {
      findings.push({
        key: 'task-noedits',
        sev: 'watch',
        title: 'Task no-edits rate high',
        evidence: [
          `taskStats: total=${taskStats.total}, error=${taskStats.error}, timeout=${taskStats.timeout}, truncated=${taskStats.truncated}, noEdits=${taskStats.noEdits}`,
          `noEditsPct: ${noEditsPct.toFixed(1)}%`,
          `noEditsRatePct threshold: ${o.noEditsRatePct}%`,
          `baseline noEditsPct: ${baseNoEdits.toFixed(1)}%`,
          `rateBaselineFactor: ${o.rateBaselineFactor}`,
        ],
        options: [],
      });
    }
  }

  // queue-wait: queueWaitMaxMin > o.queueWaitMaxMin -> watch
  // stuck: stuckMin (max minutes a running task has had no tokens) > o.stuckMin -> watch
  const queueWaitMaxMin = snap?.queueWaitMaxMin ?? null;
  const stuckMin = snap?.stuckMin ?? null;
  if (queueWaitMaxMin != null && queueWaitMaxMin > o.queueWaitMaxMin) {
    findings.push({
      key: 'queue-wait',
      sev: 'watch',
      title: 'Queue wait time high',
      evidence: [
        `queueWaitMaxMin: ${queueWaitMaxMin}`,
        `threshold: ${o.queueWaitMaxMin}`,
      ],
      options: [],
    });
  }
  if (stuckMin != null && stuckMin > o.stuckMin) {
    findings.push({
      key: 'stuck',
      sev: 'watch',
      title: 'Running task stuck',
      evidence: [
        `stuckMin: ${stuckMin}`,
        `threshold: ${o.stuckMin}`,
      ],
      options: [],
    });
  }

  // claims: claimsExpired non-empty or claimsOrphaned non-empty -> watch
  const claimsExpired = snap?.claimsExpired ?? [];
  const claimsOrphaned = snap?.claimsOrphaned ?? [];
  if (claimsExpired.length > 0 || claimsOrphaned.length > 0) {
    findings.push({
      key: 'claims',
      sev: 'watch',
      title: 'Expired or orphaned claims',
      evidence: [
        `claimsExpired: ${claimsExpired.length}`,
        `claimsOrphaned: ${claimsOrphaned.length}`,
      ],
      options: [],
    });
  }

  // lead-behaviour: chat stats list any over thresholds -> watch
  const chat = snap?.chat ?? [];
  if (chat.length > 0) {
    for (const c of chat) {
      const agent = c.agent ?? 'unknown';
      const violations = [];
      if (c.polling != null && c.polling > o.pollingMax) violations.push(`polling: ${c.polling} > ${o.pollingMax}`);
      if (c.sourceReads != null && c.sourceReads > o.sourceReadsMax) violations.push(`sourceReads: ${c.sourceReads} > ${o.sourceReadsMax}`);
      if (c.handShare != null && c.handShare > o.handShareMax) violations.push(`handShare: ${c.handShare} > ${o.handShareMax}`);
      if (violations.length > 0) {
        findings.push({
          key: 'lead-behaviour',
          sev: 'watch',
          title: `Lead ${agent} over limits`,
          evidence: [
            `agent: ${agent}`,
            `polling: ${c.polling ?? 'N/A'} (max: ${o.pollingMax})`,
            `sourceReads: ${c.sourceReads ?? 'N/A'} (max: ${o.sourceReadsMax})`,
            `handShare: ${c.handShare ?? 'N/A'} (max: ${o.handShareMax})`,
            ...violations,
          ],
          options: [],
        });
      }
    }
  }

  // test-failures: testFailures >= o.testFailMax -> watch
  // allow-violations: outsideAllow non-empty -> watch
  const testFailures = snap?.testFailures ?? null;
  const outsideAllow = snap?.outsideAllow ?? [];
  if (testFailures != null && testFailures >= o.testFailMax) {
    findings.push({
      key: 'test-failures',
      sev: 'watch',
      title: 'Test failures high',
      evidence: [
        `testFailures: ${testFailures}`,
        `threshold: ${o.testFailMax}`,
      ],
      options: [],
    });
  }
  if (outsideAllow.length > 0) {
    findings.push({
      key: 'allow-violations',
      sev: 'watch',
      title: 'Outside allow violations',
      evidence: [
        `outsideAllow: ${outsideAllow.join(', ')}`,
      ],
      options: [],
    });
  }

  // ram: ramPct > o.ramPct -> watch
  // disk: diskFreeGB < o.diskFreeGB -> watch
  const ramPct = snap?.ramPct ?? null;
  const diskFreeGB = snap?.diskFreeGB ?? null;
  if (ramPct != null && ramPct > o.ramPct) {
    findings.push({
      key: 'ram',
      sev: 'watch',
      title: 'RAM usage high',
      evidence: [
        `ramPct: ${ramPct}`,
        `threshold: ${o.ramPct}`,
      ],
      options: [],
    });
  }
  if (diskFreeGB != null && diskFreeGB < o.diskFreeGB) {
    findings.push({
      key: 'disk',
      sev: 'watch',
      title: 'Disk space low',
      evidence: [
        `diskFreeGB: ${diskFreeGB}`,
        `threshold: ${o.diskFreeGB}`,
      ],
      options: [],
    });
  }

  return findings;
}

export {
  MONITOR_DEFAULTS,
  monitorOpts,
  severityRank,
  worst,
  rollRates,
  crowdingOptions,
  runChecks,
};
