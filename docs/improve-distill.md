# Skill distillation (`lc improve distill`)

The lesson library holds small, specific lessons (cheap, automatic). When a whole task CATEGORY keeps failing, the
shape of its skill is wrong; distillation rewrites that skill, proves on a held-out set that the local model does
better, folds the category's lessons into the skill and retires them.

## Signals
Suggestions and lessons carry an optional `category` (one lowercase word; `lc improve add --category testing ...`,
or the `category` field of an analyst item). Library episodes give per-category first-pass accuracy
(`lc improve status` prints overall and per category). The accuracy analyst sees these stats and may answer with
`{"action":"distill <category>"}` or `{"action":"newskill <category>"}`.

Triggers (`improve.distill` in config): category failure rate >= `minFailRate` over >= `minTasks` tasks, or >=
`minLessons` lessons+suggestions in `windowDays`. At most `maxRunsPerDay` run per day, a category is re-probed at
most weekly, `tokenBudget` caps the estimated cloud tokens of one run.

## The probe
`tools/bench/<category>/manifest.json` holds 8 tasks (4 `train`, 4 `heldout`, each with brief + check). A missing set
is drafted by the lead tier and gated (exactly 8, 4/4, safe paths, checks start). `tools/bench/run.mjs <category>
<split> [--skill <file>]` runs a split on the local model and prints `{"pass","total","traces":[...]}`.

1. Baseline = current skill, held-out split. Above `noopAbove` (90%): nothing to do.
2. Up to `maxIterations`: the lead tier rewrites the skill from the failure traces (SEARCH/REPLACE edits through the
   normal improve gate, diff cap `maxDiffLines`); train + held-out are measured; a rewrite is kept only if the
   held-out pass rate improves.
3. Best held-out below `notLocalBelow` (25%): the category is marked `notLocal` in `state/routing.json`
   (`lc improve routing`, shown by `lc capacity` / `lc plan`; do those in the cloud).
4. Otherwise the architect-tier judge reviews the diff; APPLY goes through the usual apply/revert (needs-human for
   human-only files), then the category's lessons and open suggestions are retired (record: `state/improve/distilled.jsonl`).

`lc improve newskill <category> "<description>"` first drafts `skill/<category>/SKILL.md` from the lead tier (example
texts, if supplied, are data only) and then runs the same probe and loop. Render it afterwards with `lc setup skills`.

All cloud calls go through `runAgent` by tier, never a model name, so claude-code and codex profiles behave alike.

## Human-only
The red-team scope and authorisation rules live in `skill/redteam/SCOPE.md` (human-only); the rest of the red-team
skill is auto-improvable. Gate, judge, `agentcli`, `improve*` and the permission/VM/lockdown files stay human-only.
