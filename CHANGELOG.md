# Changelog

All notable changes to this project will be documented in this file.

## Unreleased

- Routing from evidence (2026-11-27): docs/MODEL-CAPABILITIES.md (replay bench of 26 real tasks: what the local writer is good/ok/bad at, Claude cost per route, Qwen3.5-9B vs Ornith); a short ROUTING block at the top of skill/local-coder/LEAD.md and SKILL.md.

- Context never overflows (2026-11-27): hard per-task cap `compact.maxTaskTokens` (default 56000) enforced before every model call for every tool-using task (old sections become stubs without model calls, then the largest tool results are cut to head+tail); past `compact.editableAfterTokens` (30000) old reads of files the task MAY edit that were not used in the last `editableIdleTurns` (3) turns become a stub telling the model to re-read before editing (no model call; the closing digest still uses the original reads); pool pressure (`coord.underPressure`: pool over the admission budget and this task in the top half by context) compacts the largest contexts first, drops old reasoning without a summary call and ignores maxCompactions. v5 results record `v5.compact {n, saved, pressure}`. Tests: test/compact-editable.test.mjs, test/pressure.test.mjs. A bigger server -c into the last ~0.5 GB of "free" VRAM spilled (2 tok/s per slot): keep headroom for pinned buffers.

- Verification of the manager/dashboard/service-window changes on Windows (2026-11-27): suite 668/669 (1 todo); new tests test/availability-clock.test.mjs (service window edges, overnight, DST, budget, midnight reset, malformed ledger, crash relaunch) and test/power-gui.test.mjs (idle GUI does not hold the PC awake; user input/lc task/leased VM keep protection). GUI: one streaming nvidia-smi sampler, stops ~105 s after the last viewer, ~0.05% CPU idle. Fixes: LOOP.md no longer links the missing DESIGN-V4.md; LEAD.md rule 0 says how a lead returns a context handoff in manager mode. Known: the watcher counts a node child of claude.exe as an active shell, so an lc gui started directly from a Claude Code session keeps the PC awake (start it from a normal terminal).

- Large jobs now start with a Sonnet main-session manager, fresh bounded architect calls, and section-completion hand-backs. Added scope intake, decision rationale and context handoff rules to both harnesses.
- Added a persistent Activity dashboard with live slots, five-minute resource averages, decode speed, recorded edit outcomes, library changes and existing review notes.
- Added GUI-editable daily availability, a pre-cutoff drain and shared daily active-minute budgets for standalone and fleet work. Corrected first-pass accuracy for judge-repaired drafts and decoding-rate parsing for prefixed server logs. [Transfer and validation handoff](docs/manager-tier-handoff.md)

- node on PATH (2026-11-27): `bin/nowindow.mjs` (imported first by lc and now also by the fleet worker) puts the running node's folder at the front of PATH, so checks, lead commands and fleet jobs that call `node`/`npm` by name work when node is not on the user PATH (it was the cause of the e2e and remote-job test failures). Test in `test/nowindow.test.mjs`.

- VM lease fixes (2026-11-26): start / stop / reset / browser-prep / exec and the auto-start path keep an existing lease (`vmm.keepLease`); the not-leased ERROR names the exact `lc vm open <vm> --agent <name>`; plain-run catch paths save an ERROR result.json and `lc wait` counts tasks that died without a result as done after 5 min of quiet (MISSING); `lc vm release` is an alias of `lc vm close`. Tests in `test/vmlease210.test.mjs`.

- v5 budget (2026-11-26): the writer gets one reminder at ~2/3 of its read budget (`loopV5.budgetNudge`, `budgetNudgeFrac`) to write its edits now; a failing draft that clearly needs a rewrite (checks fail broadly, many new type errors, or a tiny diff against 3+ done-when items; `haikuRewriteSkip`, `rewriteFailRatio`, `rewriteTypeErrors`, `rewriteTinyLines`, `rewriteTinyDoneItems`) skips the checker group pass and goes to the lead as ESCALATE with the check output; checker group calls are capped (`groupMaxTurns`, `groupMaxBudgetUsd`, 0 = off; a capped call is not retried); results record `v5.haiku.startedAt/endedAt/turns` and `v5.writerToolCalls`; scratch copies skip `*.work` folders and any folder holding wave task results (task folders outside .lc/ leaked staged copies into the project typecheck); LEAD.md: @include the exact files for wide tasks, keep task folders out of type-checked paths. Tests in `test/budget208.test.mjs`.

