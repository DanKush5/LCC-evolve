Context: another Claude session is running a local-model benchmark right now. Read these first:
- dev-notes/reports/217-improvement-plan.md (the plan)
- dev-notes/reports/216-retro.md (the evidence)
- dev-notes/reports/218-manager-tier-proposal.md (the proposal you will build)
- C:\Users\DaGuest\local-coder\EXPERIMENTS.md (bench design and findings so far)

Do not touch, because the other session owns them:
- local-coder/bin/, config.json, bench-v5.mjs, bench/v5/, state/bench5*
- the llama server: no lc start/stop, no lc run tasks

Any lc code change would invalidate the running A/B. Before editing anything, check lc board and claim your files with --agent manager-tier.

Your job: build the manager tier from 218 as skill/rulebook changes only.
1. Write skill/local-coder/MANAGER.md for a main session running on Sonnet that operates a job. Move the mechanical parts of ARCHITECT.md and ref/ARCH-OPERATE.md into it: lead pool, spawn/resume, lc audit, re-running acceptance, claims, STEERING, polish
checkpoints, registry/HANDOFF updates and chat review. The manager hands off through .lc/<job>/MANAGER.md at about 100k context.
2. Write ref/ARCH-CALL.md. It covers how the manager calls Opus as a FRESH subagent (model: "opus"), always with bounded inputs:
PLAN.md, DECISIONS.md, the escalation note and named files. It defines the output files and the exact escalation triggers: contract change, stall, cross-section design question, balance judgement, scope change, unexplained red gate, and final review. The
architect must write the why behind each decision into PLAN.md so the manager never re-derives the design.
3. Trim ARCHITECT.md to planning, escalation and final review. Change leads to hand back only at section done, BLOCKED or
escalation, to cut wakes.
4. Weigh cost, speed and accuracy together: Opus only where judgement matters, and Sonnet's context kept small through handoffs.

Remember that subagents cannot spawn subagents; that is why the manager must be the main session.

5. Port the general parts to C:\Git Repos\LCC-evolve using template placeholders, run node --test test/ there and add a CHANGELOG line.
6. Do not commit.
7. Finish with a short report: what changed, the expected token effect versus 216 (85M Opus architect), and how to measure it on the next real job.