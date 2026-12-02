# Manager: intake and new-manager bootstrap (MANAGER.md triggers)

## Intake (first minutes, owner present)
0. First job on this machine only: read ref/PLUGINS.md (optional Ponytail plugin; ask the owner once, never install unasked).
1. `lc board`; claim `.lc/<job>/` as `manager`. Create `.lc/<job>/MANAGER.md` with BASE (`git rev-parse HEAD`), the baseline gate commands and their current results (ref/ARCH-SETUP.md).
2. Spawn the architect with the owner's request verbatim, constraints and baseline (packet: ref/ARCH-CALL.md). Its first reply is the complete list of owner questions (or "none").
3. Relay all questions to the owner in ONE message immediately; pass the answers verbatim to the architect (DECISIONS.md "Intake"). No answer within ~10 minutes: tell the architect to decide with owner-conservative defaults; never wait longer.
4. The architect writes PLAN.md (design, why, section DAG, contracts, acceptance commands, RISK paths for the independent review), DECISIONS.md and `.lc/<job>/WAVES.md` (every brief of the wave with paths to claim and the acceptance command, plus the next wave when it can be planned). The manager dispatches down the queue unchanged.

## Compaction or a new session (owner question 2026-11-30, decision D53)
- Compaction stays the default while any subagent (lead, QA lead, architect, reviewer) runs: agent handles do not survive a session change (an architect was lost that way), and only the main session receives their notifications.
- Compaction loses detail, so the manager never trusts its summary: after each compaction it re-reads MANAGER-STATE.md, ARCHITECT-STATE.md and `lc board` before acting.
- A new session is better at a drain point (no subagent running: between waves, after all leads handed back, after a usage-hold reset before resuming) when the context is past ~120k; it is the owner who opens it. MANAGER-STATE.md must therefore always be cold-start complete.

## New-manager bootstrap
A fresh manager (session change, owner restart) reads `.lc/<job>/MANAGER-STATE.md`, ARCHITECT-STATE.md, DECISIONS.md tail, `lc board`, `lc park list` and the agent registry tail (ref/STATE-FILES.md). Then check each recorded agent: resume it if resumable; otherwise respawn from its brief + HANDOFF with "audit what is done, then finish", only when its brief is unfinished and its claims are not held by a live agent. Respawn nobody blindly. The architect is always spawned fresh from ARCHITECT-STATE.md (ref/ARCH-CALL.md).
