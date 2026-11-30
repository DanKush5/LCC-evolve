# Manager: polish, final review, finish (MANAGER.md trigger)

- At hand-backs check `git diff --shortstat <last-polish-ref>` (initially BASE); around 5,000 changed lines put "polish due" in the batch; the architect writes the polish brief (FINAL-POLISH.md) and the manager dispatches it.
- Parked waves (`lc park list`) must be empty before the final batch: every parked wave is reviewed (ref/MGR-TIERS.md "Backlog review") and unparked first. Unreviewed parked code never reaches a gate or a commit.
- When all sections have landed: send the final batch; the architect briefs the final polish from BASE, the manager reruns the full gate, the architect writes FINAL-REVIEW.md (including its manager-state check). Its findings become fix briefs; repeat until it accepts.
- Finish: tell background QA leads to finish their current cards, write HANDOFF, clean up and hand back (the only time the manager waits on them).
- Tooling steps that need an idle lc (e.g. a live `bin/` port or skill swap the architect approved and the owner allowed): run them now, after leads are drained, never by stopping work or setting a drain hold.
- Report to the owner: what landed, gate evidence, decisions taken autonomously (DECISIONS IDs), queued owner-only actions (commit, deploy, secrets), remaining risks. Run the project cleanup rule. Only now stop.
