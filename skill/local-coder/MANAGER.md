# Large-job manager

Run the main session on {{LEAD}} (Sonnet in Claude Code). Only the main session can spawn agents. The architect, section leads and polish lead are its children. Use SKILL.md's single-session flow for small jobs.

## Start and delegate

1. Check the workboard and claim the job notes as `manager`. Open `.lc/<job>/MANAGER.md`, record BASE and the baseline commands/failures (ref/ARCH-SETUP.md). Give the initial architect the owner's request and known constraints. Follow the intake in ref/ARCH-CALL.md. If it returns questions, relay them in one short message, record the answers verbatim in the planning note and wait before design or dispatch.
2. PLAN.md owns design, reasons and section dependencies. DECISIONS.md indexes decisions. Check the DAG, producers, consumers and executable acceptance. Run the setup critic on PLAN.md once. Land shared stubs and their red acceptance cases before dependent logic. Copy approved versioned contracts to CONTRACTS.md.
3. Keep one or two ready briefs and a rolling pool sized by `lc capacity`. Before each spawn check `lc board`, then `lc claim <paths> --agent lead-<section>`. Dispatch only after ownership and prerequisites are clear. Use the first line and acceptance fields in ref/ARCH-SETUP.md. Spawn via {{LEAD_SPAWN}} with the brief path. Record agent ID, name, claims, starting ref, brief and section HANDOFF.
4. Give workers pattern-following implementation, fixtures and focused tests. Leads resolve routine local escalations. Reserve architect calls for the named triggers in ref/ARCH-CALL.md. When ready work is dispatched, end the turn with `.`. Batch hand-backs already waiting. A service window or daily budget hold is a scheduled wait. Record the reopening time and advance independent work. Ordinary wave progress stays in section HANDOFFs. The GUI can display progress without waking an agent.

## On DONE, BLOCKED or ESCALATION

- Capture `lc audit --agent lead-<section>` before releasing claims. Investigate zero local tasks after about five minutes of claimed implementation or a flagged hand-written share. For a dead lead, read its last digest and HANDOFF, reconcile applied results and claims, and resume by ID if possible. Replace only a stopped lead, with the same name, brief and HANDOFF. A missing result is unfinished.
- For DONE, independently rerun the brief's acceptance command (`lc sh --explain -- "<command>"`) on the applied tree. Record the command, ref, exit and counts. Run the integration gate after landing. Use `lc changes --since <start-ref> <owned-paths> --analyze` for targeted spot checks. For a gate red on BASE, require BASE evidence and a focused substitute exercising the change.
- Route an explained regression to its owner. On BLOCKED, resolve ownership or continuation. For a decision trigger, pause dependents and send a bounded architect packet. Keep independent sections moving. After about five unsuccessful stall re-plans, use the owner's recorded fallback or ask about the outstanding trade-off. Apply only authorized scope.
- Update register, contract versions, consumer briefs, verified refs and gates. Put shared steering once in STEERING.md (under about 2 KB, leads read before each wave). Send individual corrections directly. Release verified sections with `lc release --all --agent lead-<section>`. On a surfaced `MONITOR:` alert inspect `lc monitor status` and acknowledge handled alerts. Follow CHAT-REVIEW.md at lead completion, handoff or death. Use existing periodic review and record chat IDs. At milestones inspect `lc improve status` and `lc improve list --needs-human`. Put tooling defects in TOOLING.md.

## Polish, review and handoff

At hand-back check `git diff --shortstat <last-polish-ref>` (initially BASE). Around 5,000 changed lines, give FINAL-POLISH.md, the previous ref, landed paths and baseline to a polish lead with free claims. Record verified ref and covered paths in POLISHED. After all landings, polish from BASE and rerun the gate. Request fresh final review. Recheck findings before reporting deliveries, gate evidence and remaining risks.

At about 100k context, checkpoint in `.lc/<job>/MANAGER.md`. Record BASE/current refs, scope answers, PLAN and decision IDs, section status and dependencies, agent IDs, claims, brief/HANDOFF paths, last verified gates, open escalations and owners, steering, polish coverage and next action. Transfer to one fresh main {{LEAD}} session. Drain active leads first if their handles cannot transfer. The successor reconciles the board before dispatch. Keep logs and transcripts out of the register.
