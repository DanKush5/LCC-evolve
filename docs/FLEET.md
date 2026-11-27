# Fleet: three PCs sharing lc work

One machine, the **orchestrator**, runs Claude Code and holds the repo, `.lc/`, `.lcmem/` and the workboard. The other
PCs run **`lc worker`**: a small daemon that serves that PC's model and runs CPU jobs (tests, builds, sims) in a synced
copy of the repo. Code: `bin/fleet.mjs` (orchestrator side), `bin/worker.mjs` (daemon), `bin/fleetcli.mjs`
(commands), tests in `test/fleet.test.mjs`. With `fleet.enabled` off (the default), the host handles its own work and enforces its local service policy.

```
 laptop (orchestrator, always on)                 GPU PC 1 (worker)             GPU PC 2 (worker)
 Claude Code, repo, lc, idle watcher   --LAN-->  lc worker :8090               lc worker :8090
   model requests -> least-loaded PC up           -> llama-server 127.0.0.1     -> llama-server (Vulkan) 127.0.0.1
   lc sh "npm run ..." -> best awake CPU          -> jobs in fleet-ws/<repo>     -> jobs in fleet-ws/<repo>
   Wake-on-LAN when work waits                    "AI worker - STOP now" icon    "AI worker - STOP now" icon
```

## Availability and power

| Setting | Default | Where to edit |
|---|---|---|
| Daily LC service window | 08:00–23:00 every day | Power & idle on each PC. The Fleet editor also has a routing window per machine. |
| Drain before cutoff | 10 minutes (22:50 by default) | Power & idle or Fleet machine settings |
| Daily minutes of active LC work | 0 (unlimited) | Power & idle or Fleet machine settings |
| Windows sleep after inactivity | Enabled, 30 minutes minimum | Power & idle |

The local window uses that PC's civil time. The routing window uses the orchestrator's civil time. Both must permit dispatch. To change when the worker physically unloads its model, save the worker's own Power & idle settings. Blank hours permit all day. An overnight range such as `22:00-06:00` spans midnight. Reopening makes the machine eligible for on-demand work or wake.

Drain closes admission. An accepted unit can finish beyond the cutoff or the daily limit. The watcher unloads the idle LC model after cutoff. Only the ordinary Windows idle watcher can request host sleep, after its other activity checks. Scheduled cutoff never powers off the PC. A coordinator with queued LC processes stays awake to resume them when capacity returns. An idle worker with no pending work can sleep normally.

Active minutes measure wall time while any metered LC work is in progress on the executing host. Overlapping tasks count once. Queue time and dashboard sampling are free. Usage persists across CLI processes and resets at local midnight. A worker enforces the tighter applicable cap. A local model task can hold admission across its steps. The fleet admits individual requests and CPU jobs, so a later request in a longer task may have to wait or use another PC. These controls cover work admitted through LC. Configure direct clients of an independently started model server separately.

## Monitoring the fleet

The orchestrator’s Activity panel requests one small authenticated `GET /telemetry` summary per enabled worker each minute. Every observed PC samples at five-second intervals. Local timestamps and sample counts show how much of the last five minutes each number covers. The dashboard sends no Wake-on-LAN packets and needs no model. The telemetry endpoint does not update the worker’s last-work timer. After 90 seconds without a viewer request its sampler releases the GPU counter process and timer. A visible dashboard permits the normal 30-minute idle sleep.

## What it does

- **Model routing.** Every model request goes to the least-loaded PC that is up, not paused, big enough for the
  request, and, for images, has vision. `lc` keeps the whole conversation on the orchestrator, so if a PC goes to sleep
  or you press STOP mid-answer, only that one request is lost: it is re-sent to another PC and the task continues.
- **Capacity follows the PCs that are up.** The task cap and KV budget are the sum over usable PCs. With 0 up, tasks
  wait in the queue; they do not fail.
