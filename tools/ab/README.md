# A/B test for coder prompts

Compares two versions of the worker's coder prompt (loop v5) on the local model, on 10 small tasks with known-good tests. Use it before keeping a prompt change (for example the LEAN RULE in `prompts/coder-v5.md`) and on any machine with a working `lc`.

```
node tools/ab/run.mjs --a git:HEAD:prompts/coder-v5.md --b prompts/coder-v5.md
node tools/ab/run.mjs --a old.md --b new.md --difficulty easy,medium --reps 3
```

| option | meaning |
|---|---|
| `--a`, `--b` | prompt file, or `git:<ref>:<path>` (the committed version, to compare against your working copy) |
| `--reps N` | runs of every task per arm (default 2) |
| `--difficulty` | `easy,medium,hard` (default all) |
| `--tasks b1,c1` | explicit task ids (overrides `--difficulty`) |
| `--dir D` | scratch folder (default: temp) |
| `--agent NAME` | agent name for the lc queue (default `ab`) |

## What it does
1. Builds a scratch git repo from `tools/ab/suite` (small JS project, one acceptance test per task) and one wave per arm and rep.
2. Runs both arms at the same time. Each `lc run` gets `LC_CODER_PROMPT=<its prompt>` (honoured by loop v5 in `bin/chainv5.mjs`), so no global prompt is swapped and nothing needs restoring if you interrupt it. The two prompt copies in `<home>/prompts/` are removed at the end.
3. Applies nothing, learns nothing (`--no-learn`). Prints and writes `report.md` and `results.json` in the scratch folder: pass rate, changed lines, changed lines relative to a short reference solution, local tokens and seconds, overall and per difficulty / task type.

## Time
Tasks take 10 to 60 s each, but eight run at a time and the KV budget limits the queue. 10 tasks x 2 reps x 2 arms (40 tasks) is about 10 to 20 minutes on one GPU; `--difficulty easy,medium --reps 2` (32 tasks) is a little less. More reps lower the noise: with fewer than 20 passing tasks per arm, differences under about 10% of changed lines are noise.

## Suite
`suite/suite.json` lists the tasks with type, difficulty and the size of the reference solution.

| difficulty | tasks |
|---|---|
| easy | `b1` fix order-total rounding, `b2` fix pagination, `e1` add 25 table entries, `e2` rename a function across 6 files |
| medium | `c1` add output formats to a list command, `c2` add once/wildcard/safe-emit to an emitter, `d1` deduplicate three report helpers, `d2` convert a store from callbacks to promises |
| hard | `a1` LRU cache with TTL (new module), `a2` CSV parser with quoting (new module) |

Every task's test fails on the starting code and passes with the solution in `suite/ref/` (checked by `test/ab-suite.test.mjs`). To add a task: starting files in `suite/src`, test in `suite/test/<id>.test.mjs`, brief in `suite/tasks/<id>.md` (use `{{NODE}}` for the node executable in `check:`), solution files under `suite/ref/src`, entry in `suite.json`.

## Limits
Loop v5 only (the env override is read there). Tasks are small by design, so this shows whether a prompt change helps or hurts on typical small jobs; it does not measure large multi-file work.
