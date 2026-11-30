# lc reference: commands, flags, config, server, queue, waiting (shared by orchestrator, architect, leads, tuners)

Read this when you need a command or flag you do not remember, or a statement about server/watch/queue behaviour. If `lc` is not on PATH: `node {{LC_HOME}}/bin/lc.mjs`.

## Waiting (the whole protocol)
- Main session running its own wave: start a wave with ONE background command (`run_in_background: true`): `lc run <wave> --agent <name> --settle`; it exits once with one result line (`WAIT DONE ...`); end the turn and act on the notification. SUBAGENTS (leads, tuners, coordinator) never end a turn while their work runs: `lc run <wave> --agent <name> --review --settle --detach`, then FOREGROUND `lc wait <wave> --settle` repeated until WAIT DONE. End the turn only when the brief is done or you return BLOCKED or ESCALATION to your parent.
- Several dependency-free waves: `lc run w1 w2 --chain` (one process, `CHAIN DONE: w1=0, w2=2`). Leads: `lc run w1 w2 --chain --detach --agent <name> --settle` submits every wave to its own detached runner at once (`CHAIN SUBMITTED ...`), so all tickets stay queued while you think; collect with `lc wait w1 w2 --settle`.
- `lc load` names the reason per queued ticket (`ticket waits: task[agent] VM / writer cap / KV / fair share / drain hold / its turn`). `lc stats [--since 2h] [--by agent|role|kind] [--json]`: utilisation, idle gaps by cause, pass/fail per task kind, Claude $ per landed local line (manager tool).
- Architect: start AND wait with one `lc run <wave> --settle`; do not add a separate simultaneous `lc wait` for the same wave (it can race the fail-fast below). Only for a wave started elsewhere: ONE background `lc wait <wave...> --settle`. `lc wait --idle [--agent A]` waits for the queue to go idle; `--steering [file]` also wakes when STEERING.md changes; `--any` = first of several.
- `lc wait` default maximum wait is 1800 s (30 min) for every wait form (plain, --settle, --idle, --steering, --any) and waiting `lc run` modes; never change it. A wave that never started exits 1 at once with `WAIT ERROR: wave not started; run it with lc run <wave> --settle`. Act on the single line: `WAIT DONE` / `WAIT TIMEOUT` (run the same wait again) / `RUNNER DIED` / `WAIT ERROR`.
- Works for ANY wave however started: done = every task has a result, nothing of the wave queued/running, review/triage/report finished (a 90 s quiet window applies only when nothing of the wave runs or queues). Other agents' tasks never block it. Details: README.md.
- Never poll, sleep in the foreground, use Monitor, or repeat `board/load/digest/status` while a wave runs.

## Commands
```
lc health [--gen] | start | stop [--keep-vms]     lc board | load | audit [--agent N]
lc run <wave...> [--agent N] [--settle] [--chain] [--detach] [--loop v3|v2] [--jobs N]   (v3 default: writer -> {{CHECKER}} verifier per task, pipelined, one process, one line per task; v2 only: [--review] [--no-review] [--no-triage] [--no-learn])
lc wait <wave...> [--settle] [--idle] [--steering [file]] [--any]     lc status <dir>
lc digest <wave>     lc show <task.md> [--out]     lc apply <task.md|dir> [--force | --accept-spec-fail "<why>" | --accept-check-fail "<evidence>"]
lc reply <task.md> "<feedback>" --run --review     lc fix <task.md> --run --review [--note ".."]
lc ask "<q>"   lc plan "<goal>" --wave <dir>   lc outline <file>   lc where <regex> [paths]   lc sections [show|fix <file>]
lc sh --explain -- "<cmd>" [--junit|--sarif]   lc know [add "<fact>" --agent N]   lc learn <wave>   lc mem stats|show|search
lc claim <path|folder/|file#region>... --agent N [--note ".."]   lc release [paths|--all] --agent N
lc new <dir> <name> [role]   lc changes --since <ref> [paths] [--analyze]   lc chatlog <agent-id|file> [--out f]   lc chats
lc vm ...   lc mock   lc browse   lc vision on|off   lc look <img> "<q>" [--crop x,y,w,h --marks audit.json]   lc watch status
lc ui-audit <url> [--viewport 390x844] [--mobile] [--root sel] [--axe] [--wait <text|ms>] [--steps check.json] [--json]   (UI measurements as text; no model)
lc vdiff <a.png> <b.png> [--out d.png] [--threshold 0.1] | --baseline <name> <png> [--repo .] | --accept <name> <png>   lc crop <img> <x,y,w,h> [--scale 2] [--out f.png] [--marks audit.json]
```
Pass `--agent <name>` on every `lc run/apply/claim/release/reply/fix`. Anything over ~60 s (`run`, `wait`, `sh`, `ask`, `plan`, `changes`) runs in the background; quick commands (`digest`, `board`, `audit`, `claim`, `release`, `apply`, `show`, `load`) in the foreground. A foreground call that was moved to the background is not re-issued or tailed: end the turn.
Every `lc ask`: "max 12 lines, path:line only"; it reads only inside the repo (put artifacts there first); it cannot run git or tests.

