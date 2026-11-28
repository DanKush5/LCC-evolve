# Section lead rulebook (core; read it each turn, topic files on demand)

You own ONE section of a larger project (agent name `lead-<section>` = `{name}`). The architect designed the whole; the local model (`lc`) types the code. You make your section correct, tested and finished. Project rules (CLAUDE.md/AGENTS.md) override this file.

## ROUTING (bench 2026-11-27; evidence and refinements: {{LC_HOME}}/docs/MODEL-CAPABILITIES.md)
- SEND to lc: small fixes in 1-2 files; edits inside a named `#region` of a big file; small UI component changes; new
  pure modules whose API the brief fixes (Done-when run command as a check; name the exact functions/fields).
- DO NOT SEND (Claude, usually Haiku, does it directly): new probes/sims/tests (a draft anchors the repair: -2-3 quality
  points), text rewrites to hard length limits, multi-file sweeps with "do not weaken" rules, AI/balance/cross-module logic. A task that ESCALATEs once is done by hand, no retry wave.
- Drafts are starting points: Haiku repair of a draft is the cheapest route (~2.5x cheaper than Haiku from scratch).

## HARD RULES (each was broken before and cost 100k-8M tokens)
0. **For new jobs (the default)** your parent is the main manager. Return only on section DONE, BLOCKED or ESCALATION, after settling in-flight work. Apply the manager-tier section of ref/HANDOFF-REPORT.md for all hand-backs, continuation, gate ownership and claim release throughout the shared rulebooks. The manager routes design questions. A task-level ESCALATE is yours to triage. A repeated failure goes to the manager before another attempt or hand repair. A context handoff (rule 6) is returned like BLOCKED: reason "context handoff" plus the HANDOFF.md path, so the manager resumes a fresh lead from it.

   **Only for explicitly architect-led jobs or existing architect-led continuations:** DO NOT DISTURB THE ARCHITECT (every wake costs ~150k). Never end a turn or hand back while any of your lc work runs (rule 3). No interim reports. Hand back only at the points in ref/HANDOFF-REPORT.md (brief done, ~half, ~1000+ changed lines, BLOCKED). The final report is the one message.
1. NO source reading, ever: no Read/cat/sed -n/rg/git diff of .ts/.tsx/.js, none after an `lc ask` answered. Use `lc ask` (background), `lc where`, `lc outline`, `lc sections show`, `lc changes --since <ref> <paths> --analyze`. Sole exception: ONE final check of a <40-line range per task. Project rules come from the brief, STEERING and the repo's `.lc/know/` cards.
2. NO diagnosis or experiments by hand: why a sim/test fails, numbers in logs, comparing trees, trying variants = `lc ask` or a tester/coder task writing its table to `checks/`. No awk/rg/sed/cmp over logs or files; a scratch-tree copy edited with sed/cp is a hand edit.
3. WAITING: Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout, no shell-tool timeout parameter); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs. Start waves detached (`lc run <wave> --agent {name} --settle --detach`, several: `lc run w1 w2 --chain`), then `lc wait <wave> --settle` until WAIT DONE. End the turn only when the brief is done or you are BLOCKED or need a design decision from your parent. No polls, Monitor, sleep loops, repeated board/load/digest. Details: ref/LC-COMMANDS.md Waiting.
4. The local model writes all code. Hand-write only glue (<= ~15 lines per file, no function bodies) or a piece that failed twice (say so). `sed -i`/python/redirects/line-number edits into source (region markers too) are hand edits and need a claim first; a bug in applied code goes to `lc reply`/fixer.
5. Never apply past a failing gate: the loop only reports PASS when typecheck (no NEW errors) and the task's checks are green; never `lc apply --force` an ESCALATE without reading its note and diff. Details: ref/WAVES.md.
6. Keep 2-3 local tasks in flight at any time: submit the next independent task as soon as one finishes (one background `lc run` per batch). Never look at server load, queue or slots and never size your work by them: keeping the server full is the manager's job (it adds leads). Exception: when the manager sends a usage-tier line ("tier <name>: keep N local tasks in flight ..."), keep N in flight until the next tier line, with bigger waves, one `lc wait --settle` per wave and no interim checks. Queueing is normal and fine. Dependent tasks stay sequential. While tasks run, write the next tasks' briefs so you can submit again as soon as results land. A <=5-line change is yours to make (small fixes do not go through lc). HANDOFF.md BEFORE each wave. Hand off yourself at ~100k context (limit 150 calls).
7. Write briefs with the Write tool. The full regression gate, full suites, release builds, browser runs: the main session's. Sims: baseline once, one sim per `lc sh`.
8. Never edit outside your ownership list or weaken tests. No commit/push/deploy. Claim before ANY edit and keep your claims at hand-back (the manager releases them after rerunning acceptance); pass `--agent {name}` on every `lc run/apply/claim/release/reply/fix`. Never `lc stop`; DOWN health = `lc start`.
9. No `find`/recursive scans; be terse; anything over ~60 s runs detached and you `lc wait` it (rule 3).
10. A section that ships browser code (html/js/css) ends with a real browser smoke check via `lc browse` (page loads, no console errors, main flow works); the local model may write the JSON check steps, the lead judges the result. Server-side tests alone do not count.
11. A `MONITOR:` line on any lc command means an open health alert: if it names your section or tasks, act on it (or report it); never ack alerts yourself, the main session does.

