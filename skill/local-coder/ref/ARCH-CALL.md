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
| Parked backlog, bulk mode (ref/MGR-TIERS.md) | Unreviewed parked waves are never gated, applied or committed. At normal, order the backlog review before new waves; over the cap, pick which parked waves to review first or drop. |
| Wave end / review evidence | Read gate results plus the top 3 risk-ranked diffs of the wave (risk paths in PLAN.md, then size); not every diff (D52). A defect found there becomes a fix brief and widens the risk paths. |
| Final review | Review the integrated result against intent (gate results + risk-ranked diffs, parked backlog empty); write FINAL-REVIEW.md, including a manager-state check. |

## Manager-state check (owner 2026-11-30)
Cadence: every 3rd batch, at every batch that closes a wave after >= 2 waves without a check, and in the final review. The manager marks it due in the batch. Check, from MANAGER-STATE.md, `.lc/<job>/MANAGER.md` (wake lines), `lc board`, `lc park list`, `lc usage`, `lc stats --since <last check>` and `tools/review-metrics.mjs --since <last check>` (manager chat):
1. State truth: every live agent, claim holder, open batch and parked wave in MANAGER-STATE.md matches `lc board`/registry; no stale ids or "running" for finished agents; next action concrete; cold-start complete (ref/STATE-FILES.md).
2. Queue discipline: pool <= 5; idle-slot gaps acted on (wake lines show action, `lc stats` idle by "no tickets"); lone-lead tail; no spawn held while idle; WAVES.md never ran dry without a batch.
3. Hand-back discipline: `lc audit` before release, acceptance rerun recorded, risk reviewer started where due, claims released only after the rerun, no manager source edits.
4. Tier and tokens: tier mode followed (bulk park in lean/hold, backlog review first at normal); polls, source reads and turns of the manager chat in line with the last check.
5. Batches: evidence-only items, send triggers kept, one open batch.
Correct what is wrong with quick STEERING edits only (owner 2026-11-30): a few lines in MANAGER-STATE.md's `Architect check <date>` block (correct a wrong fact, redirect the queue, add a warning). Never rewrite MANAGER-STATE.md wholesale; the manager owns it and applies the corrections. When the same manager error repeats (seen in an earlier check, or twice in this one), edit the manager skill (MANAGER.md, ref/MGR-*.md; kit templates) so the rule prevents it, and name the edit in that block. Record one DECISIONS line.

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
