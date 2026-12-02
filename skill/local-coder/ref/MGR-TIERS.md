# Manager: Claude usage tiers, bulk park mode, review (MANAGER.md trigger)

Read `lc usage` in every wake check (never on a timer); `unknown`/`STALE` = do not guess. The tier is the higher of the 5 h and 7 d tier. Local tasks cost no Claude tokens; every lead, reviewer, architect and manager turn does. As usage rises, keep the server full with FEWER Claude agents that each queue more and longer local work, and move review to later (owner 2026-11-29, D50).

| Tier (5 h / 7 d) | Impl. leads | Lead mode | Checks while running | Start | Pause / avoid | Manager on wake |
|---|---|---|---|---|---|---|
| normal (< 70% / < 75%) | up to 5 (+ 1-2 background QA) | 2-3 tasks in flight, `--settle` applies PASS | Haiku group pass; lead reads diffs; risk reviewer (Review below) | FIRST the parked backlog (Backlog review), then anything in WAVES.md | - | full wake check |
| careful (70-85% / 75-85%) | up to 3; new ones only into idle slots with an empty queue | bigger waves (10+ when slots idle), `--settle` applies PASS | Haiku group pass only; lead reads only ESCALATE notes; risk reviewer = Haiku quick-helper | local-good waves (MODEL-CAPABILITIES.md): small fixes, region edits, pattern sweeps, scripted `lc browse`, text sweeps, QA cards | new tooling leads, Sonnet-written tests, LLM browser walkers, architect except blockers / "next wave" | raise an existing lead's count before spawning; batch architect items |
| lean (85-95% / 85-90%) | up to 2 + 1 background QA | BULK PARK: 10+ different tasks in one wave, `lc run <wave> --park --detach`, one `lc wait <wave>`, record in PARKED.md, hand back | none (park skips the checker; nothing applied) | local-heavy sweeps, tests, text, QA cards | applying, reading diffs, reviewers, hand fixes, polish, architect except a blocked lead | hand-backs, `lc load`, top up; no batches unless blocked |
| hold (>= 95% / >= 90%) | none new | before the turn ends every running lead has queued everything it can as parked waves (`--park --detach`) | none | - | everything Claude-side | cap-wait below |

Burn-rate rule (cost policy 2026-12): on every wake, if the 5 h usage % > the elapsed share of the 5 h window + 15 points, act as `careful` even below 70%. In any tier at most 3 concurrent DIRECT-{{LEAD}} (hand-write) leads.

## Bulk park mode (lean, hold)
- `lc run <wave> --park --detach --agent <lead>`: results are never applied by settle (`lc wait --settle` prints PARKED), the Haiku checker pass is skipped, the lead's claims are pinned (never expire). The repo registry `lc park list` is the backlog; the manager writes `parked <n>` in its wake line and one MANAGER-STATE.md line.
- Caps: `park.maxWaves` per repo (default 6, `lc run --park` refuses beyond it); at most 2 parked waves and ~12 tasks per wave per lead; ~1,500 changed lines per lead (its later review budget). Parked claims block those files for everyone: park only scopes no other planned wave needs.
- Each bulk task names an observable change (a failing check, a missing prop/text); drop tasks whose target already passes (wave 10: 4/11 came back NO_EDITS "already passes").
- Risk: unreviewed parked code never reaches a gate, an apply or a commit, and nothing is applied while the tier is lean or hold.

## Backlog review (first thing at normal, also before the final batch)
Resume or respawn the parking lead (its brief + PARKED.md) with "review your parked waves": per wave `lc digest <wave>`, then per task `lc show <task>` -> `lc apply <task> --agent <lead>` (apply re-plans against the current files and reports CONFLICT on drift: re-run or drop that task) or reject (note why), repair by `lc reply`; then the brief's acceptance and the headless gate, `lc unpark <wave> --agent <lead>`, hand back. Normal hand-back rules follow (risk reviewer, acceptance rerun, release).

## Review (who accepts code, D52)
- The lead accepts or rejects each diff (it has the brief context); the Haiku group pass is the cheap independent check on every local task.
- Independent `reviewer` agent (5-minute cache) by size and risk (cost policy 2026-12), per hand-back: RISK diffs (PLAN.md risk paths; default app root/wiring, save/state, economy/balance, security, shared contracts) >= ~150 changed lines, or touching save/state, economy/balance or shared contracts = model {{LEAD}}; smaller RISK diffs = the same agent with model {{CHECKER}}; <= ~30-line presentational diffs = the manager reads them. lean/hold = none (it runs at the backlog review). The reviewer gets the brief + diff paths only, answers PASS or a FIX list (file:line, why); FIX goes back to the lead once (after > 55 min idle or > 120k lead context: a fresh small fixer).
- The architect does not read every diff: at wave-end batches and the final review it reads gate results plus the top 3 risk-ranked diffs.

## Telling leads
Leads stay load-blind. On a tier change send each running lead one line: "tier <name>: <mode from the table>" (e.g. "tier lean: bulk park mode, queue 10+ tasks with --park --detach, wait once, record PARKED.md, no diffs/apply/checkers, hand back"). Leads follow it until the next tier line (LEAD.md rule 6).

## Cap-wait (hold)
Write the resume point in HANDOFF and record every agent ID in `.lc/<job>/MANAGER.md` and MANAGER-STATE.md, run `lc usage hold --until resets --note "cap wait"` (or `--until HH:MM`), end the turn. The hold keeps the idle watcher from sleeping the PC and expires 10 min after the reset. After the reset the main session continues by itself: `lc usage release`, `lc board`, re-claim expired claims, `SendMessage` "continue" to each recorded agent, send the tier line, then the backlog review. Never respawn a stopped lead or architect that can be resumed.
- A higher per-lead count helps only when the queue is EMPTY and slots idle (D9); queued-with-free-slots is a VM, KV or writer-cap limit: fix that limit, not the lead count.
