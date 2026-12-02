# Living state files (one pair per job)

Purpose: a completely new manager and a completely new architect resume exactly where the last ones stopped, with no transcript and no agent ids. Both files live in `.lc/<job>/`. They REPLACE, never append: rewrite stale lines so the file always describes now. Agent ids are informational only; never rely on resuming one.

## ARCHITECT-STATE.md (owner: architect; hard cap ~6 KB, rewritten, never a log)
Refresh at intake/plan, at the end of every batch reply, before the final review, since the next batch goes to a fresh architect (ARCH-CALL.md). Sections:
- Header: `Updated <date>, batch <NN>, by architect <id>. Agent ids informational only.`
- Goal and intake: owner answers verbatim or a pointer to DECISIONS.md "Intake"; the owner-conservative defaults chosen; owner-only actions.
- Current design and why (short).
- Decision index: `D1..Dn`, one-line gist each (full text stays in DECISIONS.md).
- Wave queue status (WAVES.md entries: done, running, planned).
- Open questions / waiting on.
- Successor must NOT redo (settled plans, decisions, owner-only steps, files not to edit by hand).
- Where things are: findings, handoffs, briefs folder, next free brief number, registry, gate commands.
- Tool quirks (things that cost time once).

## MANAGER-STATE.md (owner: manager; hard cap ~6 KB, rewritten; log lines go to the manager log file `.lc/<job>/MANAGER.md`, not here)
Refresh on every wake that changed something (see MANAGER.md wake check). Sections:
- Header: updated time, repo, rules files, the manager's role limits.
- Situation: every agent with brief, status, HANDOFF file; background leads; architect (id informational).
- Claims snapshot: pointer only, `lc board` is the truth.
- Gate results: last run, which commands, red or green.
- Batch status: open BATCH-NN, sent or not.
- Wake routine (short).
- Next actions (ordered, concrete).
- Parked backlog: `parked <n>` (pointer `lc park list`), which lead reviews it.
- Restart recipe: ref/MGR-INTAKE.md "New-manager bootstrap".
- Cold-start test (D53): a new manager with only this file, ARCHITECT-STATE.md, DECISIONS.md and `lc board` must know every live agent (id, brief, status), every open batch, the tier, the parked backlog and the next action. Write it so; compaction summaries are never the source.
- Quirks.
- `Architect check <date>`: the architect's few-line steering corrections from the last manager-state check (ref/ARCH-CALL.md), until the manager applied them. The architect writes only this block, never the rest of the file.

## Rules for both
- Pointers over copies: name the file, not its content. No code, no secrets, no personal data.
- A successor reads the state file first, then DECISIONS.md, WAVES.md, `lc board`; it trusts the state file for "what is next" and the evidence files for "what is true".
- Over the cap: move detail into DECISIONS.md/PLAN.md and keep the pointer.
