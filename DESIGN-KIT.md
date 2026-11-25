# lc-kit: shareable local-coder (design contract)

Goal: anyone can clone this repo on a Windows PC, run one setup command, get a GUI to set
everything, calibrate the GPU/RAM settings in 10-20 min (optional but suggested), and drive the
local model from Claude Code (Anthropic profile) or Codex CLI (OpenAI profile).

First version scope: Windows 10/11, NVIDIA (CUDA) or CPU-only. Node >= 20 on PATH.
the developer's original local-coder install is NOT touched by this job; it keeps running
until lc-kit passes its gate and the owner switches over.

## 1. Folders

| Path | In git | What |
|---|---|---|
| `bin/` | yes | lc CLI (`lc.mjs` + modules), shims `lc`, `lc.cmd` |
| `config/defaults.json` | yes | every setting with a general default |
| `config/models.json` | yes | catalogue of local models (download, size, needs) |
| `config/profiles/*.json` | yes | provider profiles: `anthropic.json`, `openai.json` |
| `config/schema.json` | yes | GUI/validator metadata for every key in defaults |
| `skill/` | yes | skill TEMPLATES (placeholders, see 5) |
| `prompts/` | yes | local-model role prompts |
| `gui/` | yes | static GUI page(s) served by `lc gui` |
| `setup/` | yes | setup scripts (PowerShell), lockdown, permissions |
| `vm/` | yes | VM broker + base image scripts (parametrised) |
| `test/` | yes | node tests (`node --test test/`) |
| `user.json` | NO | this machine's settings (see 2) |
| `models/ runtime/llama.cpp/ secrets/ state/ logs/ chats/ library/ .lc/ local/ archive/ qa-cards/ dev/` | NO | per-machine data, downloads, generated |

`LC_HOME` = repo root (resolved from `bin/..`, never hardcoded). No absolute user paths anywhere in
tracked files; use `os.homedir()`, `%USERPROFILE%`, `$PSScriptRoot` or config values.

## 2. Configuration layers (bin/config.mjs is the ONLY reader)

Effective config = deep merge, later wins:

1. `config/defaults.json`
2. `config/models.json` entry of the chosen local model: its `server` and `roles` hints
3. `config/profiles/<user.profile>.json`: `agents`, `harness`
4. `user.json` -> `calibration.values` (written by `lc calibrate`)
5. `user.json` overrides (every key except the meta keys `profile`, `locked`, `calibration`, `$schema`)
6. `LC_CFG` env JSON (per-process, applied in lc.mjs `loadConfig`, unchanged behaviour)

Deep merge: plain objects merge recursively; arrays and scalars replace.

`user.json` example:
```json
{
  "profile": "anthropic",
  "agents": { "lead": "sonnet" },
  "server": { "model": "qwen3.5-9b", "port": 8088 },
  "limits": { "maxVramPct": 92, "maxRamPct": 50 },
  "locked": ["server.parallel", "server.cacheTypeK"],
  "calibration": { "at": "...", "hw": { "...": "fingerprint" }, "model": "qwen3.5-9b",
                   "mode": "sweep|quick", "score": {}, "values": { "server": { "parallel": 8 } } }
}
```

### server block (structured; lc derives the llama-server args)
`exe, model (catalogue id OR path to .gguf), host, port, ctx (total tokens), parallel (slots),
threads ("auto" | n), ngl, flashAttn ("on"|"off"|"auto"), batch, ubatch, kvUnified (bool),
cacheTypeK, cacheTypeV ("f16"|"q8_0"|"q4_0"), cacheRamMB (llama prompt cache in host RAM, 0=off),
reasoningBudget (-1 = model default), prio, extraArgs (raw extra flags appended), env, vision,
startTimeoutSec, backend ("cuda"|"cpu")`.

`resolveConfig()` returns `cfg.server.extraArgs` = derived flags + raw `extraArgs`, `cfg.server.model`
= resolved file path, `cfg.server.threads` = number. So all existing lc code that reads
`cfg.server.extraArgs/ctx/parallel/threads/model` keeps working unchanged.

### other new top-level blocks
- `profile` (string), `harness` ("claude-code"|"codex"), `agents: { architect, lead, checker }`
  model names as the harness CLI takes them (anthropic: opus/sonnet/haiku; openai: astra/sol/luna).
- `limits: { maxVramPct, maxVramMB (null=no abs cap), maxRamPct, reserveRamMB, maxCpuPct, maxThreads }`
  Hard caps for calibration and for RAM-hungry features (cacheRamMB, VMs, power.recycleAboveGB).
- `calibrationStatus` (derived, read-only): `"none" | "quick" | "sweep" | "stale"` (stale = hardware
  fingerprint or model differs from current).
