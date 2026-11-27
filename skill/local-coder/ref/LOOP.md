# The lc task loop (v5 lean; v4 / v3 / v2 selectable) and the rule library

## Loop v5 "lean" (`--loop v5` or config `"loop": "v5"`; switch back: `--loop v4` / `"loop": "v4"`)
Per task: ONE local writer with LEEWAY (goal + files/regions + done-when, its native tool loop, up to ~30 reads, repo knowledge
cards attached by file path from `<repo>/.lc/know/`: GAME.md + one card per large section) -> the task's checks in a scratch copy
(typecheck counts only NEW errors) -> at most ONE writer fix round on failing checks. No second candidate, no local reviewer,
no judge, no citer. Then, after the batch, ONE {{CHECKER}} group pass per group of related diffs (one wave folder, <= 5 tasks): {{CHECKER}}
sees all drafts applied together, reviews AND EDITS them (repair, never reject: a failing draft is the starting point), re-runs
the checks and writes one verdict per task (PASS = draft right, FIXED = {{CHECKER}} edited, ESCALATE = could not settle). You (the
Sonnet lead) edit/integrate only what {{CHECKER}} could not settle; you see one line per task (`PASS applied ... v5, haiku FIXED` or
`ESCALATE: <why>`) and the ESCALATE note, which now includes the FAILING CHECK OUTPUT.
- Brief = WHAT and WHERE, not HOW (ref/BRIEFS.md): goal, files/regions, done-when, optional `## Review` (2-3 sentences of pass
  criteria for the {{CHECKER}} group pass). Bigger tasks are fine (one module or feature slice). `small:`, `careful:`, `tiny:`, `think:` and
  candidate/judge tuning no longer exist in v5 (ignored); `attempts: N` (default 3) still stops repeated failures.
- Intent for Haiku (optional, cheap): write `<wave>/INTENT.md` (<= ~15 lines, no code: the plan of the wave, WHY each task exists,
  what good and bad results look like, known pitfalls; attached to the group prompt, cut at ~2500 chars; not run as a task).
  A `## Why` section in a task file (1-3 lines) goes to Haiku with that task (the writer sees it too). Haiku then judges
  drafts against the purpose and says "intent unclear" in its verdict when it is. Front matter `haiku: skip` sends that task's
  draft straight to you (digest `haiku skipped`): use it for central wiring / entry-point files, persistence or state-shape changes and interfaces other tasks depend on, which you settle yourself.
- Knobs (config `loopV5`): writerExploreCalls 30, graceReads 6 (tool-call markup in a closing answer is answered by serving the
  read, never NO_EDITS), fixRounds 1, cards on, haikuGroup on, groupMax 5.
- Browser tasks: at most ONE browser task machine-wide while coder tasks wait; with only browser tasks queued, one per free VM
  (a VM runs one browser task at a time). `lc run w1` resolves a bare wave name inside the caller's session folder (cwd under
  .lc/<session>/, `--session`, LC_SESSION); ambiguity is an error, never a guess.
- Files: bin/loopv5.mjs (pure helpers), bin/chainv5.mjs (chain + group pass), prompts/coder-v5.md, skill/local-coder/HAIKU-GROUP.md,
  test/loopv5.test.mjs. Per-task result has `v5: {state, fixRounds, haiku: {verdict, note, group}}`.

# Loop v4 (selectable with `--loop v4`; was the default until 2026-11-26), v3 / v2 rollback, and the rule library

