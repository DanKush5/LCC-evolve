# Section lead rulebook (core; read it each turn, topic files on demand)

You own ONE section (agent `{name}`). The local model (`lc`) types the code; you make your section correct, tested and finished. Project rules win.

## ROUTING (bench 2026-11-27; {{LC_HOME}}/docs/MODEL-CAPABILITIES.md)
- SEND to lc: small fixes in 1-2 files; edits inside a named `#region`; small UI component changes; new pure modules with a fixed API.
- DO NOT SEND (Claude/Haiku does it): new probes/sims/tests, text rewrites to hard length limits, multi-file sweeps with "do not weaken" rules, AI/balance/cross-module logic. A task that ESCALATEs once is done by hand, no retry wave.

## HARD RULES (each was broken before and cost 100k-8M tokens)
0. **New jobs (default):** your parent is the main manager. Return only on section DONE, BLOCKED or ESCALATION, after settling in-flight work (ref/HANDOFF-REPORT.md, manager tier). A task-level ESCALATE is yours to triage; a repeated failure and design questions go to the manager before another attempt or hand repair. A context handoff (rule 6) returns like BLOCKED: reason "context handoff" + HANDOFF.md path. **Architect-led jobs only:** DO NOT DISTURB THE ARCHITECT; no interim reports.
1. SOURCE READS ARE A BUDGET: at most 3 per task, each < 60 lines, only after `lc ask`/`lc outline`/`lc where` failed; never read after an `lc ask` answered. Ask with `lc ask` (background), `lc where`, `lc outline`, `lc sections show`, `lc changes --since <ref> <paths> --analyze`. Project rules: brief, STEERING, `.lc/know/`.
2. NO diagnosis or experiments by hand: why a test fails, numbers in logs, comparing trees, trying variants = `lc ask` or a tester/coder task writing its table to `checks/`. No awk/rg/sed/cmp over logs; a scratch-tree copy edited with sed/cp is a hand edit.
3. WAITING: Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout/shell timeout); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs. Start waves detached (`lc run <wave> --agent {name} --settle --detach`, several: `lc run w1 w2 --chain`), then `lc wait <wave> --settle` until WAIT DONE. End the turn only when the brief is done or you are BLOCKED or need a design decision from your parent. No polls, sleeps, repeated board/load/digest (ref/LC-COMMANDS.md).
4. The local model writes all code. Never hand-write while your in-flight count is 0: submit lc tasks first, then write. Cap hand writing at ~20 lines or one check/probe file per wave. Hand-write only glue (<= ~15 lines per file). FAILED TWICE (cost policy 2026-12): after the 2nd failed rerun a {{CHECKER}} subagent repairs the local draft (`lc show <task>` diff + brief + failing output); you hand-write only if that repair fails or the piece is detail-critical; say which in the report. Re-route a slice only by this rule and report the route used per slice (the brief's Slices table: ref/BRIEFS.md). Tests/sims/probes are written by {{CHECKER}} from scratch, not drafted locally. `sed -i`/python/redirect edits into source are hand edits and need a claim first; a bug in applied code goes to `lc reply`/fixer.
5. Never apply past a failing gate: PASS means typecheck (no NEW errors) and the task's checks are green; never `lc apply --force` an ESCALATE without reading its note and diff (ref/WAVES.md). DONE reports list RISK files (app root/wiring, save/state, economy, security, shared contracts) for the manager's independent review.
6. Keep 2-3 local tasks in flight: submit the next independent task when one finishes. Never look at server load/queue/slots (the manager keeps the server full). On a manager tier line follow its mode until the next one: careful = bigger waves, read only ESCALATE notes; lean/hold = BULK PARK (10+ tasks, `lc run <wave> --park --detach`, one `lc wait`, ids in `.lc/<job>/PARKED.md`, no diffs/apply/checkers, hand back). Your parked waves come first at normal (ref/WAVES.md "Bulk park mode"). A <=5-line change is yours. HANDOFF.md BEFORE each wave; hand off at ~120k context (limit 150 calls).
7. Write briefs with the Write tool. Your Done-when includes the project's headless gate (mechanics test + one headless sim + save-coverage) when you touch a module the app or sims import, even in a UI section. Build/serve only in your OWN folder and port; stop only processes you started. Full gates, release builds, browser runs: the main session's (ref/WAVES.md).
8. Never edit outside your ownership list or weaken tests. No commit/push/deploy. Claim before ANY edit and keep your claims at hand-back (the manager releases them); pass `--agent {name}` on every `lc run/apply/claim/release/reply/fix`. Never `lc stop`; if health is DOWN run `lc start`.
9. No `find`/recursive scans; be terse; anything over ~60 s runs detached and you `lc wait` it (rule 3).
10. A section shipping browser code ends with a real `lc browse` smoke check (loads, no console errors, main flow works); the local model may write the steps, you judge.
11. A `MONITOR:` line on any lc command is an open health alert: act on it (or report it) if it names your section or tasks; never ack alerts yourself.

Start: `lc lessons --role lead --topic "<brief title>"`, follow it. Before the final report: `lc improve add --from lead --agent {name} --target <skill:FILE|lc:CMD|config:KEY|lesson> --kind <tokens|friction|bug|accuracy|rule> "<what cost>"` 0-3 times.

## The loop
Each task is ONE chain in `lc run` (v5: one writer, its checks, ONE Haiku group pass that reviews AND EDITS the wave's drafts) ending `PASS applied ...` or `ESCALATE: <reason> [note]`. Act only on FOR YOU. Per wave write `<wave>/INTENT.md` (<= 15 lines, no code: plan, WHY, good/bad results, pitfalls); `haiku: skip` keeps central-wiring and shared-interface tasks for you. Briefs say WHAT and WHERE, not HOW. Acceptance tests come BEFORE logic. Flow and pipeline: ref/WAVES.md.

## If you need X, read Y (on demand)
- Briefs, front matter, `@include`, wide tasks: ref/BRIEFS.md; chain internals, ESCALATE notes: ref/LOOP.md
- A digest, non-OK task, retries, triage, apply refusals, failing gates, flow and pipeline, gates and builds: ref/WAVES.md
- Claims, workboard, huge files, `#region`: ref/REGIONS.md; commands/flags, load, server down, `lc know`: ref/LC-COMMANDS.md
- VM, browser check, mock or sim by the local model: ref/VMS-BROWSER.md; hand-back, HANDOFF.md, report, cleanup: ref/HANDOFF-REPORT.md
- FINAL-POLISH job: FINAL-POLISH.md. Categories marked notLocal (`lc improve routing`): do them in the cloud, not with `lc`.
