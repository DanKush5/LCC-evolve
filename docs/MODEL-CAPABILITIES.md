# What the local writer model is good and bad at (routing evidence)

Measured 2026-11-27 with a replay bench: 26 real tasks from a TypeScript game project, each with a known-good landed
outcome, replayed on scratch trees at a fixed commit, the checker (Haiku) OFF so the RAW local draft is scored. Each task
has an executable acceptance check (its Done-when plus a check for the defect that had to be repaired live). Model:
Ornith-1.5-9B Q4_K_M (Qwen3.5-9B architecture), loop v5, thinking on, llama.cpp on one 12 GB GPU. Small samples (1-4
tasks per type, one run): treat as direction, re-measure after model or loop changes (MODEL-EVAL.md).

Goal of the local model (owner): drafts are STARTING POINTS that save Claude tokens, not a replacement for Claude.
So the deciding number is Claude cost to finish the task from the draft vs from scratch, at acceptable wall time.

## Verdict per task type

| Task type | Raw draft accepted | Verdict | Notes |
|---|---|---|---|
| Small fix in 1-2 files (rename, dead code, type errors) | 3/3 | GOOD: send | fast (4-15 k tokens) |
| Edit inside a named region of a very large file (wiring) | 3/3 | GOOD: send with `#region` allow | one draft passed but missed edge cases (graded 6/10): keep a reviewer |
| Small UI component change (prop, element, class) | 2/2 | GOOD: send | |
| New pure module with the API fixed in the brief | 2/4 | OK: send + refine | failures = runtime errors in its own sim |
| New headless probe / sim / test file | 1/7 | CLAUDE DIRECT (draft lowers final quality, see grades) | drafts usually crash at runtime (undefined name, TDZ, wrong field); cheap for the checker to repair |
| Extending an existing test file | 0/1 | CLAUDE DIRECT | same failure mode as new sims |
| Text rewrite to hard limits (N chars / sentences) | 0/2 | BAD: do not send | left the same over-limit strings twice; 37-50 min per task |
| Multi-file sweep with "do not weaken X" constraints | 0/2 | BAD: do not send | answered in prose / weakened an assertion |
| Game AI / balance / cross-module logic | 0/2 | BAD: do not send | import-cycle trap, half the brief missed; 40-60 min |

Other model: Qwen3.5-9B on 7 of these tasks: raw 1/7 vs Ornith 5/7 at ~12% fewer tokens, same repair cost. Keep Ornith.

## Cost of finishing (all 26 tasks)
| Route | Accepted | Claude cost |
|---|---|---|
| local draft + Haiku repair | 19/25 | $0.48 |
| Haiku from scratch | 19/25 | $1.19 |
| Sonnet from scratch | 18/24 | $3.33 |
| local draft + Sonnet repair | 17/25 | $3.53 |
Local wall time: median ~24 min per task with 4-8 tasks sharing the GPU (~170 tok/s total). Claude alone: a few minutes.
Use the local route where a 10-20 min wait is fine (batch, off the critical path); Haiku direct when someone waits.

## Blind quality grades (Sonnet grader, 1-10, all 26 tasks, $0.98)
| Route | Mean | Probes/sims/tests | Small fix | Region edit | Text | AI logic |
|---|---|---|---|---|---|---|
| raw local draft | 3.6 | 1-2.5 | 9 | 7 | 4 | 3 |
| local draft + Haiku repair | 6.8 | 5-6 | 9 | 8 | 8 | 8 |
| local draft + Sonnet repair | 7.4 | 5-8 | 9 | 9 | 8 | 8 |
| Haiku from scratch | 7.9 | 7-9 | 9 | 8 | 8 | 8 |
| Sonnet from scratch | 7.6 | 7-9 | 9 | 8 | 6 | 6 |
Findings: (1) on test-like work (new probes, sims, tests, sweeps) a local draft ANCHORS the repairer: it patches the draft
until checks pass instead of writing a good test, so quality drops 2-3 points vs from scratch. Route these to Claude
(Haiku) directly. (2) On small fixes, region edits and UI changes the draft costs no quality and saves ~60% of Haiku
cost: keep them local. (3) Haiku from scratch matched Sonnet from scratch at about a third of the cost.

## Refinements for the OK types
- The Done-when command (e.g. run the new sim) must be one of the checks the loop runs; type-checking alone does not run
  files outside the compiled tree, so crashing sims "passed" before.
- Name the exact functions/fields to call and @include the lines of a reference file of the same kind.
- Acceptance commands in the brief must expose the real risk (e.g. run the test that imports the module, not only the
  type check): one task failed for every model including Sonnet because its Done-when could not reveal the bug.

## Context mechanics (why throughput was capped)
Concurrency was limited by the KV admission estimate (contexts grow to 30-65 k with 30 reads), not by slots. Now: hard
per-task cap (`compact.maxTaskTokens`), idle editable reads stubbed past `editableAfterTokens`, pool-pressure compaction
of the largest contexts, admission raised to 93%. Raising server `-c` into the last ~0.5 GB of VRAM spilled to shared
memory (2 tok/s per slot): pinned buffers need that headroom.
