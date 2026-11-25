# Handoff, continuation and reports (shared by leads, architect, orchestrator)

Read this when you are about to hand back/hand off, start a continuation, or write a report.

## Lead hand-back points (LEAD.md rule 0)
Only when (a) the whole brief is done, (b) about HALF is done, (c) ~1000+ changed lines since your last hand-back (`lc changes --since <ref>`), or (d) truly BLOCKED on an architect decision (the design cannot work, you need files outside your ownership, or verification fails outside your section). Hand off yourself at ~100k context (limit 150 tool calls). Never stop while your own lc commands are pending, no interim reports.

## HANDOFF.md (`.lc/<session>/HANDOFF.md`)
Written BEFORE each wave and updated after the digest: per item wave dir, result file, applied?, failing lines; the baseline sim result; stalls; BLOCKED items with owner; copy browser/VM RESULT FAIL lines before deleting outputs. CONTINUATION START (same agent name, claims stay valid): brief + HANDOFF.md, then at most `lc audit`, `lc board`, `lc load`, ONE `lc digest <last wave>`.

## Lead final report (the architect reads only this)
0. First line: `RESULT: <DONE|PARTIAL|BLOCKED> | contracts: <unchanged|changed C#> | acceptance: <passed>/<total> | typecheck: <n> errors | handoff: <path or none>`.
1. Status, why. 2. Built vs acceptance. 3. Contract use/proposals. 4. Deviations/decisions. 5. Verification commands + results. 6. Files touched, 1-3 spot-check places. 7. Risks, BLOCKED items with owner. 8. Delegation ledger (`lc audit`, hand edits with the exception used, run count). 9. Cleanup; extra claims. 10. Process feedback (max 5 lines). No history summaries.

## Boundaries
Edit only your ownership list. Contracts in your brief are fixed: if wrong, finish the rest and propose a change. Never weaken/skip tests or thresholds. No commit/push/deploy. Missing tooling: note it in HANDOFF. Project rules (CLAUDE.md/AGENTS.md) override the skill; project cleanup rules (close servers/ports, delete scratch files) are done and reported before ending.

## Single orchestrator report to the user
What was built; tasks delegated (count, first try, repaired, by you); verification and results; what was not verified; worker tokens/time from `lc run` summaries.

## Architect report to the user
Per-section delivery, what you spot-checked, gate results, open risks, rough work split across tiers. Architect hands off at ~100k-120k context: write `.lc/<job>/ARCHITECT.md` and end with a handoff report (ARCH-OPERATE.md).
