# Testing tools, VMs and browser checks (shared)

Read this when a task involves test VMs, browser checks, mocks, vision or sims run by the local model. Full test plans: TESTING-PLAYBOOK.md. VM setup/passwords: skill `test-vms`. Security testing: skill `redteam`.

- Tools: `lc sh --junit/--sarif` compact results; `lc mock` fake remote APIs; `lc browse` declarative browser checks (host, localhost only); `lc vision on` + `lc look` screenshot questions (turn off after).
- VMs: every action goes through the admin-installed VM broker (no Hyper-V rights by design; never try Hyper-V cmdlets). Only {{HARNESS}} agents manage VMs; ALWAYS `lc vm status` first and respect its verdict. `lc vm create|start|stop|reset|destroy <name>`; `lc vm open <name> --agent <agent>` leases it for that agent's `role: vmtest` tasks (`vm: <name>`). No network/GPU/devices, 20% CPU, 4 GB, clean checkpoint. Close leases, stop/destroy when done. `lc vm check-prep <vm> --repo <p>` registers a check sandbox. Never print the VM password.
- Browser testing by the local model: only in a leased VM prepared with `lc vm browser-prep <vm> [--repo <p>]`; task `role: browsertest`, `vm:`, `serve: dist`, prebuilt `dist` or `build: build` (current tree, offline), optional `with: <task.md>` (overlays that task's unapplied edits). Live mode: `lc vm live start <vm> --repo <p>`, tasks with `live: on`. Never on the host.
- Tests are CODE the local model writes (tester tasks) and RUNS `lc` performs. Unit tests are tester tasks; long suites, browser runs and release gates belong to the architect or final integration.
