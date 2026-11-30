# lc monitor: spec (contract for bin/monitor-checks.mjs, bin/monitor.mjs, bin/monitor-probes.mjs)

A read-only health monitor. The watcher (lc watch, `watchLoop` in bin/lc.mjs) calls `tick` every tick. Every
`monitor.everyBusyMin` minutes of SERVER BUSY time it runs the deterministic checks, optionally a read-only model
pass, and raises alerts. ES modules, node >= 20, no dependencies. Every function takes its inputs (home, now, probes,
runner, notify) as arguments so tests can inject fakes; no module-level state.

## Config `cfg.monitor` (merged over MONITOR_DEFAULTS exported from monitor-checks.mjs)
everyBusyMin 30, baselineEveryHours 3, modelMaxPerDay 6, notifyOwner true, unattendedAction 'none' (owner 2026-11-29: alerts never drain-hold the queue on their own; the manager routes act alerts to the architect; 'hold' is opt-in), unattendedMin 15,
holdClearMin 10, realertMin 60, gpuLowPct 30 (GPU util below this while tasks run), gpuLowFracOfCalib 0.5 (also low
when below this fraction of `calibUtilPct`), vramPct null (vram-high OFF: no VRAM cap, only spill protection via vram-crowding; a number turns the watch on; limits.maxVramPct is NOT used), crowdVramPct 97,
crowdTpsFrac 0.5, errRatePct 25 (ERROR+TIMEOUT+TRUNCATED share of the window's tasks, min 4 tasks), noEditsRatePct 30,
rateBaselineFactor 2 (a rate must also be >= this times the rolling baseline rate), ctxExceededMax 3,
kvAdmissionMax 1, queueWaitMaxMin 20, stuckMin 10, restartsMax 2, ramPct 92, diskFreeGB 5, pollingMax 8 (lead polling
events per chat), sourceReadsMax 10, handShareMax 0.25, testFailMax 3, throttleReasons (hard reasons, act alone; default
['hw_slowdown','sw_thermal','hw_thermal','hw_power_brake']), softThrottleReasons (act only with a decode collapse, decodeTps < crowdTpsFrac * calibTps; default ['sw_power_cap'], the GPU's normal power limit under load).

## monitor-checks.mjs (pure, no I/O)
- `MONITOR_DEFAULTS`, `monitorOpts(cfg)` -> defaults merged with cfg.monitor.
- `runChecks(snap, o, base = {})` -> array of findings `{ key, sev: 'watch'|'act', title, evidence: string[], options?: Option[] }`.
  Option = `{ label, cmd }` (cmd is an exact lc command or '' for "wait"). Every field of `snap` is optional; a missing
  (null/undefined) field skips its check. Findings (key: condition -> sev):
  - `gpu-low`: tasksRunning >= 2 and gpuUtilPct < o.gpuLowPct, or < o.gpuLowFracOfCalib * calibUtilPct -> watch
  - `vram-high`: only when o.vramPct is a number: vramUsedMB / vramTotalMB * 100 > o.vramPct -> watch
  - `vram-crowding`: vram used pct >= o.crowdVramPct AND decodeTps != null AND calibTps > 0 AND decodeTps < o.crowdTpsFrac *
    calibTps -> act. Evidence: used/total MB and %, each process in `vramProcs` [{ name, pid, mb }] sorted desc (non-llama
    marked), decode tok/s vs calibrated, `crowdingMin` (minutes it lasted, if given). options = `crowdingOptions(snap, o)`.
  - `throttle`: `throttle` (array of active reason names) intersects o.throttleReasons, or intersects o.softThrottleReasons while decodeTps < o.crowdTpsFrac * calibTps -> act, options = wait, `lc server hold`,
    `lc config set coordination.maxActiveTasks M` (M = max(1, floor(tasksRunning/2))).
  - `server-restarts`: serverRestarts > o.restartsMax -> act (crash loop), options = `lc server hold --minutes 30`, "read logs/server.log".
  - `server-down`: serverUp === false and tasksQueued > 0 -> act, option `lc start`.
  - `drift`: driftMsg truthy -> watch.
  - `kv-admission`: kvAdmissionFailures >= o.kvAdmissionMax -> watch; `ctx-exceeded`: ctxExceeded > o.ctxExceededMax -> watch.
  - `task-errors`: taskStats {total, error, timeout, truncated, noEdits} (window) and `base.taskRates` {errPct, noEditsPct}
    (rolling baseline; if absent treat as 0): with total >= 4, errPct = (error+timeout+truncated)/total*100 >= o.errRatePct and
    >= o.rateBaselineFactor * base.errPct -> watch; same pattern with noEdits -> `task-noedits`.
  - `queue-wait`: queueWaitMaxMin > o.queueWaitMaxMin -> watch. `stuck`: stuckMin (max minutes a running task has had no
    tokens) > o.stuckMin -> watch.
  - `claims`: claimsExpired (array of "agent file") non-empty or claimsOrphaned (claims of agents with no activity) non-empty -> watch.
  - `lead-behaviour`: chat stats list `chat` [{ agent, polling, sourceReads, handShare }] any over o.pollingMax / o.sourceReadsMax /
    o.handShareMax -> watch, evidence names the agent and numbers.
  - `test-failures`: testFailures >= o.testFailMax -> watch. `allow-violations`: outsideAllow (array "task: file") non-empty -> watch.
  - `ram`: ramPct > o.ramPct -> watch. `disk`: diskFreeGB < o.diskFreeGB -> watch.
- `crowdingOptions(snap, o)` -> Option[]: wait (cmd ''); pause new tasks `lc server hold --minutes 30`;
  shrink the pool `lc server drain-restart --ctx N` with N = max(8192, maxActiveTasks * p95TaskCtx) rounded up to a multiple of
  1024 (only when both numbers are in snap; else omit); lower concurrency `lc config set coordination.maxActiveTasks M`
  (M = max(1, floor(maxActiveTasks / 2)), only when maxActiveTasks known); regrow when free `lc server drain-restart --ctx C`
  with C = current `ctxNow` (only when ctxNow known); finally release `lc server release`.
- `severityRank(s)` ok=0 watch=1 act=2. `worst(findings)` -> 'ok'|'watch'|'act'.
- `rollRates(base, taskStats, alpha = 0.3)` -> new base.taskRates (exponential average of errPct/noEditsPct; first window sets it).

## monitor.mjs
State dir `<home>/state/monitor/`: `state.json`, `alerts.jsonl` (append only; one JSON per line; events
`{ id, ts, sev, key, title, evidence, options, model? }` and `{ ack: id, ts }`), `checks.jsonl` (one line per full check:
`{ ts, sev, keys }`), `waiter.json` (`{ pid, severity, ts }`, heartbeat refreshed every 20 s by `waitAlert`).
state.json: `{ busyMs, lastCheckAt, lastModelAt, model: { day, n }, base: { taskRates }, hold: null | { alertId, at, freeSince }, crowdSince }`.
- `readState(home)`, `writeState(home, s)` (tolerate a missing/corrupt file -> defaults; write atomically via tmp + rename).
- `accrueBusy(state, busy, dtMs)` adds dtMs to busyMs only when busy; `due(state, o)` is busyMs >= o.everyBusyMin * 60000.
- `raise(home, finding, { now, o })` -> alert event or null: id = short random hex; dedupe: an open (unacked) alert with the same key
  is not repeated unless its sev rose or o.realertMin passed since it; appends to alerts.jsonl.
- `openAlerts(home)` -> alert events with no later ack, oldest first. `ack(home, idOrAll, now)` -> number acked.
  `bannerLine(home)` -> '' or `MONITOR: <n> open alert(s), worst <sev>: <first title> (lc monitor log; lc monitor ack <id>)`. Cheap: one small file read.
- `writeAlertsMd(root, alerts)` writes `<root>/.lc/ALERTS.md` (open alerts, or removes the file when none).
- `formatAlert(a)` -> text: header `[<sev>] <title> (id <id>)`, evidence lines, `Options:` numbered `label: cmd`, `Model: ...` when present.
- `waitAlert(home, { severity = 'act', pollMs = 1000, now = Date.now, signal, sleep })` -> Promise<alert|null>: writes waiter.json,
  returns the first UNACKED alert whose rank >= rank(severity) (already open ones count, so a restarted waiter is not blind),
  refreshes the waiter heartbeat, removes waiter.json on exit (also on abort via `signal`, returning null). Prints nothing while waiting.
- `waiterAlive(home, now)` -> true when waiter.json exists with ts newer than 60 s and pid alive.
- `unattended(ctx)` (ctx below): for each open unacked `act` alert older than o.unattendedMin minutes, or any open `act` alert when
  `!waiterAlive` (and older than 1 minute): if o.unattendedAction === 'hold' and state.hold is null and no drain hold exists
  (ctx.readHold() falsy): `ctx.setHold('monitor: <title>')`, state.hold = { alertId, at, freeSince: null }, notify owner.
  Clearing: when state.hold is set and the finding with that alert's key is no longer present in the latest fast check, set
  freeSince (once); when freeSince is older than o.holdClearMin minutes call `ctx.clearHold()` only if `ctx.readHold()` has
  `by === 'monitor'`, append an `{ ack }` event for the alert, state.hold = null. A hold set by someone else is never touched.
  The monitor never restarts, resizes or edits anything else.
- `tick(ctx)` where ctx = `{ home, cfg, now, busy, dtMs, probes, runner, notify, setHold, readHold, clearHold, repos, improveAdd }`:
  1. accrue busy time; 2. FAST check every tick: `probes.fast()` -> partial snap (gpu util, vram, procs, decode tps, throttle,
  tasksRunning); run only the checks `vram-crowding`, `throttle` on it (crowdSince tracks how long crowding has lasted ->
  crowdingMin); raise act findings; 3. `unattended(ctx)`; 4. if `due(state)`: `check(ctx, { reason: 'interval' })`.
- `check(ctx, { force, model })` -> `{ sev, findings, alerts, modelText }`: snap = `{...fast, ...await probes.full()}`; findings =
  runChecks; raise each (watch+act); rollRates; writes alerts.md for each repo in ctx.repos for open alerts; toasts for `act` when
  o.notifyOwner (`notify(title, body)`); model pass (below); busyMs = 0, lastCheckAt = now; append checks.jsonl.
- Model pass `modelPass(ctx, evidence)`: runs when findings non-empty OR `force`/`model` flag OR now - lastModelAt >=
  baselineEveryHours AND the daily budget (state.model.day === today, n < o.modelMaxPerDay) allows; calls
  `runner({ role: 'checker', prompt, cwd: home, tools: 'none', timeoutMs: 180000 })` (runner defaults to `runAgent` from
  ./agentcli.mjs; NEVER pass edit tools, commands or another `tools` value). Prompt: compact evidence text only (the findings,
  numbers, per-agent chat digest excerpts from ctx.probes.chatDigest, `ctx.probes.changes` summary), asks for
  `SEVERITY: ok|watch|act` first line then <= 8 lines: what is wrong, evidence, suggested action for the architect.
  Parse the first line; clamp text to 8 lines / 1200 chars; attach `model` to the newest alert of this check (or, if no
  findings and the answer is watch/act, raise key `model-read`); call `ctx.improveAdd({ from: 'monitor', text })` when given and sev != ok.
  Runner failure = recorded in checks.jsonl, never an alert. Count n only when the runner was called.
- `notifyOwner(title, body)` default notifier: Windows balloon via `powershell -NoProfile -Command` using System.Windows.Forms
  NotifyIcon (fallback `msg * /TIME:30 "<text>"`); detached, failures swallowed; text is passed via an environment variable, never interpolated into the command.
- `main(argv, ctx)` CLI: `lc monitor` / `--now` (force full check, print findings), `--model` (force model pass), `log [--n 20]`
  (last alerts formatted + last checks), `ack <id|all>`, `status` (busy minutes until next check, open alerts, waiter, hold, model calls today),
  `--wait-alert [--severity act|watch]` (waitAlert, then print formatAlert and exit 0; exit 2 on abort).

## monitor-probes.mjs
`defaultProbes({ home, cfg, repos, run })` -> `{ fast, full, chatDigest, changes }` (all async, never throw: any failure returns null for that field; `run`
= injectable command runner for nvidia-smi / powershell, default execFile with windowsHide and 10 s timeout).
- `fast()` -> `{ gpuUtilPct, vramUsedMB, vramTotalMB, vramProcs, throttle, decodeTps, tasksRunning, calibUtilPct, calibTps, maxActiveTasks, ctxNow, p95TaskCtx }`:
  one `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,clocks_throttle_reasons.active --format=csv,noheader,nounits`
  (the throttle value is a hex bitmask like 0x0000000000000004: decode bits 0x4 sw_power_cap, 0x8 hw_slowdown, 0x20 sw_thermal,
  0x40 hw_thermal, 0x80 hw_power_brake; ignore 0x1 idle, 0x2 app clocks, 0x10 sync boost);
  `nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits` (on Windows the list may be empty or
  `[N/A]` memory: keep the process, mb 0); decodeTps = mean of the last 5 generation lines in `<home>/logs/server.log`
  matching `/^\s*eval time\b.*?([\d.]+) tokens per second/` (do NOT match `prompt eval time`); tasksRunning = count of running entries from
  `coord.queueState(home, maxAgeMs)`; calib values from `<home>/state/calibration.json` if it exists (fields `utilPct`, `tps`, ctx etc. may be
  missing: null); maxActiveTasks from cfg.coordination.maxActiveTasks; ctxNow from cfg.server.ctx (or null).
- `full()` -> `{ ramPct, diskFreeGB, serverUp, serverRestarts, kvAdmissionFailures, ctxExceeded, taskStats, queueWaitMaxMin, stuckMin,
  claimsExpired, claimsOrphaned, testFailures, outsideAllow, chat, driftMsg, tasksQueued }`: ramPct from os.totalmem/freemem; diskFreeGB from
  fs.statfsSync(home); server.log tail (last 512 KB): count `exceeds the available context size` -> ctxExceeded, KV admission refusals
  (lines containing `failed to find a memory slot` or `kv admission`, case-insensitive) -> kvAdmissionFailures; serverPid = pid in `<home>/logs/server.pid` (null if missing; monitor.mjs check() compares it
  with state.lastServerPid and on a change pushes now into state.restarts and sets snap.serverRestarts = number of state.restarts entries in the last 60 min (older dropped); null pids -> no change);
  taskStats from every `<repo>/.lc/*/*/*.result.json` whose mtime is newer than the last check (JSON field `status`: counts error=ERROR/FAIL,
  timeout=TIMEOUT, truncated=TRUNCATED, noEdits=NO_EDITS, total all); queue wait / stuck from queueState entries (fields vary: use
  `queuedAt`/`startedAt`/`lastActivity` if present, else skip); claims from the repo boards (`coord.boardPaths(root)` JSON, claim `lastSeen`
  older than cfg.coordination.claimTtlMin = expired); chat stats via `digest` from ./chatlog.mjs over `listFinishedChats` when available
  (skip silently otherwise); `driftMsg` via an injected `cfg`-free callback `ctx.drift` (the lc.mjs glue passes serverDrift); others null when unknown.
- `chatDigest()` -> short text per agent (<= 6 lines each); `changes()` -> `lc changes --since <last> --analyze` summary text per repo
  (run via `run(process.execPath, [lcPath, 'changes', ...])`, 60 s timeout) or null.

## File split (final)
- bin/monitor.mjs: MONITOR state + alerts API only: readState, writeState, accrueBusy, due, raise, openAlerts, ack, bannerLine,
  writeAlertsMd, formatAlert, waitAlert, waiterAlive, notifyOwner, registerRepo(home, root)/readRepos(home) (state/monitor/repos.json).
  Re-exports `monitorOpts` from ./monitor-checks.mjs.
- bin/monitor-run.mjs: unattended, tick, check, modelPass, main (imports ./monitor.mjs, ./monitor-checks.mjs, ./monitor-probes.mjs,
  ./agentcli.mjs runAgent). `main(argv, ctx)` is what lc.mjs calls for `lc monitor ...`; ctx supplies home, cfg, setHold/readHold/clearHold.

## File split v2 (supersedes "File split (final)"; each file is small, written by a separate task)
- bin/monitor-checks.mjs: done (pure checks).
- bin/monitor.mjs: readState, writeState, accrueBusy, due, registerRepo, readRepos, raise, openAlerts, ack, bannerLine, writeAlertsMd,
  formatAlert (+ re-export monitorOpts). Imports only ./monitor-checks.mjs.
- bin/monitor-wait.mjs: waitAlert, waiterAlive, notifyOwner. Imports only node builtins (it reads alerts.jsonl itself with a tiny local
  reader that returns open unacked alerts; same file format as monitor.mjs).
- bin/monitor-model.mjs: `modelPass(ctx, evidence)` (model pass incl. budget, prompt, parse, attach, improveAdd). Imports ./agentcli.mjs runAgent lazily as default runner, and ./monitor.mjs readState/writeState/raise.
- bin/monitor-hold.mjs: `unattended(ctx, snapFast)` (hold set/clear). Imports ./monitor.mjs and ./monitor-wait.mjs.
- bin/monitor-run.mjs: `tick(ctx)` and `check(ctx, opts)`. Imports the above.
- bin/monitor-cli.mjs: `main(argv, ctx)`. Imports the above.
- bin/monitor-probes.mjs: pure parsers + helpers only (parseThrottle, parseGpuCsv, parseComputeApps, decodeTpsFromLog, countLogHits, taskStatsFromResults, tailFile(path, bytes)).
- bin/monitor-probes-run.mjs: `defaultProbes(...)` with fast/full/chatDigest/changes, using the parsers.
