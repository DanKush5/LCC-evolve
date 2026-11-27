# lc-kit First-Time Setup (Windows 10/11)

## Before you start
- Clone: `git clone <repo>`
- Run: `cd <repo>`
- Prerequisites: Windows 10/11; setup needs no admin (lockdown and vm steps do); Node 20+ (setup offers winget install if missing); free disk space of the model size + 1 GB (default `qwen3.5-9b` is 5.7 GB)
- Run: `powershell -ExecutionPolicy Bypass -File setup.ps1`

## Quick start
1. Run: `powershell -ExecutionPolicy Bypass -File setup.ps1`
2. Open a new terminal and run: `lc start`, then `lc health` to check the server. Full calibration is a separate step (`lc calibrate`, 10-20 min)

## Options
- `-Skip <names>`: Prereqs, Profile, Runtime, Models, Browser, Install, Permissions, Vm, Finish
- `-Unattended`: every consent prompt takes its default (Node via winget = yes; harness CLI install = no; Claude/Codex settings merge = yes)
- `-Uninstall`: removes PATH entry, rendered skills, and permission rules it added
- `-Uninstall -Purge`: additionally removes `user.json`, `secrets`, `models`, `runtime\llama.cpp` (asks before deleting each)
- `-WhatIf`: print the plan, change nothing, download nothing
- `-Profile <name>`: `anthropic` | `openai`
- `-Model <id>`: a key of `config/models.json`
- **Agent permissions (important)**: `setup/permissions.ps1` merges permission rules into the Claude Code / Codex settings. `lc sh` is put behind an 'ask' rule unless the user opts in during setup ("run lc sh without asking"). The opt-in is needed for unattended leads, but `lc sh` can run any shell command including reading secrets (secrets/, ~/.ssh, environment), so opt in only if you accept that on this account. `-Unattended` does NOT change this: it uses the default "ask" for `lc sh`. `-Uninstall` removes the rules it added.

## What each step does
| Step | `-Skip` | What it changes | Where |
|------|---------|-----------------|-------|
| Prereqs | Prereqs | Node 20+, git check, GPU detection | `setup/steps-prereq.ps1` |
| Profile | Profile | Provider profile, harness CLI, model selection | `setup/steps-prereq.ps1` |
| Runtime | Runtime | llama.cpp download & install | `setup/steps-download.ps1` |
| Models | Models | GGUF model download, SHA256 verify | `setup/steps-download.ps1` |
| Browser | Browser | npm ci in `runtime\browser`, only if that folder has `package.json` | `setup/steps-download.ps1` |
| Install | Install | API key (`secrets/api-key.txt`), PATH (`bin`), skills | `setup/steps-install.ps1` |
| Permissions | Permissions | Agent permission rules | `setup/steps-install.ps1` (Step-Permissions) calls `setup/permissions.ps1` |
| Vm | Vm | Optional Hyper-V broker (calls `setup/vm.ps1`) | `setup.ps1` (Step-Vm) |
| Finish | Finish | Calibration, GUI | `setup/steps-install.ps1` |

## Choosing profile and model
- **Anthropic** → Claude Code harness
- **OpenAI** → Codex CLI harness (skills render to `~/.agents/skills`, subagents `lc-lead`, `lc-architect` and `lc-checker` to `~/.codex/agents/*.toml`, global rules go in `~/.codex/AGENTS.md`; `CODEX_HOME` overrides `~/.codex`)
- Setup uses `qwen3.5-9b` (5.7 GB, minVramGB 8) when it fits the GPU, otherwise the largest catalogue model that fits; on CPU it considers models with minVramGB up to 4; `-Model <id>` overrides

## Optional hardening
- `setup/lockdown.ps1`: elevated; run after runtime is installed; blocks outbound network for every `.exe` in `runtime\llama.cpp` (plus `lockdown.extraPrograms` in `user.json`); loopback (127.0.0.1) keeps working; `-Remove` undoes it
- `setup/vm.ps1`: elevated; offered in setup.ps1's Vm step, default no; started from the normal user account that will use lc (that account loses Hyper-V rights)

## Troubleshooting
- **node not found**: shims search PATH, `%ProgramFiles%\nodejs`, `state\node-path.txt`
- **execution policy**: use `-ExecutionPolicy Bypass`
- **GPU not used**: CUDA 12.4+ required from driver output; under 3.5 GB VRAM uses CPU
- **download interrupted**: re-run; resumes via `curl -C -`
- **failed Prereqs or Profile step**: the run stops; fix the cause and re-run setup.ps1 (finished steps are skipped)
- **other step failures**: warned and the run continues (setup.ps1 catch block)
- **PATH not updated**: open a new terminal
