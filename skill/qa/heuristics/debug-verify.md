# Debugging and verification discipline (leads and architect)

Adapted from obra/superpowers `systematic-debugging` and `verification-before-completion` (MIT License,
Copyright (c) 2025 Jesse Vincent; see THIRD-PARTY.md). Condensed and changed for the QA fix loop.

## Root cause before fix
1. Reproduce first: a finding without reliable repro steps goes back as `triaged` with "needs repro", not to a coder.
   The repro is the `repro-check` card's JSON (or a failing unit test / sim band).
2. Read the evidence fully (console line, stack, audit item, ACL line) before forming a theory.
3. Multi-component path (UI -> rule -> save; driver -> service -> UI): find WHICH boundary breaks first
   (`lc ask` per boundary, or a probe check per layer) before handing out a fix.
4. One hypothesis, smallest test. If a fix fails twice, stop fixing symptoms: the architecture/assumption is wrong,
   escalate to the architect with what was tried.
5. Look for the same root cause elsewhere (variant hunt) once a cause is confirmed.

## Evidence before "fixed"
A finding moves to `verified` only when, in THIS wave:
| Claim | Required evidence |
|---|---|
| UI bug fixed | its `qa-checks/<id>.json` fails before the fix and passes after (browsertest with `with:` or lc browse) |
| Logic bug fixed | the new/changed test fails on the old code and passes now; project gate green (e.g. the project regression gate, typecheck) |
| Balance fixed | the sim band that showed it is back inside, other bands unchanged |
| Leak fixed | the canary sweep that hit now shows no hit at that place |
| Permission fixed | the permission tool output line now shows the restricted ACL |
A worker or agent saying "fixed" is not evidence. "Should work now" is not evidence.
