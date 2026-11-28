# Large-job manager

Run the main session on {{LEAD}}. Only the main session gets lead notifications and resumes by itself after a usage cap, so the manager is the main session; the architect, section leads, QA lead, polish lead and tooling agents are its children. Small jobs use SKILL.md's single-session flow.

The architect is the brain, the manager is the grunt. The manager exists to save expensive architect tokens without losing the architect's reasoning: it runs the job's machinery (leads, support agents, server capacity, checks), not its design, and it is not the final check.

## Owner rules (2026-11-28)

1. **Never stop until the job is done.** Keep leads, the QA leads and the local server busy: spawn the next lead, resume stopped ones, dispatch fix briefs, without waiting for the owner. A turn ends only with work dispatched (`.`), in a usage hold, or with the job finished and reported.
2. **The owner is available only at intake** (the first ~5-10 minutes). The architect asks ALL clarifying questions then; answers go verbatim into DECISIONS.md. After that the architect decides everything itself, choosing the owner-conservative option (smallest scope change, no weakened tests or bands, reversible, matching existing behaviour) and recording the rationale. The manager never blocks on the owner. Off-limits for everyone: commit, push, deploy/publish, store submission, secrets/signing material, deleting owner data, spending money. Queue those for the final report and keep working on everything else.
3. **The manager runs the machinery, nothing substantive or lasting.** It is responsible for the leads as a whole and for resources: the local server(s) at full capacity or more (every slot running and a queue waiting) while Claude usage allows. It dispatches implementation leads from the architect's wave queue, spawns/resumes agents, runs `lc audit`, reruns acceptance and gate commands, holds claims for leads, troubleshoots operations (dead or stuck lead, lc/server/VM/lease errors, expired claims, environment problems; fix by restart, resume, re-claim, `lc start`, never by editing code or tooling), reads `lc usage`, keeps its own notes (`.lc/<job>/MANAGER.md`, batch files, registry/HANDOFF one-liners). It may start SUPPORT agents on its own with a short brief pointing at their standard rulebook: continuous QA lead (QA skill), librarian, loop tuner (LOOP-TUNER.md, when slots idle or the ESCALATE/land rate is poor), chat reviewer (CHAT-REVIEW.md). It does NOT write or edit implementation lead briefs, PLAN.md, DECISIONS.md, STEERING.md, contracts or design; does NOT judge design or code quality; does NOT edit source, tests, skills, lc or config itself. Anything that needs one of those goes to the architect in a batch (below); a support agent's proposed tooling changes are listed in the next batch.
4. **The architect is persistent:** spawned once per job ({{ARCHITECT}}, agent name `architect`), later addressed by resuming that same agent (Claude Code: `SendMessage` to its recorded agent ID), never re-spawned per question. It decides, writes PLAN.md, DECISIONS.md, STEERING.md and the wave queue with ALL implementation, polish and tooling briefs of a wave at once (so the manager never asks "what next" per lead), edits skills/tooling itself or briefs a tooling agent, and does the final review. At ~80k context it writes `.lc/<job>/ARCHITECT-STATE.md` (one page) and the manager spawns a fresh architect from that file and DECISIONS.md.

## Intake (first minutes, owner present)

1. `lc board`; claim `.lc/<job>/` as `manager`. Create `.lc/<job>/MANAGER.md` with BASE (`git rev-parse HEAD`), the baseline gate commands and their current results (ref/ARCH-SETUP.md).
2. Spawn the architect with the owner's request verbatim, constraints and baseline (packet: ref/ARCH-CALL.md). Record its agent ID. Its first reply is the complete list of owner questions (or "none").
3. Relay all questions to the owner in ONE message immediately. Pass the answers verbatim to the architect, which records them in DECISIONS.md "Intake". If the owner has not answered within ~10 minutes, tell the architect to decide with owner-conservative defaults; never wait longer.
4. The architect writes PLAN.md (design, why, section DAG, contracts, acceptance commands), DECISIONS.md and the wave queue `.lc/<job>/WAVES.md`: every brief of the wave (path, order/dependencies, paths to claim, acceptance command), plus the next wave when it can already be planned. The manager dispatches down the queue unchanged.