- **CPU jobs run on the desktops.** `lc sh -- "<project test command>"` syncs the working tree (git-visible files only,
  by content hash, so only changed files travel) to the best awake worker. There it runs `npm ci` when
  `package-lock.json` changed, runs the command at below-normal priority, and prints the usual summary (`exit 0 on
  gpu1, ...`). Files the job wrote are listed, not copied back; fetch them with `--pull path[,path]`. `--junit`
  and `--sarif` files are pulled automatically. `--on local` runs on the orchestrator; `--on gpu1` picks a PC. If no
  worker is up and none wakes, the job runs locally (`jobs.route: "auto"`). Only commands starting with `npm`,
  `npx`, `node`, `pnpm` or `yarn` are sent to a worker (`jobs.remoteMatch`); everything else runs where you are.
- **Wake-on-LAN.** When tasks or a job wait and a PC with a `mac` is asleep, the orchestrator wakes it. It wakes
  each PC at most once per 5 min and never during `wake.quietHours` (e.g. `"23:30-07:30"`). `lc fleet wake <pc>`
  bypasses the global quiet period but still respects the machine’s service window and known exhausted budget. A woken worker loads its model on the first request (~10-30 s).
- **Kill switch.** On each worker PC, `lc worker install` puts four icons on the desktop:
  - **STOP now:** unloads the model at once (frees the GPU) and kills running jobs.
  - **pause after current work:** lets running work finish and accepts nothing new.
  - **resume sharing**
  - **status**

  Optional `worker.autoPause`: when another program (a game) uses the GPU 3D engine above 25% for two checks, the
  model unloads. Running jobs finish at low priority. Sharing resumes 3 min after the game exits. The check uses
  Windows GPU counters, so it works on NVIDIA and AMD.
- **Sleep.** Each worker keeps its normal idle watcher. Remote requests and jobs count as work, so the PC stays
  awake while it is used and sleeps 30 min after the last use. The worker daemon survives S3 sleep; after a wake it
  restarts the model and the watcher by itself.

## Monitoring the fleet

The orchestrator’s Activity panel requests one small authenticated `GET /telemetry` summary per enabled worker each minute. Every observed PC samples at five-second intervals. Local timestamps and sample counts show how much of the last five minutes each number covers. The dashboard sends no Wake-on-LAN packets and needs no model. The telemetry endpoint does not update the worker’s last-work timer. After 90 seconds without a viewer request its sampler releases the GPU counter process and timer. A visible dashboard permits the normal 30-minute idle sleep.

## What it does not do (and why)

- **No LiteLLM, no Ollama, no MCP delegation server, no `CLAUDE_CODE_SUBAGENT_MODEL` pointing at the local model.**
  `lc` already is the router and delegation layer. It needs llama-server's `/slots` and context sizes, and the 9B
  model must not drive Claude Code's tool loop (FINDINGS: it is reliable only with no tools and short, fixed formats).
  Claude's own traffic does not go through any proxy.
- **No silent cloud fallback.** With no PC up, work waits. Nothing goes to DeepSeek or a paid API by itself.
- **No "one big VM" over all PCs.** A VM cannot span machines. Pooling happens by routing: model requests go to GPUs,
  CPU jobs to the strongest awake CPU, and state stays on the laptop.
