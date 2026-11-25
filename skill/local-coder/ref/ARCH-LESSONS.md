# Architect: failure classes and avoidable costs (reference)

Read this when a lead or wave goes wrong in an unfamiliar way, or when designing the split. Evidence and sources: FRAMEWORK-NOTES.md.

## Known multi-agent failure classes (MAST, arXiv 2503.13657; shares are % of failed traces from 7 API-model frameworks: priors, not measurements for our local model) and where we guard them
- System design 44%: step repetition 15.7 (biggest single mode), unaware of termination 12.4, disobeying the task spec 11.8. Guards: stall/retry budget (ARCH-OPERATE 5b), acceptance-first (ARCH-SETUP 2), a retry that repeats the last failure counts as a stall (WAVES.md).
- Misalignment 32%: reasoning-action mismatch 13.2, task derailment 7.4, failing to ask for clarification 6.8 (the local model can never ask: the brief must carry every decision). Guards: contract registry (1c), brief lint (BRIEFS.md), out-of-scope and shared-state in briefs, STEERING.md, claims.
- Verification 24%: incorrect 9.1, missing/incomplete 8.2, premature termination 6.2. Guards: red-then-green tests, `lc apply` refusals, BLIND gates, and you re-running every acceptance command. MAST found topology changes (a separate verifier that alone can close a task) beat prompt rewording: when a failure recurs, change the wave structure, not the wording.
- Automated blame is unreliable (Who&When: ~54% agent-level, under 15% step-level accuracy): triage records contract, section, wave and diff; you decide causes.

## Avoidable costs (each cost hours)
- Too many leads: six at once saturated the server (tasks 8-10 min, "fetch failed"), leads hand-wrote code and hit the account limit. Keep 2-3.
- Folder claims on shared folders (one lead claimed all of `tools/sims/`): claim exact files.
- Every lead running whole-repo gates mid-edit: leads verify focused + type errors in their own files; you run the full gate after sections land.
- A cross-section contract landing late: build it in wave 0.
- Common rules copied into every brief: keep shared rules in ONE file briefs link to.
- Leads summarising history in reports: the report is the 10-point list.
- A section that REPLACES an old subsystem: workers drift back to the old model. Write the new types/state contract yourself (or wave 0), say what the old code becomes, tell the lead to keep workers away from old files.
- {{LEAD}} tokens share the same usage limits: the saving comes from you not reading code and diffs; keep leads lean.