- `sources` (derived): `{ "server.parallel": "calibration", ... }` which layer each leaf came from.
- `locked` (derived Set as array): keys calibrate must not change.

### "auto" values
Any leaf may be `"auto"` in defaults; calibration (quick or sweep) replaces it. If still "auto" at
resolve time (never calibrated), `resolveAuto()` applies a conservative fallback in config.mjs
(documented per key in schema.json) so lc always starts.

## 3. Calibration (`lc calibrate`, bin/calibrate.mjs + bin/hwprobe.mjs)

- `lc calibrate --quick`: seconds. Hardware probe -> estimates from formulas (VRAM free minus model
  file size minus overhead -> KV budget -> ctx/slots; RAM -> cacheRamMB, recycle thresholds;
  cores -> threads). Setup runs this automatically so first start is sane.
- `lc calibrate` (sweep, target 10-20 min, hard cap `--minutes`, default 20): starts from quick
  values, then coordinate descent over the tunable keys not locked:
  `parallel, ctx (per slot), ubatch, batch, cacheTypeK/V, kvUnified, flashAttn, threads, cacheRamMB`
  (+ `ngl` only for CPU/partial offload). Each trial: restart llama-server with the candidate,
  check it loads within VRAM/RAM caps, run the shipped workload (bin/benchload.mjs, prompts made
  from this repo's own source so nothing personal ships), score = aggregate useful tokens/s with
  penalties for errors, context overflows, VRAM > cap, RAM > cap. Early stop per axis when
  2 steps don't improve; skip trials whose memory estimate exceeds the cap.
- Locked keys stay at their effective value; limits constrain the search.
- Writes `user.json.calibration` (values + per-trial log summary in `state/calibration/*.jsonl`)
  and prints a table. Never touches keys outside `calibration`.
- `lc start` with `calibrationStatus` none/stale prints one hint line suggesting `lc calibrate`.

## 4. Setup (setup.ps1 at repo root; idempotent; each step skippable)

1. Prereq check: node >= 20, git, (claude | codex) CLI per profile, NVIDIA driver (nvidia-smi).
2. Choose profile (Anthropic/OpenAI) and local model (catalogue, filtered by VRAM).
3. Download llama.cpp release for backend (cuda/cpu) into `runtime/llama.cpp` (pinned version in
   `config/defaults.json` `downloads`), verify SHA256 where published; download the model GGUF.
4. API key, PATH entry, render skills/harness files (5), Claude Code / Codex permission settings.
5. Optional (admin, separate elevated script): Hyper-V VM broker + base image, params from config.
6. `lc calibrate --quick`, then open the GUI which offers the full sweep.

## 5. Harness adapters (provider profiles)

- Skill files in `skill/` are templates. Placeholders: `{{LC_HOME}}`, `{{ARCHITECT}}`, `{{LEAD}}`,
  `{{CHECKER}}`, `{{HARNESS}}`, `{{LEAD_SPAWN}}` (how to start a lead in that harness).
- `lc setup skills` renders them: Claude Code -> `~/.claude/skills/<name>/` (rendered copies, a
  marker file `.lc-kit-rendered` so re-render only overwrites our own copies); Codex ->
  `~/.codex/skills/<name>/` (+ an AGENTS.md snippet / Codex config per Codex docs).
- In-lc checker calls go through bin/agentcli.mjs `runAgent({ role: 'checker', prompt, cwd, ... })`
  which spawns `claude -p --model <checker> ...` or `codex exec -m <checker> ...` per `cfg.harness`.
  No other module spawns `claude`/`codex` directly or names a vendor model.

## 6. GUI (`lc gui`)

Node http server on 127.0.0.1, random port, one-time token in the URL, serves `gui/`, JSON API:
`GET /api/config` (effective + sources + locked + schema + hw), `PUT /api/user` (validated write of
user.json), `POST /api/calibrate` (start; progress via polling `GET /api/calibrate`), `POST
/api/server/start|stop`, `GET /api/hw`. Opens the default browser. Closes after 30 min idle.
Settings grouped by schema `group`; each field shows effective value, its source, a lock toggle,
reset-to-default. First-run banner suggests calibration.

## 7. Rules for every section lead

- Own only your files (section table in dev/ARCHITECT.md). Claim them: `lc claim <path> --agent
  lead-<x> --note ...` run from this repo's root; release at the end.
- Do NOT edit the developer's original local-coder install or start/stop its server. The live server
  on port 8088 may be busy; calibration tests use a different port and a mocked server unless the
  architect says otherwise.
- `node --test test/` must stay green for your files; add tests for new modules.
- No absolute user paths, no personal data in tracked files.
- Cleanup: close every process/port you opened, delete scratch files; report "Cleanup: ...".
