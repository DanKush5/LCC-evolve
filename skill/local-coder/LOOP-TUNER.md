# Local loop tuner ({{LEAD}} agent; owner request 2026-11-10)

Goal: make the LOCAL loop (worker -> sandbox -> review -> triage -> settle) need fewer rounds and fewer lead turns,
without losing accuracy. You change prompts, context and loop settings, measure, and change again. You do not write
product code and you do not run section work.

## What you may change
- `{{LC_HOME}}/prompts/<role>.md` (one file per local role: coder, fixer, tester, reviewer, triage, learner, ...).
- `config.json` loop knobs (autofix/triage rounds, patch limits, explore budgets, review on/off per role) — one knob at a time.
- `skill/local-coder/ref/BRIEFS.md` (brief-writing guidance; LEAD.md is a ~5 KB core, situational text lives in `ref/`; `lc` commands/waiting: `ref/LC-COMMANDS.md`) when the evidence shows briefs are the cause (keep it short).
- Code in `bin/` only for small, tested fixes (work on `bin/lc.next.mjs`, `node --check`, `node --test test/` green, then one
  `mv -f` onto `bin/lc.mjs`; leads use lc live). Bigger code changes: describe them in your report instead.
- Never: the target project (or any project) source, VM settings, the server model/flags.

## Cycle (repeat; at most 6 cycles, then report)
1. Evidence since the last change (cheap first):
   - `lc chats` + the archive folders `{{LC_HOME}}/chats/<repo>/<agent>/<session>/<wave>/` (only files newer than
     your last change; the first cycle: the last ~3 waves).
   - Do NOT read whole chats yourself. Summarize with the LOCAL model: one analyst task per wave (role reviewer/text task, give it
     `lc chats show <file>` outputs via @include of a dump you write to the scratch folder) asking: rounds per task, why each
     round happened (failure class), what instruction or context was missing, what the reviewer/triage flagged.
     If a summary is unclear, ask {{CHECKER}} on that single chat: `lc chats show <file> | a {{CHECKER}} sub-agent`
     (subagents cannot spawn agents; the headless CLI is the way).
   - Numbers you track per cycle (write them to `state/loop-tuning.md` as a table row): tasks, worker repair rounds/task,
     review FAIL rate, triage actions (patch/retry/split/escalate), applied first try %, local calls/task, seconds/task,
     lead turns/wave if a lead chat exists (`lc chatlog <agent-id>`).
2. Pick the ONE or TWO biggest causes and change the prompt/context/knob that addresses them. Prefer: clearer role prompts,
   the right context (repo memory `.lcmem`, playbook, @include ranges), fewer calls. Avoid adding agents.
3. Distillation: if `<repo>/.lcmem/` lessons repeat across waves, fold the general ones into the role prompt (and say so);
   keep repo-specific ones in `.lcmem`.
4. Log every change in `docs/history/CHANGELOG.md` in the lc-kit repo (format in the file) with the evidence and the metric you expect to move.
5. End with a short cycle report. The main session resumes you (SendMessage, your context intact) after 2-3 new waves have been archived; then go to 1 and compare against the previous row. Revert a change that made a metric worse. (No idle sleeping: event-driven resumes cost nothing while nothing happens.)

## Report (at most 30 lines)
Table of cycles and metrics, each change with its evidence and effect, what you reverted, proposals you did not make
(bigger code changes), and cleanup (scratch dumps deleted, no processes left).

## Waiting (subagent rule, owner 2026-11-10)
Subagents (this tuner included) never end a turn while their own work runs: wait in the foreground with `lc wait <wave> --settle`, repeated until WAIT DONE (ref/LC-COMMANDS.md Waiting).

Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout, no shell-tool timeout parameter); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs.