- Wave-name and NOOP fixes (2026-11-26): INTENT.md and STEERING.md are never counted as wave tasks (`lc wait` showed N/2 forever); a plain-run result whose writer answered "NOTHING TO CHANGE" shows as NOOP (digest, wait counts, settle lines, hints) instead of NO_EDITS; `lc wait <bare name>` resolves to the caller session (cwd under .lc/<session>/, `--session`, `LC_SESSION`) or errors listing the exact full paths. Tests in `test/fixes207.test.mjs`.

- Test fixes (2026-11-26): `check batching` derives the kit home with `fileURLToPath` (a path with spaces broke it); the loopv3, loopv4, loopv5 and fleet tests put the running node's folder on PATH (they run `node ...` shell commands and failed when node was not on PATH).
- QA tooling fixes (2026-11-26): the idle watcher no longer stops lc VMs while any VM lease is active (leased VMs belong to a running lead); browser build tasks start their VM when it is Off (and the copy error names `lc vm start` / `browser-prep`); `lc wait <task.md>` waits for that single task instead of its whole wave folder; `browser.maxToolCalls` default raised 80 to 120. Tests in `test/qatooling204.test.mjs`.
- v5 pipeline: the checker group pass no longer waits for the slowest task of a wave (`loopV5.groupWindowSec`, default 60 s; batches of finished tasks, max `groupMax`); digest shows the batch id; coder prompt re-verifies every done-when item; lead pipelining and fold rules; checker FIXED verdict states lines changed and the broken done-when item.

## 0.1.0 - 2026-11-25 (initial release)

- Loop v5 intent context (2026-11-26): optional `<wave>/INTENT.md` (not run as a task, capped ~2500 chars) and per-task `## Why` are passed to the Haiku group pass, which judges drafts against the lead's purpose and says "intent unclear" when it is; front matter `haiku: skip` sends a task's draft straight to the lead (digest `haiku skipped`). Tests in `test/loopv5.test.mjs`.
- Loop v5 hot fixes (2026-11-26): malformed edit blocks (not only none) get one format retry whose reminder names the parse problem, counted as v5.formatRetries (digest + run totals); a writer answer `NOTES: NOTHING TO CHANGE: <why>` is recorded as status NOOP (not ESCALATE/NO_EDITS) with its justification for the lead; failing check output in ESCALATE notes strips node child_process stack frames and starts at the first FAIL line (30 lines max). Tests in `test/loopv5.test.mjs`.
- Loop v5 "lean" (selectable: `--loop v5` or config `loop: v5`; v4 stays the default and selectable): `bin/loopv5.mjs`, `bin/chainv5.mjs`, `prompts/coder-v5.md`, `skill/local-coder/HAIKU-GROUP.md`, config `loopV5`. One writer with leeway (30 reads), repo knowledge cards from `<repo>/.lc/know/*.md` attached by `paths:` globs, own checks plus 1 fix round, ONE checker pass per group of diffs that reviews AND EDITS drafts (repair, never reject). Tooling fixes: tool-call markup in a closing answer is served as reads (`explore.graceReads`, no NO_EDITS), browser tickets are limited machine-wide (1 while coder tasks wait, 1 per VM), bare wave names resolve in the caller's session folder, failing check output shown in ESCALATE notes. Briefs say WHAT and WHERE, not HOW. Test: `test/loopv5.test.mjs`.
- MODEL-EVAL.md: reusable playbook for evaluating a new local model or loop setting (preflight, speed replay, real-task check, loop questions, Claude-job replacement replay, compute budget, dated results log).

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
- 2026-11-26: qa skill: QA lead gives testers a starting point + whole section and mainly interprets results.
