# Testing cards

Every card has 2-4 cases in `qa-cards/tests/<card>/<case>.case.md` (front matter `card, role, n` [+ `site:` for
browsertest]; `## Input`; `## Expect` lines `contains:`, `not:`, `regex:`, `count: <regex> >= N`). Cases are synthetic
and short (< ~1500 chars), so one card's test takes at most a few GPU minutes. Cover:
- AVERAGE: a typical input with clear problems.
- EDGE: clean input (must say nothing found), missing info (must say UNSURE), a TRAP (plausible false positive the
  rules call fine), volume/noise (grouping, caps), format pressure (parsed lines stay exact).
Expectations: tolerant of wording, strict on the decision.

## Runs
- Local 9B (the real test): `lc qa cardtest <card> --n 2` or `--all` (server up; browsertest cases need `--vm <name>`
  leased to agent `cardtest`). Results append to `qa-cards/tests/RESULTS.md`.
- Proxy while the GPU is busy: `lc qa compose <card> --role <r> --input <input>` + "(No tools are available in this run:
  write your final report directly as your answer, nothing else.)" -> a {{CHECKER}} sub-agent with no tools ->
  `lc qa cardtest --grade <case> <answer>`. {{CHECKER}} FAIL = unclear card or wrong expectation; {{CHECKER}} PASS does not prove
  the 9B model passes.
- Pass bar: all expectations in >= n-1 of n runs. Fails twice after rewording -> architect decides `model: {{CHECKER}}` or a split.
- A card change bumps `version` and re-runs its cases. `--keep` saves answers to `state/cardtest-answers/` (read them
  before rewording: half of the first-round failures were format drift, not reasoning); `card/case` runs one case.

## Known limits of the 9B (measured 2026-11-24, Qwen3.5-9B)
- Clean input: in roughly 1 of 2-4 runs it still invents one finding (a11y-tree, permission-audit, leak-paths,
  log-triage). Leads triage every finding anyway; track the invalid rate per card.
- UNSURE is weak: with missing context it tends to decide anyway (sense-check, permission-audit unknown folder).
- Rules that make it cautious also make it soften real findings; keep severity rules inside each card.
- Browser cards (explore-ui, playtest; VM `qa1`, 1/2 each): it finds the planted bugs but under-rates severity
  and may still say RESULT: PASS; the base browsertest report format competes with the card. Leads re-rate.
- finding-dedupe is {{CHECKER}}-tier (cause/symptom merges failed 0/2 after rewording).
- Strong: repro-check, screen-inventory, balance-read, fp-check-lite, layout-audit, canary-sweep, insecure-defaults. GPU watcher for deferred runs: `state/qa-job/gpu-watch.ps1`.
