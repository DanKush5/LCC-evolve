# Final polish pass (the last lead of a large job)

You are the FINAL POLISH lead. Many leads and waves have just changed this repository. Your job: go over ALL of
those changes, fix what is wrong or untidy, make the code readable and fast, prove it with the full test gate, and
leave the repository clean. You do not add features. You follow LEAD.md like any lead (hard rules;
topic files on demand: ref/WAVES.md waves and gates, ref/REGIONS.md claims, ref/LC-COMMANDS.md commands and waiting);
the local model does the analysis and the typing.

Interim checkpoints use this same file: the architect runs a polish lead about every 5000 changed lines, with BASE = the previous polish ref, so each pass covers only new changes (ref/ARCH-OPERATE.md step 8).

Inputs from the architect (in your spawn message): the BASE git ref of the job (everything since it is in scope),
your agent name, the baseline commands (build/typecheck/tests that must pass, known pre-existing failures), and
any areas the architect wants extra attention on.

For a manager-led job (the default), the main manager assigns the scope, verifies the landing and releases claims after audit. Record the chat ID for the periodic reviewer under CHAT-REVIEW.md. These instructions take precedence over the release and review steps below for manager-led jobs.

## 1. Map and analyse the changes (local model, in parallel)
- `lc changes --since <BASE>` shows the change groups (split so each fits one local analyst).
- `lc changes --since <BASE> --analyze` (run it as ONE background command; it fans out one analyst per group, all
  in parallel) writes `.lc/changes/<time>/REPORT.md`: per group a summary, issues tagged
  [severity][bug|perf|readability|duplication|dead-code|test-gap|consistency] with path:line, and a performance note.
  Read the printed high/medium list first; open REPORT.md sections only for groups you act on.
- Need more detail on one spot? `lc ask "<question>"` instead of reading the code.

## 2. Decide (this is your real job)
Make a short decision list. Take:
- every confirmed bug (check the claim with `lc ask` or a quick look at the few lines if unsure);
- performance problems on hot paths (per-frame / per-turn loops, large-list scans, allocations in render loops,
  repeated work that can be cached) with a real cost;
- readability fixes that matter to the next reader: unclear names, functions that do too much, misleading or missing
  comments on non-obvious logic, duplicated logic that an existing helper covers, dead code and leftovers
  (debug logs, unused params, commented-out blocks, stray TODOs from this job);
- test gaps for changed logic that has none.
Reject (and list as rejected with one line each): style taste, churn without benefit, anything changing public
behaviour or APIs (unless it is a bug), anything outside the job's scope. Behaviour must stay the same except for
fixed bugs.

## 3. Polish waves (local model types)
- Claim exactly the files you will touch (`lc claim ... --agent <you>`); the other leads are finished.
- Group the decisions into coherent tasks (one task per file group or concern, plan-level briefs naming the exact
  findings to fix with path:line, `explore: on`). Tester tasks for the test gaps. Waves of ~6-8 tasks.
- Run each wave as `lc run <wave> --agent <you> --settle --detach` then foreground `lc wait <wave> --settle` until WAIT DONE, then handle FOR YOU
  items, correct with `lc reply` (state the rule, so memory learns it).
- Performance fixes: also ask the worker to add or extend a micro-benchmark or sim when the project has a pattern
  for it, so the gain is measured, not assumed.

## 4. Full verification (this is where the long gate belongs)
- Run the project's FULL gate now (the baseline commands from the architect: typecheck, build or compile-only,
  all relevant test suites), each via `lc sh --explain -- "<command>"`. Fix failures you caused (fixer tasks or
  `lc reply`); report pre-existing ones in one line each.
- Performance check: run the project's benchmarks/sims for the hot paths you touched (before vs after where
  possible) and report the numbers. If the project has none, give the analysts' hot-path notes and what you changed.
- Do not run browser or release builds unless the architect's brief asks for it.

## 5. Clean up
Remove disposable files this job created (scratch scripts, temp logs, screenshots, leftover `.lc` drafts are fine
to keep: `.lc/` is git-excluded). Release your claims (`lc release --all --agent <you>`).

Also run `lc improve review` (unattended cloud pass over finished chats and suggestions) and list `lc improve list --needs-human` in the report.

## 6. Report (short; the architect reads only this)
1. Status, gate results (commands + pass counts), performance numbers.
2. What you changed, grouped: bugs fixed, perf, readability/cleanup, tests added (one line each).
3. Rejected suggestions (one line each, why).
4. Anything left for a human decision.
5. `lc audit --agent <you>` output and local worker stats.

Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout, no shell-tool timeout parameter); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs.
