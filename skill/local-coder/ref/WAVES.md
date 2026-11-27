# Waves: run, statuses, review, triage, retries, apply gates (shared by orchestrator and leads)

Read this when you run a wave, read a digest, handle a not-OK task, retry, or apply. Waiting syntax: LC-COMMANDS.md "Waiting".

## Wave flow
- Before each wave: read `.lc/<job>/STEERING.md`, `lc board`, `lc load`; claim what you touch (REGIONS.md). HANDOFF.md BEFORE each wave (per item: wave dir, result file, applied?, failing lines), updated after the digest.
- `parallelWaves` waves of `tasksPerWave` independent tasks per agent at once (`lc capacity`), next wave started as soon as one finishes; never check load first, the queue absorbs surplus (8 tasks run machine-wide; ref/LC-COMMANDS.md); dependent tasks are sequential; write the next briefs while tasks run. 10-90 min per wave is normal; only FAIL/ERROR/TRUNCATED/NO_EDITS/BLOCKED/CONTEXT-OVERFLOW is failed. Never take over a slow task.
- `lc run <wave> --agent <name> --settle` (background) runs every task as a pipelined chain (local writer -> {{CHECKER}} verifier in a scratch copy, loop v4 by default, v3 = rollback: see LEAD.md) and applies the PASS ones; ESCALATE notes are in `<wave>/<task>.v3note.md`; the rest of this file describes the old v2 loop (`--loop v2 --review`):  `lc apply --agent <name>` for leftovers. A hook blocks over-allowance edits: write the task, do not work around it.
- Waves by dependency: (1) types/stubs that compile, (2) acceptance tests red against the stubs, (3) core logic with those tests as `check:`, (4) wiring/UI, (5) extra edge tests. Apply a wave before writing the next so the worker sees the new code.

## Statuses
`OK` staged, verify. `PARTIAL`/`FAIL`: SEARCH blocks did not match after one self-repair round: fix the brief, rerun or write a fixer. `NO_EDITS`/`BLOCKED`: `lc show <task> --out`, improve the brief. `TRUNCATED`/`CONTEXT-OVERFLOW`: too big, follow `NEXT:` in `lc digest`, split; "Context size exceeded" = fresh small task or `lc fix`. Retry budget: 2 reruns per task, never re-run unchanged. After the 2nd failure the piece may be hand-written (single orchestrator), leads: only a glue piece that "failed twice", say so in the report.

## Self-checking workers (waves with `--review`)
1. CHECK SANDBOX: if the repo has a check VM (`lc vm check-status`), each coder/fixer/tester task's staged edits run the checks (default `.lc/checks.txt`, else the `typecheck` script). New failures go back to the SAME worker with output and a `run_command` tool, up to 2 repair rounds; failures that exist without the change are filtered.
2. Worker SELF-TESTS ("SELF-TEST: OK").
3. ONE local REVIEWER (SPEC from the brief's Fixed / Done when, BUGS: logic, edge cases, callers) sees diff, sandbox results, repo lessons.
4. TRIAGE for any task still not clean: one stateless {{CHECKER}} call returns `{action: patch|retry|split|escalate}`: patch = SEARCH/REPLACE onto the staged result (<= max(20, 15% of diff) lines), retry = `lc reply` to the same worker, split = sub-wave in `<wave>/split/`, escalate = READ FULLY with the reason. Max 2 rounds per task, then escalate. {{HARNESS}} patch lines are their own audit column. `--no-triage` falls back to one autofix round.
5. SIGN-OFF: sandbox PASS (not BLIND) + review PASS = deterministic READY; the reporter runs only for mixed results (`checks/<task>.report.out.md`). Focused check = `check:` front matter, else a runnable `npm run ...`/`node ...` line under "Done when".
Prompts live in `prompts/<name>.md` (loop tuner territory).

## Review, apply, reply
- You handle only "FOR YOU": ESCALATED = read fully; NOT APPLIED = `lc show` the diff, then `lc apply` or `lc reply`; apply `retry/...r1` when told. ESCALATED/NOT APPLIED are YOURS: resolve in 2 attempts, else HANDOFF BLOCKED(owner=architect) with the failing line. `lc digest <wave>` (one screen) lists READ FULLY (anything not OK, review FAIL/UNCLEAR, unreviewed or very large diffs, ~1 in 4 sample of double-PASS) and SKIM ONLY (double-PASS: `lc show <task> | head -60`). Never apply a READ FULLY diff unread; dismissed findings: say why in the report.
- `lc reply <task.md> "<feedback>" --run --review --agent <name>`: the worker keeps its conversation; state the RULE, not just the fix. The same finding twice = a fresh retry brief with an ordered checklist. `lc fix` = fresh attempt with findings when the conversation went off the rails. Both stage into `<wave>/retry/`.
- RETRIES CARRY EVIDENCE: quote the exact failing check lines and what the last attempt did wrong. A retry that reproduces the previous failure is a REPEAT: no third run; change approach or split, record the stall in HANDOFF.md. A retry/fixed brief is a FRESH file (never a sed patch), opens with "answer in SEARCH/REPLACE edit format" and lists every file it must touch (fixtures, tests) under "must update".
- Gates (never apply past a failing gate): sandbox FAIL needs proof it also fails at the BASE ref (`--accept-check-fail "<evidence>"` = the command's pasted output from a BASE checkout; needs architect sign-off, hand back BLOCKED). Spec FAIL needs `--accept-spec-fail "<why>"`. A BLIND gate (already failing on base; digest prints `blindDelta`) is never signed off alone: run the focused sim yourself and report it.
- Before `lc apply` of a task that REPLACES old behaviour run `lc changes --analyze`.
- After applying run the "Done when" command at once (`lc sh --explain -- "<focused cmd>"`, background). Type errors in applied code go to reply/fixer, not your hands.
- A change to shared economy/behaviour formulas can break a long-campaign balance band by knock-on: run the mechanics gate after EACH such change; on failure re-run with only that change undone before tuning.
- Sims: run the baseline ONCE and record it in HANDOFF; one sim per `lc sh` call; verify test names with the project runner first. the full regression gate, full suites, release builds, browser runs are the architect's (leads run focused checks only).