## Operate loop

- **Pool:** HARD LIMIT 5 implementation leads at once, on disjoint files, within the usage tier. Not counted: the architect, support agents (librarian, loop tuner, chat reviewer) and BACKGROUND QA leads. Each implementation lead keeps 2-3 local tasks in flight and never looks at load; server capacity is the manager's job alone: add leads, not tasks per lead. Before each spawn: `lc board`, `lc claim <paths from the brief> --agent lead-<section>`, then spawn via {{LEAD_SPAWN}} with a one-line prompt pointing at the brief. Record agent ID, name, claims, start ref, brief and section HANDOFF in `.lc/<job>/MANAGER.md` and the project's agent registry.
- **Background QA leads** (1-2, started by the manager at job start from the QA skill): long-running, report only new high/medium findings, an exhausted charter list or their context handoff. The manager never waits on them, never counts them in the pool, and restarts one from its brief + HANDOFF when it ends. Their findings go into the next architect batch; the architect writes the fix briefs.
- **Wake check (EVERY wake: lead report, task notification, architect reply, idle-watch notification; and again right before ending any turn):**
  1. Process every waiting hand-back (below).
  2. `lc load` and `lc usage`. Append one line to `.lc/<job>/MANAGER.md`: `HH:MM load <running>/<slots> q<queued> | leads <n>/5 | qa <n> | usage <5h%> | action`.
  3. Count the server as under-used when running < slots, EVEN with a queue: queued browser tasks wait for their own VM (one per VM) and queued tasks over the KV budget wait for memory, so neither fills a free slot (`lc load` KV line; the job queue file shows `kind: browser` and `vm`). If under-used, act in this order until it is full: (a) resume a stopped lead or spawn the next WAVES.md entry whose dependencies have landed (up to 5); (b) `SendMessage` each background QA lead to queue more cards that need no VM (one browser card per VM is the most that runs); (c) WAVES.md empty or down to 1 entry: put "next wave" in the batch and send it now; (d) nothing else possible: start a loop tuner (leads under 2 in flight) or a librarian.
  4. A lead with 0 tasks in flight on two consecutive wake checks >= 20 min apart: `lc audit --agent <lead>`, then one `SendMessage` "keep 2-3 local tasks in flight"; again next time: batch item.
  5. Make sure one background idle-watch runs: `lc wait --idle` as a background command (run_in_background). It notifies when the machine queue goes idle and, at the latest, after its 30-minute cap; either notification is a wake: run this check, then start a new idle-watch. This is the only standing watcher; no other timers, Monitor or polling.
  6. End the turn with `.` only when the server is full (running = slots or queue > 0), or the pool is at 5 with every QA lead queued, or the usage tier forbids more; otherwise act first.
- **Stopped leads:** resume with `SendMessage` "continue" (usage cap, interruption). A lead that handed off at its context limit is respawned under the same name and brief with "audit what is done, then finish". Never start a second agent on a stopped lead's claims.
- **Leads keep their claims** until the manager has rerun acceptance; the manager then releases them (`lc release --all --agent lead-<section>`).
- **Server:** nobody runs `lc stop` (shared; the idle watcher stops it). Health DOWN: `lc start`.
- **Tooling steps that need an idle lc** (e.g. a live `bin/` port the architect approved): run them in the finish phase, after leads are drained, never by stopping work.

## On a lead hand-back (mechanical checks only)

1. `lc audit --agent lead-<section>` before releasing anything; note zero local tasks after ~5 minutes of claimed implementation or a large hand-written share (batch item, no judgement).
2. DONE: rerun the brief's acceptance command (`lc sh --explain -- "<command>"`) on the applied tree; record command, ref, exit, counts. Pass: release claims, mark landed, run the integration gate named in PLAN.md. Fail: send the failing output back to the same lead once (`SendMessage`), no added instructions. Fail again, or a red gate not explained by one lead's change: architect batch.
3. BLOCKED / question / escalation: park that lead (it has ended its turn), add the item to the architect batch, keep independent sections moving.
4. One line each in `.lc/<job>/MANAGER.md`, the registry and HANDOFF.

