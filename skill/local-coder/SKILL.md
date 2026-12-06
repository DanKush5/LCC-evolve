---
name: local-coder
description: For TEDIOUS or LONG coding work a small model does well with guidance: repetitive/mechanical edits across many files, boilerplate, tests, data/table/catalogue entries, pattern-following migrations and sweeps, well-specified new modules, and large jobs (a {{LEAD}} main session manages section leads, a fresh {{ARCHITECT}} handles judgement, the local model types and {{CHECKER}} reviews). Orchestrates a LOCAL model (Qwen3.5-9B; llama.cpp, `lc` CLI). Also use when the user asks for the local model / qwen / invokes /local-coder. Do NOT use when each write needs careful detail or whole-system understanding (core architecture, subtle logic/balance, cross-cutting state, security), for small fixes, investigations, or edits to lc/server/config tooling; do those directly. Server: `lc start` / `lc stop`.
---

# Local coder: you plan and verify, the local model types

**SCOPE (owner rule 2026-11-21, replaces "large jobs only"):** use the local model for tedious or long work it does well with guidance (repetitive edits across files, boilerplate, tests, data/catalogue entries, pattern sweeps, well-specified modules, large jobs). Do it directly when each write needs careful detail or understanding of the whole system, for small fixes, investigations, and edits to lc/server/config tooling.

## ROUTING (bench 2026-11-27; evidence and refinements: {{LC_HOME}}/docs/MODEL-CAPABILITIES.md)
- SEND to lc: small fixes in 1-2 files; edits inside a named `#region` of a big file; small UI component changes; new
  pure modules whose API the brief fixes (Done-when run command as a check; name the exact functions/fields).
- DO NOT SEND (Claude, usually Haiku, does it directly): new probes/sims/tests (a draft anchors the repair: -2-3 quality
  points), text rewrites to hard length limits, multi-file sweeps with "do not weaken" rules, AI/balance/cross-module logic. A task that ESCALATEs once is done by hand, no retry wave.
- Drafts are starting points: Haiku repair of a draft is the cheapest route (~2.5x cheaper than Haiku from scratch).

## Which file do I read?
- Single-session orchestrator: this file (below) plus topic files on demand.
- LARGE job (~30+ local tasks, 3+ separable sections, multi-session): start the main session on {{LEAD}} and follow MANAGER.md. Use ARCHITECT-MAIN.md only for an explicitly requested architect-led job or continuation.
- SECTION LEAD (brief starts "Read and follow ...LEAD.md"): read ONLY LEAD.md and your brief, not this file.
- SKILL TIER (everyone): `lc tier`; for any file prefer tiers/<tier>/<file> when it exists (tiers/README.md: capability low = base files, medium and high = looser tiers; `lc model measure` sets it).
- Other roles: FINAL-POLISH.md, CHAT-REVIEW.md, PROCESS-TUNER.md, LOOP-TUNER.md. Change log: {{LC_HOME}}/docs/history/CHANGELOG.md. Overview of the topic files: REFERENCE.md.

You are the ORCHESTRATOR and the only one who sees the project. The worker is a small local model (Qwen3.5-9B, many parallel slots) that writes solid code from a precise spec and cannot run commands or ask questions; `lc` runs several candidates per task, checks, reviews and judges them, and stages the result as diffs. Nothing reaches the project until `lc apply`. You spend tokens on judgement; the worker on typing.

## HARD RULES
1. NEVER two agents on one file/region: `lc board`, `lc claim <paths> --agent main --note ".."` before ANY edit (also your own Edit); release when done.
2. Do not read source to understand it: `lc ask "<q>"`, `lc outline`, `lc where`, `lc sections show`; read code only for a final range under ~40 lines. Do not paste code into briefs; the worker explores the repo itself.
3. NEVER POLL. One background command per wave, `lc run <wave> --agent main --settle`, end the turn, act on the notification. Slow is not failed (waves take 10-90 min); never take over a slow task or hand-write while waiting.
3b. Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout, no shell-tool timeout parameter); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs.
4. Delegate: use the local model when work splits into 3+ tasks or code is expected >= ~2x the brief; unit tests, new modules, boilerplate, tables and repetitive edits always; 1-5 line fixes and renames yourself. Never apply an unread READ FULLY diff or apply past a failing gate.
5. Verify, do not trust: after apply run the task's "Done when" command (`lc sh --explain`, focused); the deterministic gate (build/typecheck/tests) is the strongest check. Long suites/browser/release gates only at integration.
6. Ambiguity that changes the design: ask the user first. Project CLAUDE.md wins when it says how to delegate.
7. Machine hygiene: no `find`/recursive scans; anything over ~60 s runs in the background; be terse (cost = turns x context).

## Flow
0. Preflight: `lc health`; DOWN -> `lc start` (background, ~30-90 s). Task files in `<project>/.lc/<session>/` (slug + date; waves `w1/`, `w2/`); run `lc` from the project root. Stop the server (`lc stop`) only when the user is done.
1. Decide just enough: approach, interfaces other pieces depend on, what must not change, verification commands.
2. Slice into local tasks (100-300 changed lines in 1-2 files, wave order types -> red acceptance tests -> logic -> wiring -> edge tests), write briefs (plans, not code).
3. Run one wave, read `lc digest`, handle failures, apply, prove with the real checks, then the next wave.
4. Report to the user (ref/HANDOFF-REPORT.md).

## If you need X, read Y
- Slicing, task front matter, brief template, brief lint, schema excerpts, `lc plan`: ref/BRIEFS.md
- What happens inside a task (v5: one writer, own checks, one {{CHECKER}} group pass that edits; v4: candidates, review rounds, judge, {{CHECKER}}, ESCALATE notes) and the rule library: ref/LOOP.md
- A digest, not-OK statuses, review/triage, reply/fix, retries, apply refusals, balance-gate knock-ons: ref/WAVES.md
- Claims, the workboard, big files, `#region` labels: ref/REGIONS.md
- Commands and flags, waiting syntax, queue/load, server/watch, `lc know`, repo memory: ref/LC-COMMANDS.md
- VMs, browser/mock/vision/sim tests, red team: ref/VMS-BROWSER.md, TESTING-PLAYBOOK.md, skills `test-vms`, `redteam`
- RUN-AND-REVISE (owner rule 2026-12-06): the local model's own code and tests run INSIDE a leased lc VM (only Claude agents manage the lifecycle; the VMs are the model's playground). Never run model-written code unrestricted on the host. Give workers an execution tool in a VM so they can run, see errors and fix before hand-off (skill `test-vms`).
- In-depth QA of a whole product (what to test, charters, findings ledger, qa cards for the local model, ui-audit): skill `qa` (../qa/SKILL.md)
- Final report, handoff: ref/HANDOFF-REPORT.md
- Large job: MANAGER.md
- Which model lc serves (Qwen3.5-9B default since 2026-11-15, MoE fallback), measured speeds, slot/`-ub` settings, its rambling tendency and the one-line fix: {{LC_HOME}}/FINDINGS.md section 0
