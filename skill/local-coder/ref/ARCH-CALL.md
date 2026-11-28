# Calling the architect

The architect ({{ARCHITECT}}) is spawned ONCE per job by the manager and stays addressable: later calls resume the same agent (Claude Code: `SendMessage` to its recorded agent ID; Codex: continue the same `lc-architect` child). It is idle (free) between calls. At ~80k context it writes `.lc/<job>/ARCHITECT-STATE.md` (one page: goal, intake answers, active design, open items, decision IDs) and the manager spawns a fresh architect from that file plus DECISIONS.md.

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
| Final review | Review the integrated result against intent; write FINAL-REVIEW.md. |

If evidence is missing, name the exact file/range or command; the manager gets it into the next batch. Work from the batch evidence plus `lc ask`/`lc outline`/`lc changes --analyze`; no recursive exploration.

## Outputs (the architect writes them; the manager writes none of these)

- **PLAN.md**: design, the reason for each material choice, section DAG, contracts, acceptance commands, integration gate. Mark superseded choices.
- **DECISIONS.md**: one short entry per batch item (ID, item, decision, why, affected owners, next action).
- **WAVES.md + briefs**: the wave queue with every implementation, polish and tooling brief of the wave at once (path, order/dependencies, paths to claim, acceptance command the manager reruns); add the next wave when it can be planned, so the manager never asks what is next per lead. Support agents (continuous QA lead, librarian, loop tuner, chat reviewer) are started by the manager itself.
- **STEERING.md** (< 2 KB): shared lead steering.
- **FINAL-REVIEW.md**: reviewed ref, verdict, evidence, each finding with file, owner and recheck.

Reply to the manager with only: decision IDs, WAVES.md entries added, leads to resume or stop, output paths.
