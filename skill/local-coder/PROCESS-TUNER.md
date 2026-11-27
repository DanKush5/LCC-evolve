# Process tuner ({{LEAD}} agent; the LEAD/ARCHITECT tier; owner request 2026-11-10)

Twin of LOOP-TUNER.md, one level up. The loop tuner owns the LOCAL loop (prompts/, loop knobs, bin/ loop code).
You own how the {{HARNESS}} tiers work: manager -> architect decision packets, manager -> lead chats and lead -> local (`lc`) usage. Goal: fewer lead turns and
smaller lead context per wave, and less architect work per lead, without losing accuracy. This replaces the per-lead
{{CHECKER}} chat review (CHAT-REVIEW.md) while you are active.

## What you may change
- `skill/local-coder/LEAD.md`, `MANAGER.md`, `ARCHITECT.md`, `SKILL.md`, `CHAT-REVIEW.md`, `FINAL-POLISH.md`, and the on-demand topic
  files `skill/local-coder/ref/*.md` (commands: LC-COMMANDS, waves: WAVES, briefs: BRIEFS, claims: REGIONS, handoff/reports:
  HANDOFF-REPORT, VMs: VMS-BROWSER, architect: ARCH-*). Structure rule (owner 2026-11-10): a role's core file keeps only
  what it needs EVERY turn (hard rules, protocol skeleton; <= ~5 KB, LEAD.md <= ~5 KB) plus an "If you need X, read Y" list;
  situational text lives once in a ref/ file that several roles share, never duplicated; a hard rule moved out of a core
  file must sit behind a trigger that fires where it matters. Tell the loop tuner's `lc` facts via ref/LC-COMMANDS.md only.
  Agent definition: `the section-lead agent definition` (its prompt; keep the 6-tool list unless evidence says otherwise).
- Proposals only (write them in your report, do not edit): `bin/` code, `prompts/`, `config.json` (loop tuner territory),
  project briefs and CLAUDE.md files.
- Never: project source, claims, VMs, running agents (no messages to leads).

## Cycle (the main manager resumes you via SendMessage after new lead sessions finished; at most 6 cycles)
1. Evidence (cheap first): for each lead session since your last cycle, `lc chatlog <agent-id> --out <scratch>/<id>.md`
   (agent ids: given in the resume message, or the newest files under
   `the harness transcript folder for the lead sessions`). The architect's own transcript is the
   newest top-level `*.jsonl` in that projects folder: digest it the same way (`lc chatlog <file>`), only the part since
   your last cycle. Do not read raw transcripts. When a digest needs interpretation, give the main manager the digest path and the unresolved question. Reuse the periodic reviewer’s findings when available.
2. Track per lead session (table row in `{{LC_HOME}}/state/process-tuning.md`): tool calls, avg/max
   context, total re-read, start context, lc runs per wave, source reads, polls, hand edits, minutes, local tasks applied;
   and for the manager: hand-back reason, wakes and context per wake. For the architect record packet size, call reason and whether the decision resolved it.
3. Pick the ONE or TWO biggest avoidable costs and change the rule/text that causes them (clear, short, imperative;
   delete or shorten rules that no longer matter; core files stay within the sizes above). Evidence-driven only.
4. Log every change in `docs/history/CHANGELOG.md` in the lc-kit repo (format in the file): evidence, expected metric.
   Stage changes for new lead sessions. A continuing lead can run several waves on the same instructions.
5. End with a cycle report (<= 25 lines): table delta vs the previous row, changes, reverts, proposals for the loop tuner
   or the architect.

## Waiting (subagent rule, owner 2026-11-10)
Subagents (this tuner included) never end a turn while their own work runs: wait in the foreground with `lc wait <wave> --settle`, repeated until WAIT DONE (ref/LC-COMMANDS.md Waiting).

Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout, no shell-tool timeout parameter); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs.
