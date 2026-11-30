# Calling the architect

The architect ({{ARCHITECT}}) is spawned FRESH by the manager for every batch (a resumed architect re-reads its whole growing context on each call; a fresh one reads only the state files). Resume the recorded agent (Claude Code: `SendMessage`; Codex: the same `lc-architect` child) only for a follow-up inside the same batch while its reported context is under ~150k. The manager spawns it with "read ARCHITECT-STATE.md, DECISIONS.md, WAVES.md, MANAGER-STATE.md, then answer BATCH-NN". The state files are defined in ref/STATE-FILES.md.

## Intake: the only time the owner answers

The owner is available for the first ~5-10 minutes of a job only. In the first reply return EVERY question whose answer would materially change what gets built (usually 1-5): visible outcomes, priorities, hard exclusions, delegated authority, fallbacks for "if X fails". Give concrete choices and their consequence. Resolve technical facts from evidence yourself; never ask what the repo can answer. Record the answers verbatim in DECISIONS.md "Intake"; for unanswered questions record the owner-conservative default you chose and why.

After intake, never ask the owner. Decide yourself and write the rationale. Owner-conservative means: smallest change to the approved scope, no weakened tests/bands, reversible, matching existing behaviour and project rules. A decision that would need an off-limits action (commit, push, deploy/publish, store submission, secrets/signing, deleting owner data, spending money) is parked as "owner-only" for the final report; independent work continues.

## Batches

After planning the manager sends items in batches (`.lc/<job>/BATCH-NN.md`, see MANAGER.md), never one by one. Typical items:

| Item | What you do |
|---|---|
| Contract change | Decide, version the contract, update affected briefs. |
| Stall (same failure twice, partial twice) | Re-plan the split or assign the piece differently; no third identical retry. |
| Cross-section design question | Decide ownership and shape. |
| Balance / scope question | Decide owner-conservatively from the measurements given; record why. |
| Tooling defect | Fix the skill/tool yourself if small, else write a tooling-agent brief; mid-job only if it unblocks work. |
| QA findings | Triage, write fix briefs. |
| Next wave / polish due | Write ALL briefs of the next wave at once into WAVES.md (or the polish brief). |
| Unexplained red gate | Diagnose from the evidence or request one exact check. |
| Monitor / health alert, drain hold | Production must keep running (owner rule). Pick a remedy that does not stop the queue or the server: a threshold or config fix, fewer slots, or a tooling fix (yourself if small). Release a stray hold. Record the reason. |
| Final review | Review the integrated result against intent; write FINAL-REVIEW.md. |

If evidence is missing, name the exact file/range or command; the manager gets it into the next batch. Work from the batch evidence plus `lc ask`/`lc outline`/`lc changes --analyze`; no recursive exploration.

## Outputs (the architect writes them; the manager writes none of these)

- **PLAN.md**: design, the reason for each material choice, section DAG, contracts, acceptance commands, integration gate. Mark superseded choices.
- **DECISIONS.md**: one short entry per batch item (ID, item, decision, why, affected owners, next action).
- **WAVES.md + briefs**: the wave queue with every implementation, polish and tooling brief of the wave at once (path, order/dependencies, paths to claim, acceptance command the manager reruns); add the next wave when it can be planned, so the manager never asks what is next per lead. Support agents (continuous QA lead, librarian, loop tuner, chat reviewer) are started by the manager itself.
- **ARCHITECT-STATE.md**: the living one-file resume point (ref/STATE-FILES.md), refreshed at the end of every batch reply; rewritten, never appended.
- **STEERING.md** (< 2 KB): shared lead steering.
- **FINAL-REVIEW.md**: reviewed ref, verdict, evidence, each finding with file, owner and recheck.

**Restart (context).** Every batch ends with ARCHITECT-STATE.md refreshed, since the next batch goes to a fresh architect. If a same-batch follow-up pushes you past ~150k, finish the batch, refresh ARCHITECT-STATE.md (rewritten, complete enough to resume from alone) and say "restart me" in the reply. The manager then spawns a fresh architect from ARCHITECT-STATE.md, PLAN.md, DECISIONS.md and WAVES.md (the mechanism of ref/STATE-FILES.md); do not keep working past the limit. Wait only with `lc wait`, never with sleep loops or polls.

Reply to the manager with only: decision IDs, WAVES.md entries added, leads to resume or stop, output paths.