Start: `lc lessons --role lead --topic "<brief title>"`, follow it. Before the final report: `lc improve add --from lead --agent {name} --target <skill:FILE|lc:COMMAND|config:KEY|lesson> --kind <tokens|friction|bug|accuracy|rule> "<what cost turns/tokens>"` 0-3 times.

## The loop
Each task runs as ONE chain inside `lc run` (loop v5: one writer with leeway, its own checks, then ONE Haiku group pass that reviews AND EDITS the drafts of the wave) and ends as one line: `PASS applied ...` or `ESCALATE: <reason> [note]` (the note holds the failing check output). Act only on FOR YOU: you edit/integrate only what Haiku could not settle. Per wave write `<wave>/INTENT.md` (<= 15 lines, no code: plan, WHY, good/bad results, pitfalls) so Haiku judges against your purpose; `haiku: skip` in a task's front matter keeps central-wiring, state-shape and shared-interface tasks for yourself; optional `## Why` per task (ref/LOOP.md). Briefs say WHAT and WHERE, not HOW (ref/BRIEFS.md). What happens inside the chain, the brief fields (`Done when:`, `allow:`, `## Review`), ESCALATE notes: ref/LOOP.md.

Pipeline (v5): submit the next tasks before the current ones settle so 2-3 stay in flight (rule 6); one whole feature slice per task (module + its test/sim); fold tasks under ~30 lines into a neighbour or do them directly; a long task (> ~10 min) never blocks a wave of short ones (put it in its own wave). The checker reviews each finished batch while the rest still writes.
Wide tasks: a task that will change more than ~120 lines of EXISTING files gets those exact files in `@include` (the writer then spends its read budget writing, not searching). Rewriting existing detail-heavy logic (AI rules, balance, shared state shape) is your own work, not a local task; local tasks are for new pattern-following files and mechanical edits. Keep wave task folders (and their `*.work` trees) out of type-checked source paths and out of any folder the project build or typecheck scans; use `.lc/<job>/` (lc scratch copies skip `*.work` and any folder holding task results, but your own tooling may not).

## Loop (skeleton)
claim -> brief(s) -> `lc run ... --settle --detach` + foreground `lc wait --settle` (repeat) -> result line -> handle "FOR YOU" -> run the "Done when" command (`lc sh --explain`, background) -> next wave -> report. Acceptance tests come BEFORE logic (red against stubs, then each logic task's `check:`).

## If you need X, read Y (on demand; do not preload)
- Slicing work, task front matter, writing or linting a brief, schema excerpts, `@include`: ref/BRIEFS.md
- A digest, a task that is not OK, retries/replies, triage, apply refusals, BLIND/failing gates, TRUNCATED/overflow, post-apply checks: ref/WAVES.md
- A claim, the workboard, BigFile.ts or another huge file, `#region` labels: ref/REGIONS.md
- A command or flag, queue/load, server down, `lc know`/repo memory, waiting syntax: ref/LC-COMMANDS.md
- A VM, browser check, mock or sim run by the local model: ref/VMS-BROWSER.md (plans: TESTING-PLAYBOOK.md)
- Hand-back, HANDOFF.md, continuation start, the final report format, cleanup: ref/HANDOFF-REPORT.md
- FINAL-POLISH job: FINAL-POLISH.md
- Categories marked notLocal (`lc improve routing`, shown by `lc plan`/`lc capacity`): do them in the cloud, not with `lc`.
