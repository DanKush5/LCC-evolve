---
name: test-vms
description: The isolated Hyper-V test VMs on this machine (lc vm, run through the admin-installed VM broker; this user has no Hyper-V rights) and the local model's sandboxed browser, which runs only inside them. Use whenever a task involves creating, starting, resetting, logging into, copying files to/from, or troubleshooting test VMs; runtime/driver testing or red-team attacks inside a VM; browser testing by the local model (role browsertest, builds of local/staged changes inside a VM); the VM login or password; the base image; or Hyper-V setup. Points to the full guide and states the rules.
---

# Test VMs (lc vm)

Read `{{LC_HOME}}/vm/README.md` first: how the broker locks things down, where everything is,
accounts, one-time setup, every command, limits, rebuilding the base, troubleshooting, the model's browser (section 9).

Quick facts:
- Since 2026-11-08 ALL Hyper-V work goes through the VM broker (scheduled task `lc-vmbroker`, account `lcvmsvc`,
  the only member of "Hyper-V Administrators"). This user (the current user, so you and lc) has NO Hyper-V rights: Hyper-V
  cmdlets fail with access denied by design. Use `lc vm ...`; never try to get around it.
- The broker's code and limits are admin-owned (`C:\ProgramData\lc-vmbroker\app`); changes = edit `vm/broker/`
  and ask the owner to re-run `vm/broker/install-broker.ps1` elevated. Never ask for that just to dodge a refusal.
  The broker's endpoint file holds its token: never print it.
- Base image `C:\lc-vms\base\win-base.vhdx` (Windows 11 Enterprise LTSC evaluation, built 2026-11-08, expires ~90
  days later: rebuild before ~2027-02-06 with destroy all lc VMs, `lc vm base --delete`, `lc vm base --iso
  C:\lc-vms\iso\<file>.iso`, progress `lc vm base --log`).
- Guest login `lcadmin`: held only by the broker (`C:\ProgramData\lc-vmbroker\data`, unreadable for the current user).
  Nobody needs it; there is no command to show it.
- Each VM: differencing disk, no network, no GPU, no devices/extra disks, 20% host CPU, 4 GB, test signing,
  `clean` checkpoint; re-checked after every lifecycle step and every 5 s while running (violations removed, VM
  turned off). Create ~12 s, reset ~4 s, `lc vm start` waits until the guest answers.

The local model's browser (only inside a VM; guide section 9):
- Prepare once: `lc vm create web1`, `lc vm browser-prep web1 --repo <project>` (browser kit, npm, the project's
  node_modules keyed by its lockfile; self-test; becomes the clean checkpoint). Re-run after a lockfile change.
- Task: `role: browsertest`, `vm: web1`, `serve: dist`, plus `build: build` to build the CURRENT working tree inside
  the VM (no host build needed), plus optional `with: <task.md>` to overlay a worker's staged, unapplied edits
  (test before `lc apply`). Build errors go to the model. The VM resets after each task.
- Live mode (hot reload): `lc vm live start web1 --repo <project>` (dev server inside the VM), tasks with `live: on`
  (sync changed files first, attach, run in parallel, no reset); `lc vm live sync|status|stop web1`.
- `lc vm start web1` and `lc vm open web1 --agent <agent>` before running; `lc vm stop web1` after.

Check sandbox (local workers run their own checks; since 2026-11-09):
- `lc vm check-prep <vm> --repo <project>` (after browser-prep) registers a running VM as the project's shared check
  sandbox: `slotsPerVm` (8) workspaces (at most `maxRunsPerVm` = 3 commands run at once per VM; the rest queue) C:\lc\ws\<n>, code files synced by content hash, node_modules linked. Coder/fixer/
  tester tasks then run their checks there automatically (repo typecheck by default, `check:` in the task) and repair
  from the output with a `run_command` tool. No lease needed (any agent's tasks use the pool). `lc vm check-status`.
- Idle check/live VMs are STOPPED by the lc watcher after `check.idleStopMin` (5) minutes without use and started again automatically by the next check or live browser task (the live dev server is restarted too). Never reset them mid-wave (lc vm reset / live stop / build-mode browser tests,
  which lc refuses on a check VM; live mode is fine). Two check VMs = 8 slots, each VM needs ~4 GB + 6 GB free RAM.

Rules:
1. Always `lc vm status` first and respect its verdict; never ask to raise limits to get around a refusal.
2. Only {{HARNESS}} agents (and the human) manage VMs; the local model only works inside a VM leased to its agent
   (`lc vm open <name> --agent <agent>`, task with `vm: <name>`, role `vmtest`, `browsertest` or `attacker`).
   PURPOSE: the VMs are the LOCAL MODEL's playground. Only the LIFECYCLE (create/start/stop/destroy/lease) is reserved to {{HARNESS}} agents; the VMs exist so the local model can do anything it needs inside them: run and revise its own code and tests, run browsers, scan, attack (no network, no GPU, clean checkpoint). {{HARNESS}} agents themselves have no need for VMs. Never execute local-model-written code on the host unrestricted: use a leased VM (default executor for run-and-revise loops and eval harness runs); a host-restricted executor (Node `--permission`, sandbox dir only, no network, no child processes, scrubbed env) is only a defence for graders that must run on the host.
3. Files move with `lc vm copy-in/copy-out` (or the browsertest task flow) only.
4. Destroy or stop VMs you created when the work is done (`lc vm close`, `lc vm stop`/`destroy`); check `lc vm status`.
5. When printing guest file contents, filter out secrets (count matches instead of printing answer files etc.).

- Memory: the broker gives VMs DYNAMIC memory (start 2 GB, shrink to 1 GB when idle, grow to 6 GB under load; admission needs start size + reserve) once the owner re-runs vm/broker/install-broker.ps1 elevated. VMs whose clean checkpoint was taken before that keep fixed memory until recreated (destroy, create, browser-prep, check-prep).
- Workers in check sandboxes and VM tasks have a `wait` tool (1-120 s) for asynchronous things (reloads, background processes).
