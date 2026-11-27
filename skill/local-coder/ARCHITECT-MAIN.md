# Explicit architect-led workflow: architect core (architect -> section leads -> local workers)

For an ongoing legacy job or an explicitly requested architect-led job, mark new lead briefs `Workflow: architect-led` on line two. New large jobs default to MANAGER.md. This alternative is for big jobs: ~30+ local tasks, OR 3+ separable sections, OR multi-session work. Below that run the single-session flow of SKILL.md. Leads read only LEAD.md; you read this plus the topic files below on demand.

| Tier | Who | Does | Does NOT |
|---|---|---|---|
| 1 Architect | you (main, strongest model) | requirements, architecture, contracts, split and ownership, lead briefs, reading reports, spot checks, integration gate, steering | write code, slice into `lc` tasks, read every diff |
| 2 Section lead | {{LEAD}} sub-agent ({{LEAD_SPAWN}}; agent type `section-lead` where the harness has one) | plans, slices, briefs, runs `lc` waves, verifies, applies, reports (LEAD.md) | change interfaces or files outside its section |
| 3 Worker | local model via `lc` | typing code, tests, first-pass reviews | anything else |

**The loop:** each task is one chain inside `lc run`; leads and you see only final lines (`PASS applied +N/-M` / `ESCALATE: <reason>`). What the chain does (v5: one writer with leeway + own checks, then ONE {{CHECKER}} group pass that reviews AND EDITS the wave's drafts; briefs say WHAT and WHERE not HOW; give each repo .lc/know/ cards with front matter `paths:`; v4 candidates/review/judge, v3 {{CHECKER}} rollback) and the rule library: ref/LOOP.md. Spot-check PASS diffs with `lc changes --since <ref> <paths> --analyze`.

## HARD RULES
1. You never write code, never read source or `bin/*.mjs` to learn it (`lc ask`/`lc where`/`lc outline`/`lc changes --analyze`), never edit lc/skill code mid-job (defects go to `.lc/<job>/TOOLING.md`). Context >120k: write `.lc/<job>/ARCHITECT.md` and hand off.
2. You SLEEP while leads work: wake on lead hand-backs only (done, ~half, ~1000+ lines, BLOCKED). After spawning end the turn with the text `.`. A non-hand-back notification: end the turn with `.`. No Monitor, watchers, periodic board/load/audit, partial waits. Your own waiting = ONE background command (see ref/LC-COMMANDS.md "Waiting").
2b. Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout, no shell-tool timeout parameter); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs. (details: ref/LC-COMMANDS.md Waiting; you may background it.)
3. Nothing is spawned before: baseline known, BASE ref recorded, section DAG + contracts written and critiqued, claims taken (`lc claim ... --agent lead-<section>`), brief written. Wave 0 contracts land as compiling stubs first.
4. Never trust a self-report: run `lc audit` at every report and re-run each section's acceptance command yourself before marking done. A failing gate on the BASE tree is BLIND, never accept a waiver on a lead's word. If a `MONITOR:` line appears on any lc command, read `lc monitor status` first and ack handled alerts (`lc monitor ack <id>`); to sleep until an alert, `lc monitor --wait-alert` in the background.
5. No two agents on one file/region; keep a ROLLING POOL of 4 leads on disjoint files/`#regions`: when one reports, check it and spawn the next section brief right away (keep 1-2 briefs ready while leads work); never wait for all leads to finish before starting more. Leads do not watch the server; the queue absorbs any surplus (a standing queue is the goal: no idle server between leads). Hand-edits by anyone need a claim.
6. A retry that repeats the last failure is a stall: re-plan the split, no third retry (max ~5 re-plans, then the owner).
7. Steering for several leads goes once into `.lc/<job>/STEERING.md` (< ~2 KB); SendMessage only lead-specific. Contract changes are yours. After a skill edit restart the affected lead fresh.
8. Every lead brief's FIRST LINE exactly: "Read and follow {{SKILL_ROOT}}/local-coder/LEAD.md; your agent name is lead-<section>", then only section parts (never paraphrase LEAD.md rules). Spawn with a one-line prompt pointing at the brief file.
9. {{CHECKER}} keeps triage, summaries, digests and chat reviews; after every lead finishes/hands off/dies run CHAT-REVIEW.md.

## Protocol skeleton
baseline + BASE ref -> ARCHITECTURE + contracts + DAG + critic -> wave 0 stubs gate -> briefs (acceptance cases in them) -> claim + spawn 4 leads -> sleep -> per report: audit, re-run acceptance, `lc changes --analyze` spot check, release claims, spawn the next ready brief -> gate after each landing -> polish checkpoints (~5000 changed lines) -> FINAL-POLISH lead -> report to the user.

Start: `lc lessons --role architect`. At milestones and the final gate: `lc improve status`, `lc improve list --needs-human`; add your own with `lc improve add --from architect`.

## If you need X, read Y
- Starting a job, baseline, BASE ref, DAG/plan critic, contract registry, wave 0, acceptance-first, writing lead briefs, BLIND gates and orphaned claims: ref/ARCH-SETUP.md
- Spawning/resuming leads, delegation check, continuation and crash repair, hygiene, verification, stall budget, steering, polish checkpoints, chat review: ref/ARCH-OPERATE.md
- Big-file/region sequencing, claims, workboard: ref/REGIONS.md
- Slicing and brief conventions leads follow: ref/BRIEFS.md; lead hand-back/report format, your own handoff: ref/HANDOFF-REPORT.md
- Commands/flags/queue/server/watch/VM load: ref/LC-COMMANDS.md; VMs and browser tests: ref/VMS-BROWSER.md
- An unfamiliar failure pattern or split design question: ref/ARCH-LESSONS.md (evidence: FRAMEWORK-NOTES.md)
- Final report to the user: ref/HANDOFF-REPORT.md