- **Not on the laptop:** embeddings (lc does not use them), OCR (`lc look` judges UI screenshots, which OCR cannot
  do), and tiny utility models on a small laptop GPU (rarely worth the orchestrator's RAM).
- **Test VMs** (`lc vm`, Hyper-V broker) stay on the PC that has the VM broker. Run VM and browser QA work from an agent session on
  that PC.
- **`lc start` on a worker** still works as before (its own model, its own Claude). Do not enable `fleet` on a worker.

## Security

- llama-server stays on `127.0.0.1` with its own key; only the worker port (default 8090) is reachable from outside.
- Every worker request needs the fleet key (`secrets/fleet-key.txt`, same file on every PC). Copy the file; never
  paste the key into a chat.
- Job commands must match `worker.jobs.allow`, and pipes and chaining (`& | ; < > ^ %`) outside double quotes are
  refused. Synced paths are checked to stay inside the workspace (no `..`, no drive letters, no `.git`).
  **Be clear about the limit:** whoever has the key can run your repo's npm scripts on that PC, which is arbitrary
  code. The real protection is the network:
  - set `worker.host` to the PC's LAN IP, not 0.0.0.0;
  - allow only the laptop in the firewall (rule below, created BEFORE the first `lc worker start`);
  - never forward port 8090 on the router (use Tailscale for remote access).
- If Windows ever asks "allow node.exe on networks?", click **Cancel**: allowing it would open every port for every
  node program. Cancel may create a *block* rule for node.exe, which overrides your allow rule. If the laptop can no
  longer reach the worker, delete inbound rules named "Node.js JavaScript Runtime" in `wf.msc` (Inbound Rules).

---

# Setup, step by step

On every PC: Node.js (same major version everywhere) and this kit. Workers also need a llama.cpp build for their GPU (CUDA, Vulkan for AMD/Intel) and the model file; the orchestrator needs neither.

1. Network: wire workers by Ethernet (Wake-on-LAN rarely works over Wi-Fi); give every PC a fixed IP (DHCP reservation); note each worker's MAC (Get-NetAdapter). Optional: Tailscale for remote access; never forward the worker port.
2. Orchestrator: `lc fleet key` creates secrets/fleet-key.txt; copy that FILE to the same path on every worker.
3. Each worker: tune its server section for its VRAM (`lc calibrate`), add a `worker` section to user.json (host = its LAN IP), create the firewall rule (below) BEFORE the first start, enable Wake-on-LAN (BIOS: Wake on LAN / Power On By PCI-E, ErP off; NIC: allow wake + magic packet only), then `lc worker install` and `lc worker start`.
   Firewall (admin PowerShell): New-NetFirewallRule -DisplayName "lc worker (orchestrator only)" -Direction Inbound -Protocol TCP -LocalPort 8090 -RemoteAddress <orchestrator-IP>,100.64.0.0/10 -Program "<path to node.exe>" -Action Allow -Profile Private
4. Orchestrator user.json: { "fleet": { "enabled": true, "useLocal": false, "machines": [ { "name": "gpu1", "host": "192.168.1.20", "mac": "AA:BB:CC:DD:EE:20", "model": { "tasks": 8 }, "jobs": { "rank": 2 } } ], "wake": { "quietHours": "23:30-07:30" } }, "power": { "sleepWhenIdle": false } }. A GPU orchestrator keeps useLocal true.
5. Check: `lc fleet status`, `lc fleet test`, `lc sh -- "npm test"` (prints "on <pc>"), `lc fleet wake <pc>` with that PC asleep.

## Config reference

`fleet` (orchestrator): `enabled`, `useLocal` (this PC's own llama-server is a backend), `local` (`tasks`, `ctx`,
`maxTaskCtx`, `vision`, `weight` for it), `machines[]` (`name`, `host`, `port`=8090, `mac`, `broadcast`,
`wake:false`, `model:{tasks,ctx,maxTaskCtx,vision,weight}|false`, `jobs:{rank}|false`), `probeSec` 10, `downSec`
30, `waitMin` 180, `wake:{enabled, broadcast, port 9, minGapMin 5, waitSec 180, queuedSec 60, quietHours}`,
`jobs:{route auto|remote|local, timeoutSec 1800, batchMB 24, maxFileMB 64, remoteMatch}`.

`worker` (desktops): `host`, `port`, `name`, `keyFile`, `model` (false = jobs only),
`jobs:{enabled, max 2, workspaces "fleet-ws", priority, npmCi, keepLogs, allow[], ignoreDirs[]}`,
`autoPause:{enabled, gpu3dPct 25, samples 2, pollSec 20, resumeAfterMin 3, exclude[]}`.