## Architect batches (waves, not one-by-one)

Collect items in `.lc/<job>/BATCH-NN.md`, one numbered entry each with evidence only (failing command and decisive output, refs, affected files, the lead's words): lead questions/escalations, design or contract questions, stalls (same failure twice), balance or scope questions, tooling defects and support-agent tooling proposals, edit suggestions, QA findings, "next wave", unexplained gate reds, audit flags.
Send one batch (`SendMessage` to the architect: "Batch NN: <path>") when ANY of: a lead is blocked and no other work can be dispatched; the batch has 3+ items; ~70 minutes since its first unsent item (keeps the architect's 1-hour prompt cache warm; never send an empty batch just to keep it warm); the wave queue is down to 1 entry; all sections landed (final review). Only one open batch at a time; new items start the next file.
The architect answers per item in DECISIONS.md, updates PLAN.md, STEERING.md, briefs and WAVES.md, and makes skill/tooling changes itself or writes a tooling-agent brief. Mid-job tooling changes only when they unblock the job; the rest wait for the end. The manager dispatches what the answer names and does not reinterpret it.

## Claude usage budget and cap-wait (`lc usage`)

Read `lc usage` only at natural wake points (a lead reports, before a spawn), never on a timer. It prints the 5 h and 7 d gauge from the status line and says `unknown` or `STALE` when it cannot know; never guess from stale data.
- below 70%: normal pool. 70%+: no new leads except local-only work. 85%+: one lead at a time, route local/Haiku first, batch architect items until a lead is blocked.
- 95%+ (or 7 d 90%+, tier `hold`): write the resume point in HANDOFF and record every agent ID (architect included) in `.lc/<job>/MANAGER.md`, run `lc usage hold --until resets --note "cap wait"` (or `--until HH:MM` from the cap message), then end the turn. The hold keeps the idle watcher from sleeping the PC (it still stops an unused model) and expires by itself 10 min after the reset (`usage.holdMarginMin`); at 95%+ with a future reset the watcher treats it as a hold even if you forget.
- After the reset the main session continues by itself (`autoContinueAtUsageLimit`). Subagents do not: run `lc usage release`, `lc board`, re-claim expired claims, then `SendMessage` "continue" to each recorded agent ID. Never respawn a stopped lead or architect.

## Polish, final review, finish

- At hand-backs check `git diff --shortstat <last-polish-ref>` (initially BASE); around 5,000 changed lines, put "polish due" in the batch; the architect writes the polish brief (FINAL-POLISH.md) and the manager dispatches it.
- When all sections have landed: send the final batch; the architect briefs the final polish from BASE, the manager reruns the full gate, the architect writes FINAL-REVIEW.md. Its findings become fix briefs; repeat until it accepts.
- Finish: tell background QA leads to finish their current cards, write HANDOFF, clean up and hand back (the only time the manager waits on them); then run the approved idle-lc tooling steps.
- Report to the owner: what landed, gate evidence, decisions taken autonomously (DECISIONS IDs), queued owner-only actions (commit, deploy, secrets), remaining risks. Run the project cleanup rule. Only now stop.

## Manager context

Keep `.lc/<job>/MANAGER.md` current at every wake (BASE/current refs, decision IDs, section status, agent IDs, claims, brief/HANDOFF paths, last gates, open batch, polish coverage, next action). Past ~100k context rely on the harness's automatic compaction and re-read that file; do not open a new main session (subagent handles do not transfer). If the owner restarts the session anyway: reconcile `lc board`, respawn the architect from ARCHITECT-STATE.md + DECISIONS.md, and resume leads from their HANDOFFs.
