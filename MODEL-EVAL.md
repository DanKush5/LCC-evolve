<!-- template: {{LC_HOME}} is the lc install folder; seed the RESULTS LOG with your own first runs -->
# MODEL-EVAL: what to run whenever the local model changes (or lc's loop changes)

Goal: decide cheaply (about 1-2 hours of GPU, mostly unattended) whether a new model or setting is a safe drop-in, what
loop settings it deserves, and which Claude-run jobs it can take over. Run top to bottom; stop early when a step fails.
Principle: replay REAL logged inputs, grade against what actually happened, record one row per model per test in the
RESULTS LOG at the bottom. Keep the model-specific numbers in the log, not in the skills.

## Compute budget
- Quiet GPU (no leads/waves): steps 1-5 in full, about 60-90 min. Busy GPU (guest mode): at most 2 requests in flight,
  at most ~60 calls, no lc tasks, never stop or reconfigure the server. A busy server gave ~7 tok/s per request on
  2026-11-25 (12 leads' worth of slots), so a think-on call of 4k tokens takes 10 min: prefer think-off there.
- Everything below talks to the OpenAI-compatible API directly unless it says `lc`.

## 1. Preflight (5 min, no GPU load)
- Architecture: `gguf` header or model card: same family as the last model (e.g. `qwen3_5`, layers, KV heads)? Same KV
  cost per token means the same slot/pool settings hold; a different one needs the slot sweep (FINDINGS section 0).
- VRAM: file size + KV (q8, `-c` x per-token KV) + ~1.1 GB desktop must fit with >= 300 MB free; `lc calibrate` rejects
  spill into shared memory.
- Server flags: `--jinja`, `--reasoning-budget`, `-np`, `-c`, `-ub` as in config.json; start with the SAME flags first.
- Think switch: send one request with `chat_template_kwargs.enable_thinking:false` and one with true; the off answer must
  have no reasoning_content and clearly fewer tokens. Check the reasoning-budget stop works (no run to max_tokens).
- Rollback: copy config.json to `state/backup-pre-<model>-<date>/` BEFORE switching.

## 2. Speed replay (bench-real set, 5 min quiet GPU)
`node bench-real.mjs run --n 9 --label <model> --set {{LC_HOME}}/state/set-v4-16k.json` (n9, 3 rounds, teacher forced, think on).
Record total tok/s, decode tok/s per task, prompt tok/s, VRAM. Acceptable: within about 10% of the previous model.
(`state/ornith-cmp-report.md` shows the combined speed + 4-task harness that did this on 2026-11-25.)

## 3. Quality on real lc tasks (20 min quiet GPU)
Run the 4-task check (coder, tester, scout, think-off coder: see `state/ornith-cmp-report.md` for the task files) with
`lc run`, then compare PASS, fix rounds, local tokens, wall, and read the two diffs. 4 tasks only catch red flags: the
real verdict comes from step 4 over the next waves.

## 4. Loop-structure questions (from real waves, no extra GPU)
Questions Q1-Q12 are in `<repo>/.lc/<job>/LOOP-QUESTIONS.md` (copy to the new wave dir). Measure from each wave's
`*.episode.json` / `*.result.json` / `state/loopv4-log.jsonl`; a read-only analyst does it after the first leads report:
Q1 first-try quality (candidate 1 passes checks and review in round 0), Q2 candidates 1 vs 2 (how often does candidate 2
win?), Q3 reviewer precision, Q4 judge value, Q5 Haiku triggers (`haikuWhy` in the log: on 2026-11-25 "judge confidence
low" fired 97 of 108 Haiku rows, "no candidate passes" 57), Q6 thinking on/off/budget (runaway reasoning, TRUNCATED), Q7 format
health (NO_EDITS, TRUNCATED, anchors), Q8 task size vs pass rate, Q9 explore/scout need, Q10 library citations, Q11 lead
Claude tokens per applied line, Q12 `lc qa cardtest --all`. Candidate changes C1-C7 in that file are decided from the numbers.
Controlled A/B (only with no leads running): bench-replay a fixed set with candidates 1 vs 2, judge on/conditional,
think off/on/budget, brief detailed vs goal-only, task size 300 vs 700 lines.

## 5. Claude-job replacement tests (replay script, 15-40 min)
Script and inputs: `state/model-eval/replay.mjs` + `inputs/` (kept for re-runs; `node replay.mjs build` rebuilds the
inputs from the current logs, read-only). Jobs: Haiku triage (10 real round-1 decisions from loop v2), Haiku
finding-dedupe card (3 qa-card cases with regexes), Haiku librarian (A: 6 real pending proposals Haiku left alone;
B: 8 proposals Haiku rejected, with the 156-rule catalogue = ~28k prompt tokens each).
```
node replay.mjs run --label <model> --only triage --modes off,on --reps 1 --max 20      # concurrency capped at 2
node replay.mjs run --label <model> --only dedupe --modes off,on --reps 2 --max 12
node replay.mjs run --label <model> --only librarian --modes off,on --reps 1 --max 4
node replay.mjs grade --label <model>         # agreement with the logged Claude answer, JSON validity, tokens, seconds
```
Refreshing the inputs after weeks of new logs is worth it; replace the librarian A/B inputs once `lc library review` has
run again (its inputs are not logged, so they are rebuilt from pending.jsonl / rejected.jsonl). Not testable by replay:
Haiku verifier (needs shell + edits in a scratch repo), chat review (no logged outputs, long digests), leads (Sonnet,
multi-hour agents); judge those with step 4 (Q5, Q11) instead.
Verdict rule: REPLACE when agreement >= 90% with no harmful answer and valid format >= 95%; REPLACE WITH FALLBACK when
agreement is 60-90% or answers are valid but sometimes harmful and a cheap check (JSON validity, confidence field,
second opinion) can route the rest to Haiku; KEEP CLAUDE below that or when a wrong answer silently changes shared state.

## 6. Adopt, tune, log
Switch the default only after steps 1-3 pass; write a rollback line in CLAUDE.md/FINDINGS; add the RESULTS LOG rows;
let a loop-tuner apply step-4 changes (LOOP-TUNER.md); re-check after 2-3 waves (`lc digest` fix rounds, ESCALATE rate).

## RESULTS LOG (one row per model per test, dated; details linked)
| date | model | test | result | detail |
|---|---|---|---|---|
| YYYY-MM-DD | <model> <quant> | speed replay / 4 real lc tasks / Claude-job replay / live waves | <numbers> | <verdict or link> |
