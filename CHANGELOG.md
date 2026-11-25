# Changelog

All notable changes to this project will be documented in this file.

## 0.1.0 - 2026-11-25 (initial release)

- GUI Fleet page (`gui/fleet.js`, `bin/gui-fleet.mjs`): role switch, machines editor with validation, live status, wake, fleet key, worker start/pause/stop/resume; new `/api/fleet*` and `/api/worker/*` endpoints.
- `lc improve newskill`: the cloud lead tier researches example skills on the web (runAgent tools mode `research`: WebSearch/WebFetch only, no shell or file tools; fetched text is data). The local model never gets network access.
- `lc calibrate` sweep verified on real hardware: sweep is the default (`--quick` for the formula only); trials apply candidate settings, reject settings that spill into shared GPU memory (<300 MB free VRAM), and score by total generation tok/s; fresh hardware probe each run.
- Layered configuration with defaults, models, profiles, calibration, user, and LC_CFG environment
- GUI (`lc gui`) for configuration management with validation and live feedback
- Calibration commands (`lc calibrate --quick` and sweep mode) for GPU/RAM optimization
- `lc capacity` for resource analysis
- setup.ps1 with Anthropic (Claude Code) and OpenAI (Codex) profile configurations
- Skill rendering system with templates for harness adapters
- Loop v4 engine with rule library v2
- QA mode and UI audit tooling
- Optional red-team and VM broker (Hyper-V)
- `lc improve` and `lc lessons` for capability enhancement
- `lc monitor` for runtime observation
- Idle watcher for resource management

- Fleet (docs/FLEET.md): several PCs share the work. `lc worker` on GPU/CPU PCs (keyed daemon in front of the local llama-server, on-demand model start, CPU jobs in a synced workspace, pause/stop/resume desktop icons, optional auto-pause while a game uses the GPU); the orchestrator routes each model request to the least-loaded PC that is up and re-sends dropped requests elsewhere, sizes the task cap and KV budget from the PCs that are up, wakes sleeping PCs (Wake-on-LAN, quiet hours), and runs `lc sh` npm/node jobs on the best awake worker (`--on`, `--pull`). `lc fleet status|test|wake|key`. Off unless user.json sets fleet.enabled.
- lc wait: a bare wave name resolves to the one matching .lc/<job>/<name> or fails at once (did-you-mean); it used to wait on the repo root until timeout.
- `lc improve distill|newskill|routing`: per-category skill distillation with a held-out probe, lesson retirement and notLocal routing (docs/improve-distill.md); red-team scope rules moved to human-only skill/redteam/SCOPE.md
