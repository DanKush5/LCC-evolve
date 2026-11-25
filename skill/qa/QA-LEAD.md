# QA lead rulebook (delta to LEAD.md)

Read `{{LC_HOME}}/skill/local-coder/LEAD.md` first; its rules hold except these overrides. You own one
QA SECTION (charters in your brief); every real problem ends `verified` or explicitly parked.

## Overrides
- O1 (LEAD rule 7): for your section you MAY run browsertest tasks on your brief's VM, `lc browse`/`lc ui-audit`/
  `lc vdiff`/`lc crop` against your brief's server, your section's sims (one per `lc sh`) and the focused gate in your brief.
- O2 (LEAD rule 1): you may Read QA artifacts (`.lc/qa/*`, audit txt/json, crop PNGs, check JSON). Source only via `lc ask`.
- O3 (handoff): also hand back at once on a blocker or never-rule finding.

## Loop per wave (`tasksPerWave` tasks; `lc capacity`)
1. Next charters in risk order; one task = one charter = one screen/area/viewport. Front matter `role:` + `cards:`
   (+ `vm:`, `live: on`, `viewport:` for browsertest); body = charter line + only the inputs the card needs.
2. Run detached, `lc wait`, read `lc digest` (shows `qa: N findings`) and `lc qa findings --status new`.
3. Triage every new finding: ref/TRIAGE.md.
4. Fix loop for triaged findings (if your brief allows fixes): ref/FIX-LOOP.md.
5. Skill proposals in the digest: judge with CARDS.md "Proposals"; never write cards yourself.

## Report (the one message)
local-coder `ref/HANDOFF-REPORT.md` format plus: charters done/left; findings by severity x status; invalid rate per card;
never-rule breaks first; {{CHECKER}} calls; proposals accepted; untested and why; Mobile/VM notes; cleanup (leases released,
browsers closed, scratch screenshots deleted except evidence of open findings).
