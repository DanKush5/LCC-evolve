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
`node bench-real.mjs run --n 9 --label <model> --set state/set-v4-16k.json` (n9, 3 rounds, teacher forced, think on).
Record total tok/s, decode tok/s per task, prompt tok/s, VRAM. Acceptable: within about 10% of the previous model.
(`state/ornith-cmp-report.md` shows the combined speed + 4-task harness that did this on 2026-11-25.)

## 3. Quality on real lc tasks (20 min quiet GPU)
Run the 4-task check (coder, tester, scout, think-off coder: see `state/ornith-cmp-report.md` for the task files) with
`lc run`, then compare PASS, fix rounds, local tokens, wall, and read the two diffs. 4 tasks only catch red flags: the
real verdict comes from step 4 over the next waves.

## 4. Loop-structure questions (from real waves, no extra GPU)
Questions Q1-Q12 are in `<repo>/.lc/wave6-1125/LOOP-QUESTIONS.md` (copy to the new wave dir). Measure from each wave's
`*.episode.json` / `*.result.json` / `state/loopv4-log.jsonl`; a read-only analyst does it after the first leads report:
Q1 first-try quality (candidate 1 passes checks and review in round 0), Q2 candidates 1 vs 2 (how often does candidate 2
win?), Q3 reviewer precision, Q4 judge value, Q5 Haiku triggers (`haikuWhy` in the log: on 2026-11-25 "judge confidence
low" fired 97 of 108 Haiku rows, "no candidate passes" 57), Q6 thinking on/off/budget (runaway reasoning, TRUNCATED), Q7 format
health (NO_EDITS, TRUNCATED, anchors), Q8 task size vs pass rate, Q9 explore/scout need, Q10 library citations, Q11 lead
Claude tokens per applied line, Q12 `lc qa cardtest --all`. Candidate changes C1-C7 in that file are decided from the numbers.
Controlled A/B (only with no leads running): bench-replay a fixed set with candidates 1 vs 2, judge on/conditional,
think off/on/budget, brief detailed vs goal-only, task size 300 vs 700 lines.

## 5. Claude-job replacement tests (replay script, 15-40 min)
Script and inputs: `state/model-eval-1125/replay.mjs` + `inputs/` (kept for re-runs; `node replay.mjs build` rebuilds the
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
| 2026-11-22 | Qwen3.5-9B Q4_K_M | live waves (3 leads, loop v4, library v2) | 19 OK / 4 ESC of 23 runs; 46 candidates, 49 fix rounds; judge patched 3; Haiku in 9 runs; 0/195 rule citations; 62% prompt-cache hit | dev-notes/reports/lc-v4-first-live-run.md |
| 2026-11-25 | Qwen3.5-9B | speed replay n9 set-v4-16k | 182.4 tok/s total, 39.6 decode/task, 2029 prompt tok/s, VRAM 11.2 GB | FINDINGS section 0 |
| 2026-11-25 | Qwen3.5-9B | 4 real lc tasks | 4/4 pass, 33.7k tok, 321 s, 3 fix rounds, think-off task 820 tok | state/ornith-cmp-report.md |
| 2026-11-25 | Ornith-1.5-9B | speed replay n9 set-v4-16k | 173.3 tok/s (-5%), 34.5 decode/task, 1982 prompt tok/s, VRAM 11.5 GB | FINDINGS section 0 |
| 2026-11-25 | Ornith-1.5-9B | 4 real lc tasks | 4/4 pass, 25.8k tok (-23%), 208 s, 1 fix round, think-off task 420 tok | state/ornith-cmp-report.md |
| 2026-11-25 | Ornith-1.5-9B | Claude-job replay: Haiku triage (10 real, think off / on) | action label = Claude's: 4/10 off, 6/10 on; usable JSON 4/10 off, 5/10 on; patch blocks usually malformed (JSON objects instead of SEARCH/REPLACE text); 181 / 3087 out tok | KEEP CLAUDE (and loop v2 triage is retired) |
| 2026-11-25 | Ornith-1.5-9B | Claude-job replay: finding-dedupe card (3 cases x2) | think off 0/6 pass (73 tok, 4 s); think on 4/6 (types 2/2, volume 2/2, batch 0/2; 1079 tok, 49 s); Haiku proxy 2026-11-24: batch FAIL, types/volume flaky | REPLACE WITH FALLBACK (think on + id-coverage check, else Haiku) |
| 2026-11-25 | Ornith-1.5-9B | Claude-job replay: librarian A (6 pending Haiku left) / B (8 Haiku rejects) | think off: rejects 7/8 like Haiku, accepts all 6 of A; think on: rejects 5/8, accepts/merges 3 of B and 3 of A; valid JSON 4/4; ~28k prompt tok; 27 s off / 170 s on | KEEP CLAUDE (local only as reject pre-filter) |
| 2026-11-25 | Ornith-1.5-9B | Haiku verifier, chat review, leads | not testable by replay (shell/edits, no logged outputs, multi-hour agents) | step 4 Q5/Q11 |
(replay run on a busy server: ~7 tok/s per request, 36 calls total; label `ornith` in state/model-eval-1125/results.jsonl)

| date | model | test | result | detail |
|---|---|---|---|---|
| 2026-11-26 | Ornith-1.5-9B, loop v5 | live wave (Crown-Hearth, 3 leads, 2.1 h) | 14 task results: 10 OK / 4 ESCALATE (2 writer format/NOOP, 1 wrong sim, 1 browser BLOCKED); ~380 changed lines landed (~175/h); ~1.0k local tok per landed line incl. failed runs (v4 night 5-7k); Haiku group pass FIXED 9 of 10 drafts, ~$0.08 total; mean slot concurrency 1.27, 0% of time with >= 6 busy | dev-notes/reports/199-loop-analyst.md |
| 2026-11-25 | Ornith-1.5-9B, loop v4 | live wave night (4 leads) | ~130 lines in 3 h (~43/h), 5-7k local tok per landed line; mean concurrency 2.29 | dev-notes/reports/199-loop-analyst.md |
| 2026-11-26 | Ornith-1.5-9B, loop v5 + pipelined group pass | live waves 19:00-21:14Z (Crown-Hearth: balance, qa-sweep, tutorial; qa-ui excluded) | 17 task results: 7 OK / 10 ESCALATE-class (5 no draft after 36-38 tool calls: malformed/prose/TRUNCATED/BLOCKED; 4 drafts Haiku-FIXED but a check still failing; 1 wrong-sim); 548 lines landed (qa-sweep 519 in ~0.7 h = ~740/h; balance 23; tutorial 6), ~960 local tok per landed line (199: ~1.0k); median task 20 min (199: 9); mean slots busy ~3.4 upper bound (199: 1.27); Haiku groups 6, FIXED 8 / ESCALATE 1 / PASS 0, ~$0.45 (one balance group $0.345; 199: $0.08); 0 NOOP | dev-notes/reports/207-loop-analyst2.md |
| 2026-11-27 | Ornith-1.5-9B | bench-v5 study, 26 real replayed tasks, Haiku off (EXPERIMENTS.md) | raw drafts 11/26 accepted; small fixes 3/3, App regions 3/3, UI edits 2/2, new modules 2/4, probes 1/4, sims/tests 0/4, text 0/2, sweeps 0/2, AI logic 0/2; Haiku repair 19/25 for $0.48 | EXPERIMENTS.md |
| 2026-11-27 | Qwen3.5-9B | bench-v5 subset of 7 (same tasks) | raw 1/7 vs Ornith 5/7; tokens -12%; Haiku repair cost equal. Keep Ornith | EXPERIMENTS.md |

## Result: Qwen4-35B-A3B UD-IQ2_XXS (2026-12-05)
- Serving (12 GB RTX 5070): 1 slot, -c 81920, q4_0 KV, --n-cpu-moe 1, -ot token_embd.weight=CPU, --lazy-mode auto, no MTP. ~108-114 tok/s decode, ~2900 tok/s prompt, no spill (spill guard: tools/q4-trial.ps1, tools/q4-probe.ps1). 2 slots (nc2) gave +10% total but sits at the 11.85 GB spill ceiling; 2 slots with nc1 spills.
- Battery (eval/run.mjs, 23 cases x2): Haiku 44/46, Qwen4 low 38/46, Qwen4 high (weak jobs only) 12/16.
- REPLACE: fix, edit, review, scout, text, dedupe, summarize, longctx, constraint. FALLBACK: module (100% at think high). KEEP CLAUDE: tests (0-25%), triage (50%, same as Haiku), logic (50% low, 100% high).
- Routing applied: review, dedupe, summarize -> local (fallback Claude) in state/routing.local.json. Triage not routed.

## Judged battery (2026-12-05)
Executable tests alone proved too coarse (pass counts on 6 samples, regex graders for text jobs). Every battery answer is now also judged blind by an LLM and blended with the executable score:
- `eval/run.mjs run` captures every answer (`state/eval/<label>.answers.jsonl`) and thinking tokens; `node eval/judge.mjs <label>` judges them (`--judge sonnet|haiku|opus`, `--only`, `--weight`, `--force`) and adds judged / blend / tokens-per-quality-point / WASTE flags to the card (`eval/run.mjs card <label>`).
- Judge input: task, reference solution, answer, executable result as evidence only. No model name or label. Six 0-5 dimensions (spec x2, completeness, robustness, quality, merge-readiness; concision reported), code rubric or text rubric (accuracy, grounding, no fabrication, usefulness). Lean Claude call (`tools: 'judge'`, ~0.7k context tokens, about 1 cent per answer with sonnet).
- Calibration (`node eval/judge.mjs selftest`): reference answers 91% mean, garbage 2%, one injected subtle bug (verified to fail the executable grader) lower in 13/13 (mean drop 42 points). Judge vs executable over 174 answers: agreement 94%, Pearson 0.71; lenient on 8% of executable fails, strict on 2% of passes; no verbosity bias (longer answers within a case score slightly lower, r = -0.41).
- New `practical` suite (eval/cases-practical.mjs, 8 repo-style cases: follow a CLI convention, write tests, fix from a failing-test log, callbacks-to-promises migration across 3 files, review a diff with 4 planted flaws, log parser, retry + its own tests, messy-API adapter). `--suite everything` includes it.
- `lc model measure` uses the blended score (modelJudge in config/defaults.json; `--no-judge` = executable only), long suite 3 reps by mean score, and a HIGH candidate runs hard + practical (mean must reach modelCap.highHard).