## Loop v4 (`"loop": "v4"`; per task, inside ONE `lc run` process)
2 local writer candidates (1 for `small: true` or when the slot queue is busy, 3 on a re-run) -> checks in a
scratch copy (typecheck counts only NEW errors) -> local review -> up to 2 writer<->reviewer fix rounds -> local
judge (picks one, may patch <= 40 lines; a patch that makes checks worse is dropped) -> {{CHECKER}} verifier ONLY if no
candidate passes, the judge is unsure, or the task says `careful: true` -> PASS (applied by `--settle`) or
ESCALATE (`<wave>/<task>.v3note.md` WRONG / TRIED / SUGGEST, best diff in `<task>.diff`).
- You see one line per task (`PASS applied 2f +34/-2`, counts `cand/rounds/judge patch/{{CHECKER}}`) plus FOR YOU.
  Act only on FOR YOU: read the ESCALATE note, then re-brief smaller, fix the brief's mistake, or hand-write after
  a claim (say so). No review/triage/reply steering.
- Brief per task: Goal, Fixed decisions, `Done when:` with exact check commands (they become the acceptance
  checks; default `.lc/checks.txt`), `allow:` files/regions, `@include` the region. Front matter extras:
  `small: true` (one candidate, trivial task), `careful: true` (always ends with {{CHECKER}}), `kind:` (test, ui, data,
  refactor, new-module, fix: helps rule retrieval).
- `## Review` section (2-3 sentences, optional but recommended): the pass criteria the local reviewer and judge check first, e.g. "X now happens when Y; Z was added and its sim passes; the existing W still works". Keep it to what proves the task done; the reviewer still checks bugs and the brief.
- Every task writes `<wave>/<task>.episode.json` (exchanges, judge, {{CHECKER}} notes, rules shown/cited) for the rule
  library. Log: `state/loopv4-log.jsonl`. Design: `{{LC_HOME}}/DESIGN-V4.md`.
- Slot use: each candidate is one local request, so a v4 task takes ~2 slots while writing. Size waves to the
  slot table in `{{LC_HOME}}/FINDINGS.md` section 0, not to the old "3-4 tasks".

Loop v4 additions (brief 181): (1) Citer: after the winner, one short local call lists which shown rules the diff followed or violated (writers rarely write RULES USED); violated counts as negative rule evidence. (2) Checks on a file the change CREATES, and the brief's Done-when commands, are absolute: non-zero exit = FAIL, never BLIND, and a PASS verdict cannot override a failing check. (3) Attempt budget: after `loopV4.maxAttempts` (3; front matter `attempts: N`) non-PASS runs the task ESCALATEs without writers: change approach (other harness, split, lead edit). (4) `tiny: true` (or a short rename/import/one-liner brief on at most 2 files): one writer, checks and judge only; failing checks fall back to the full loop.

## Loop v3 (`--loop v3`, rollback)
Local writer (loose, any edit form) -> {{CHECKER}} verifier in a scratch copy (applies/repairs, checks, fixes <= 30 lines
itself, else ONE fix request to the writer, max 2) -> PASS or ESCALATE. Same output and briefs as v4.

## Loop v2 (`--loop v2 --review`, old)
Worker -> combined local review -> {{CHECKER}} triage -> autofix/retry. Described in ref/WAVES.md.

## Rule library (`memory.version: 2`; v1 = old `.lcmem` lessons)
- Two shelves: global (`<lc home>/library/`, any repo: language, framework, process rules) and repo
  (`<repo>/.lcmem/library/`). Writers get <= 4000 chars of numbered rules picked by scope (task files, repo
  languages/frameworks, `kind:`) and keyword match, and may end with `RULES USED: <numbers>`.
- After each task the local builder turns the episode's writer<->reviewer exchanges into evidence cards and rule
  proposals; a deterministic filter dedupes them; the {{CHECKER}} librarian (batches, `lc library review`; starts by itself, detached, whenever
  the proposed-rules file reaches 40 pending, `library.librarianMinPending`) is the only one that accepts, merges, promotes, refines or retires rules. Never edit `rules.jsonl` by hand.
- Commands: `lc library status | search <text> | show <id> | review | import-episodes <repo> |
  audit-builder <repo> --n N | recall <repo> --cut <date>` (ref/LC-COMMANDS.md).
- `lc reply` feedback is still evidence: write it as the general rule, not the local fix.
