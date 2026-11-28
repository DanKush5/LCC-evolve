# local-coder

A big cloud model plans and verifies changes, while a small local model on llama.cpp types the code. The `lc` command stages diffs for review—only `lc apply` writes files to disk.

## Requirements

- Windows 10/11
- NVIDIA GPU (CUDA) recommended, or CPU-only
- Node.js 20+
- Git
- `claude` CLI (Anthropic profile) or `codex` CLI (OpenAI profile)
- Disk space: model size + 1 GB

## Install

```powershell
powershell -ExecutionPolicy Bypass -File setup.ps1
```

See `docs/SETUP.md` for options. After installation:

```powershell
lc start
lc health
```

## Configure

- `lc gui` — Open local Activity dashboard, settings and calibration
- `lc calibrate [--quick]` — Tune server settings (quick uses seconds from formulas; full sweep takes 10–20 min)
- `lc config` — View/edit settings
- `lc capacity` — See how many leads/waves/tasks this machine supports
- See `docs/CONFIG.md` and `docs/calibration-spec.md` for details

## Daily Use

```powershell
lc run <wave> --agent NAME --settle --detach
lc wait <wave> --settle
lc digest
lc sh --explain -- "<cmd>"
lc ask "<question>"
lc claim <file> --agent NAME
lc board
```

## Large jobs

Start the main session on the lead model (Sonnet in Claude Code). The manager is a mechanical router: it dispatches the architect's briefs, reruns acceptance and keeps the local server busy, and never stops until the job is done. One persistent architect asks the owner all questions at intake, then decides autonomously, writes the plan and every brief, answers batched escalations and does the final review. Leads delegate well-specified work to the local model. The former architect-led workflow is available by explicit request. [Manager rulebook](skill/local-coder/MANAGER.md)

Run `lc gui` to open the local dashboard. On first launch, choose **Single PC**, **Fleet orchestrator**, or **Fleet worker** and review the settings before selecting **Apply**. An orchestrator can run entirely on remote workers. Use **Fleet → Add worker** to create a signed invitation, compare the fingerprint and verification code on the two PCs, then approve the worker.

**Activity** shows GPU, CPU, memory and slot history over the last hour, day or week. The dashboard service records observations while the browser is closed. Four or more workers start with their charts collapsed. From each worker card an orchestrator can control the model server, send a permitted wake packet or shut down a worker that allows remote shutdown. On the worker, **Off for the day** pauses sharing until explicitly resumed. **Block fleet access** requires local permission and a fresh enrollment before the manager can use it again. [Setup guide](docs/SETUP.md) · [Dashboard metrics](gui/API.md)

## Self-Improvement

- `lc improve add|list|show|status|proposals|review|apply|revert` — Suggestion ledger with periodic cloud review (gated, reversible)
- `lc lessons [--role lead|architect|checker] [--topic "..."]` — Top relevant lessons for cloud agents

## Monitor

`lc monitor` is read-only: it never changes files or settings. It performs deterministic checks of GPU utilisation, VRAM, throttling, server restarts, task error rates, stuck tasks, and claims. A cheap model pass runs only when a check trips. Alerts appear as a one-line banner on every `lc` command until `lc monitor ack <id>`. Use `lc monitor --wait-alert` to wait for alerts.

## Optional VM Sandbox

Hyper-V VMs via `setup/vm.ps1` (requires elevated PowerShell). See `vm/README.md`. Needed for red team and browser testing.

## Security Notes

- Server binds to `127.0.0.1` with an API key in `secrets/` and runs offline
- Optional firewall block via `setup/lockdown.ps1` or `lc lockdown --check`
- `setup/permissions.ps1` puts `lc sh` behind an 'ask' permission rule unless you opt in during setup. The opt-in is needed for unattended leads, but `lc sh` can run any shell command including reading secrets—only opt in on machines/accounts where you accept this.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File setup.ps1 -Uninstall
# For complete removal: -Purge
```

## Layout

| Folder | Purpose |
|--------|---------|
| `bin/` | Command-line tools |
| `config/` | Default settings and models |
| `skill/` | Agent skill definitions |
| `prompts/` | Prompt templates |
| `gui/` | Browser calibration UI |
| `setup/` | Installation scripts |
| `vm/` | Hyper-V test VMs |
| `test/` | Test infrastructure |
| `docs/` | Documentation |

MIT License
