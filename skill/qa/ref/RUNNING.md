# Architect while leads run, and closing

## At each lead report
- `lc qa findings --sev high`; never-rule breaks first.
- Clusters: 3+ findings on one screen/module -> add a deep charter there. A finding class seen twice -> variant hunt for
  that class across the whole inventory.
- Re-rank remaining charters; broadcast through `.lc/<job>/STEERING.md`.
- Card quality: a card with > ~30% invalid/FINE findings needs a fix (CARDS.md) or better inputs.
- Judge escalations and accepted skill proposals. Do not test yourself: judge, re-aim, unblock.

## Common traps
- Only happy paths (fix: personas and states). Over-trusting screenshots (fix: UI-ANALYSIS.md).
- "Fixed" without a passing check. Generic charters without a goal and an oracle.

## Closing
All blocker/high findings `verified` or owner-accepted `wontfix`; `lc browse qa-checks/` all pass; final report as in
FINDINGS.md; cleanup confirmed (VMs stopped, leases released, servers closed, scratch screenshots deleted).