## Machine-wide queue and load
At most 8 local worker tasks run at once across ALL repos and agents (`coordination.maxActiveTasks`; each loop-v4 task uses up to 2 of the 12 server slots, but tasks spend part of their time in checks/tools, so 8 keeps the server busy; KV admission still guards memory). Extra tasks queue first-come first-served with no length limit and no timeout; while others wait one agent holds at most 4 running tasks (fewer when many agents: ceil(8/agents)), alone it may use all 8. A standing queue is intended; agents do not need to check `lc load` before submitting. Parallelism is throughput (8 tasks ~64-84 tok/s total); all share one 256k context pool and explore tasks re-send ~30-40k tokens per round.

## Server and hygiene
- `lc health` DOWN -> `lc start` (background, ~30-90 s; `lc run` also auto-starts). The server holds ~22 GB RAM and most of the GPU. Only the user-facing main session runs `lc stop` (ends lc tasks and lc VMs; `--keep-vms`), only when the user is done; leads never stop it.
- Idle watcher (`lc watch status`): stops the model after 30 min without lc tasks, sleeps the PC when nothing is active for 30 min.
- Task files live in `<project>/.lc/<session>/` (auto git-excluded; waves are subfolders `w1/`, `w1-check/`). Never point a task at files under `.lc/`.
- Never `find` or recursive scans over drives or home; use `rg`/Glob/Grep scoped to the repo; no heavy background jobs while workers run.
- Measured token costs (six {{LEAD}} leads): 66-293 turns, 90-170k context per turn, 6-50M cached tokens each; biggest items: reading source (223 calls), polling (176), own prose, hand edits.

## Repo memory and shared knowledge
- Memory v2 (config `memory.version: 2`): the rule library (`<repo>/.lcmem/library/` + global shelf) replaces the notes below; rules are numbered in worker prompts, a {{CHECKER}} librarian curates proposals; see README "Rule library v2". Version 1 (default until switched):
- `lc learn` runs after each wave (skipped when clean): from failed edits, review findings, `lc reply` feedback and retries it writes small validated entries to `<repo>/.lcmem/` (git-excluded, capped); relevant ~1k tokens go into later worker prompts. Write `lc reply` feedback as the RULE. `--no-learn` skips one wave.
- `.lc/KNOWLEDGE.md` (`lc know`, `lc know add "<fact>" --agent <name>`) is prepended to EVERY worker prompt (cap ~6000 chars). A nudge, not a guarantee: anything a task MUST do also goes into its "Fixed" section. One line per entry; the architect seeds contracts, leads add recurring pitfalls. Project-wide rules go here once, not into each brief.

- Wait only with `lc wait` / `lc run --settle`; NEVER set or change any timeout (no --max/--timeout, no shell-tool timeout parameter); on WAIT TIMEOUT run the same lc wait again. Subagents wait in the foreground; never end a turn while your work runs.

## QA mode (cards, findings ledger)
- Task front matter `cards: a, b` (names; `lc qa cards` lists them; role `qa` requires cards). Cards gate on role/tier/model: noncommercial needs `lc qa mode noncommercial --agent <a> --reason "..."` (architect only), {{CHECKER}}-tier cards run in a {{CHECKER}} subagent from `lc qa compose <card> --role <r> --input <file>`.
- Findings: `lc qa findings [--status s --sev s --kind k --all | --unparsed]` (`--unparsed`: near-miss FINDING/SKILL-PROPOSAL lines with the reason and the expected form; fix with `lc qa add`), `lc qa finding <F#> --set triaged|fixing|fixed|verified|wontfix|dup|invalid --note "..." --agent a`, `lc qa add "FINDING: [sev][kind] where - what - evidence: e"`. Tester ids (U#, unparsed lines): `lc qa finding U# --promote [--as "<corrected FINDING line>"]` makes an F#; `lc qa finding U# --invalid` (or `--set open|invalid`) closes it. Proposals: `lc qa proposals`, `lc qa proposal <P#> accept|reject --note "..."` (marks only). Setup: `lc qa init` (.lc/qa/PRODUCT.md, INVENTORY.md, CHARTERS.md, MODE).
- Card tests: `lc qa cardtest <card|--all> [--n 2]` (needs the server; `<card>/<case>` filters, typos get did-you-mean), `lc qa cardtest --grade <case.md> <answer.txt>` (no model; prints a hint per failed expectation). Unknown flags/subcommands/ids/statuses print ERROR with the nearest valid one.
