# Fix loop (QA lead)

Discipline: ../heuristics/debug-verify.md (root cause first, evidence before "fixed").
1. Repro: `repro-check` card task writes `qa-checks/<id>.json` (or a tester task writes a failing test). It must FAIL now.
2. Fix: coder task with a precise brief (finding + repro + where, from `lc ask`); `--set fixing`.
3. Verify BEFORE apply: browsertest `with: <coder task>` running the repro, or lc browse on the live VM after
   `lc vm live sync`; plus your brief's focused gate.
4. Apply; repro PASS + re-audit of that screen shows no NEW issues -> `fixed`, then `verified` with the evidence in `--note`.
5. Two failed fixes -> stop and escalate with what was tried.
6. Variant hunt: a confirmed class (e.g. "close button covered on phone") -> one batch checking every similar item in
   your section (audit steps with `max`).
