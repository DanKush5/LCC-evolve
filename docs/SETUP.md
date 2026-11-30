# lc-kit First-Time Setup (Windows 10/11)

## Before you start
- Clone: `git clone <repo>`
- Run: `cd <repo>`
- Prerequisites: Windows 10/11; setup needs no admin (lockdown and vm steps do); Node 20+ (setup offers winget install if missing); free disk space of the model size + 1 GB (recommended Ornith 1.5 9B download is 5.9 GB)
- Run: `powershell -ExecutionPolicy Bypass -File setup.ps1`

## Quick start
1. Run: `powershell -ExecutionPolicy Bypass -File setup.ps1`
2. Open a new terminal and run: `lc start`, then `lc health` to check the server. Open `lc gui` to review setup and choose quick or full calibration

## Install a fleet

1. On the manager, run `powershell -ExecutionPolicy Bypass -File setup.ps1 -Profile orchestrator`. Open `lc gui` and choose **Fleet orchestrator**. This profile skips the model and llama.cpp downloads.
2. In **Fleet → Add worker**, enter a name and create a signed invitation. Select **Include verified downloads** for a fresh Windows x64 PC. This option requires a published kit revision and connectivity to its download sources.
3. Give the worker the invitation and bootstrap from the manager. From their directory run `powershell -ExecutionPolicy Bypass -File .\lc-join.ps1 .\worker.lcjoin`, substituting the invitation filename. With the kit already installed, the worker can also open the invitation in **Fleet**. Compare the fingerprint on both screens.
4. Compare the worker's six-digit code and hardware details in **Pending enrollments**, then approve. The worker dashboard opens in the interactive session and the worker starts at subsequent sign-ins. Invitations expire after 24 hours and pending approvals after one hour.
5. On the worker, **Setup → Network & power** controls Wake-on-LAN and remote shutdown. Wake requires a supported adapter and firmware. Enable **Start worker before sign-in** there for unattended cold starts and apply its administrator command. **Activity → Block fleet access** immediately blocks the previous credentials and offers the Windows adapter change. Check firmware wake separately, including wake from shutdown.

## Options
- `-Skip <names>`: Prereqs, Profile, Runtime, Models, Browser, Install, Permissions, Vm, Finish
- `-Unattended`: every consent prompt takes its default (Node via winget = yes; harness CLI install = no; Claude/Codex settings merge = yes)
- `-Uninstall`: removes PATH entry, rendered skills, and permission rules it added
- `-Uninstall -Purge`: additionally removes `user.json`, `secrets`, `models`, `runtime\llama.cpp` (asks before deleting each)
- `-WhatIf`: print the plan, change nothing, download nothing
- `-Profile <name>` selects `single`, `worker`, or `orchestrator`. The legacy provider choices `anthropic`, `openai`, and `google` are also accepted.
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
- **Google** → Antigravity CLI (`agy`) harness (skills render to `~/.agents/skills`, global rules go in `~/.gemini/GEMINI.md`)
- Setup recommends `ornith-1.5-9b` (5.9 GB download, 8 GB recommended VRAM) when it fits the GPU, otherwise the largest catalogue model that fits; on CPU it considers models with minVramGB up to 4; `-Model <id>` overrides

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
