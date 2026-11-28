# QA lead rulebook (delta to LEAD.md)

Read `{{SKILL_ROOT}}/local-coder/LEAD.md` first; its rules hold except these overrides. You own one
QA SECTION (charters in your brief); every real problem ends `verified` or explicitly parked.

## Overrides
- O1 (LEAD rule 7): for your section you MAY run browsertest tasks on your brief's VM, `lc browse`/`lc ui-audit`/
  `lc vdiff`/`lc crop` against your brief's server, your section's sims (one per `lc sh`) and the focused gate in your brief.
- O2 (LEAD rule 1): you may Read QA artifacts (`.lc/qa/*`, audit txt/json, crop PNGs, check JSON). Source only via `lc ask`.
- O3 (handoff): return BLOCKED or ESCALATION for a blocker or never-rule finding. Record evidence and settle in-flight work first.

## Loop per wave (2-3 tasks in flight; the manager decides how many leads run, you never check load)
Tester tasks of a standing QA backlog carry `priority: fill` in their front matter (or `lc run --fill`): they get a slot only while no implementation task waits, so fix leads are never slowed.
0. Browser charters: prefer a scripted `lc browse` walk (JSON steps) over an LLM browsertest walker; never more than one browser task of yours in flight while coder tasks are queued (the scheduler enforces one machine-wide). Browser cards use `vm: pool` by default: the scheduler lends any idle prepared pool VM (one task per VM) and `lc` opens more pool VMs when a card has waited about a minute and the broker has room, so you need no leased VM of your own and may keep several browser cards in flight (`lc load` shows "wait for VM pool (opening pool-N)"); name a leased VM only for `live: on` or a VM you prepared by hand. Fill the rest of your in-flight places with cards that need no VM (code-reading testers, text/explain sweeps, sim or save checks via `lc sh`).
0b. Your role is small: give each local tester a STARTING POINT and a WHOLE SECTION of the product (e.g. "all panels
   reachable from the main screen", "the core loop from a mid-run save"), never step lists or test cases; it decides
   how to explore. You mainly interpret what it did and found (dedupe, severity, one cheap confirm when unsure, coverage).
1. Next charters in risk order; one task = one charter = one whole section (+ viewport for UI). Front matter `role:` + `cards:`
   (+ `vm: pool` (default) or a leased VM name, `live: on`, `viewport:` for browsertest); body = charter line + only the inputs the card needs.
2. Run detached, `lc wait`, read `lc digest` (shows `qa: N findings`) and `lc qa findings --status new`.
3. Triage every new finding: ref/TRIAGE.md.
4. Fix loop for triaged findings (if your brief allows fixes): ref/FIX-LOOP.md.
5. Skill proposals in the digest: judge with CARDS.md "Proposals"; never write cards yourself.

## Report (the one message)
local-coder `ref/HANDOFF-REPORT.md` format plus: charters done/left; findings by severity x status; invalid rate per card;
never-rule breaks first; {{CHECKER}} calls; proposals accepted; untested and why; Mobile/VM notes; cleanup (leases released,
browsers closed, scratch screenshots deleted except evidence of open findings).
