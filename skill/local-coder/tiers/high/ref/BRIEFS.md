# Slicing and task briefs, tier HIGH (shared by orchestrator and leads; tiers/README.md)

Read this when you slice work into local tasks or write/lint a task brief. The worker cannot run commands or ask questions; it explores the repo read-only and answers with SEARCH/REPLACE blocks that `lc` stages as diffs. Pin what other code depends on (names, signatures, paths); leave the rest to the worker.

## Capability routing (model-neutral)
Route by the current model's card: the last section of MODEL-CAPABILITIES.md in the lc home and `eval/cards/<model>.json` (a new model: `node eval/run.mjs`, compare against the {{CHECKER}} card; the skill text stays). GOOD (at {{CHECKER}} level) = local, loose brief, `think: off`. OK = local, `think: on` when a miss costs a retry. BAD = not a local draft that ships unchecked. Card 2026-12-05: GOOD fix, edit, module, review, triage with real context, dedupe, summarize, constraints, length limits, 12k long context; OK scout, long modules (off 8/9, on 9/9 but ~10x slower); BAD writing tests (asserts behaviour the code lacks), algorithmic/game-tree logic at low thinking. Not yet measured: multi-file tasks and tasks over ~60 lines, so start a job's first wave mid-size and grow on clean digests.

## Sizing
- **Slices table (every brief, cost policy 2026-12):** `| slice | files/region | task type (MODEL-CAPABILITIES) | route: local / {{CHECKER}}-from-scratch / lead | Done-when command |`. The architect decides the routes when writing the brief; leads re-route only by the failed-twice rule (LEAD.md) and report the route used per slice. Pre-create new files as stubs; a local task's Done-when must be a command the loop executes (a test/sim run, not typecheck alone). While the card rates test-writing BAD, tests/sims/probes are written by {{CHECKER}} from scratch, or a local draft is {{CHECKER}}-reviewed and mutation-checked (break the code under test: the test must go red).
- One local task = one feature slice: with module/edit rated GOOD up to ~800-1000 changed lines over a few related files (first wave ~400-500, grow while digests stay clean). Fold anything under ~100 lines into a neighbour task or the lead's own Edit; split above ~1000 (also TRUNCATED/anchor failure, two goals): split along seams (types/data, core logic, wiring/UI, tests). A list of findings = ONE wave, one task per file group. Inside one huge file split by region (REGIONS.md).
- Single orchestrator: use the local model when the work splits into 3+ tasks or code is expected >= ~2x the brief; always delegate new modules, feature slices, boilerplate, tables, repetitive edits, hard fixes (fixer, think on); do 1-5 line fixes yourself. Leads delegate everything but glue.
- Bad: redesign goals; workers reading huge legacy files (put the contract in "Fixed", say "do NOT read <old file>", `@include` the region); one whole-file rewrite whose answer would not fit about a third of the slot context; dependent tasks in one wave; tasks that touch the same lines.
- Roles: tester tasks are separate (`allow:` only test files).

## Task file
`.lc/<section>-<date>/w1/01-name.md`, written with Write/Edit. Front matter:
- `role: coder | fixer | tester | reviewer | browsertest | vmtest`; `allow:` exactly the files/regions (never another agent's; shared big files `BigFile.ts#<label>` from `lc sections show`); `agent:` instead of `--agent`.
- `check: +<cmd>` adds a focused check, `check: <cmd>; <cmd>` replaces, `check: off` skips. `think: on|off|auto`: write `off` by default (GOOD types pass at off in seconds); `on` only for multi-requirement modules, algorithms/search logic, async/state, balance math, or where a miss costs a retry (thinking is ~10x slower).
- `explore: on|off` (default on): read-only list_dir/read_file/grep over this repo (never secrets, `.git`, `.lc`, node_modules); off only when the brief holds the whole context. Files over ~600 lines cannot be read from the top: name the function/section.

Body (loop v5: say WHAT and WHERE, not HOW; the writer has leeway and reads the repo itself; knowledge cards in <repo>/.lc/know/ carry house rules) = goal + files/regions + done-when, 5-20 lines, "Fixed" only for interfaces others depend on; no step plans, code shapes or schema excerpts. Older v4 plan style (goal, build order, APIs to reuse, data flow, "Fixed" interfaces (names, signatures, shapes other code depends on), "Use / look at", "Done when" with a runnable `npm run ...` line. Plan level: pieces and responsibilities, edge cases that matter; helper names and style are the worker's. Point, do not paste: name files AND functions (`@include BigFile.ts#<label>` or `@include path:a-b` only for one exact region); never pasted code, never "see previous task" (each task stands alone).
```
---
role: coder
allow: src/net/retry.ts, src/net/client.ts
check: +<focused test command> retry
---
# Retry with backoff
## Goal / ## Plan (numbered, files and functions) / ## Fixed / ## Use / look at / ## Review (2-3 sentence pass criteria for the checker group pass, ref/LOOP.md) / ## Done when
Pattern: <one existing repo file the writer should imitate (style, imports, test harness), or none>
```
Always give the `Pattern:` line (a sibling file of the same kind; first-try pass rate was about 3x higher with a named example file).

## Rules that matter
- A browser-check task names exact selectors/ids and the step sequence; no "discover the surfaces". A multi-file text/catalogue pass pins the wording rule; one entry shaped like its neighbour is fine.
- ACCEPTANCE FIRST: the brief's acceptance cases (inputs -> expected outputs, edge cases) become a tester task BEFORE logic; red against stubs, then the `check:` of every logic task. Never edit these tests to pass (a sim-vs-code conflict is decided by the brief; a wrong test goes to the architect).
- CLOSE ENOUGH: a draft that meets most of its done-when is repaired (`lc reply` with the general rule, the {{CHECKER}} group pass, failed-twice {{CHECKER}} repair), not re-briefed from scratch.
- BRIEF LINT: before a NEW subsystem or a replace-task, run ONE background `lc ask "<task path>: list every name, path, signature or behaviour you would have to invent or guess"`; add each answer to "Fixed"/"Use". Never ask what HANDOFF already says.
- A task that REPLACES code says "replace X; delete the old one in this task". Removal/rename: `lc where '<old literal>'` first, every referencing file in `allow:`.
- A task that READS a data file (logs, JSON, saves) includes a ~10-line schema excerpt from a real sample (top-level keys and types, indentation, where the data block starts and ends); a trace tool took 5 rounds without one.
- Numeric targets: say why the approach must move the number; give the measured value when sending it back.
- Project-wide rules go once into `lc know add`, a MUST also into "Fixed".
- Read `.lc/<job>/STEERING.md` before every wave.
- A task on a huge file (BigFile.ts) always has `allow: File#region` AND `@include File#region` of the same region; without the include the worker burns 19-29 explore calls and often ends NO_EDITS. One task = one change set whose answer fits about a third of the slot context (`lc load`; whole-file rewrites of huge files get TRUNCATED; split them).
- Wide tasks: a task that will change more than ~300 lines of EXISTING files gets those exact files in `@include` (the writer then spends its read budget writing, not searching). Redesigning detail-heavy logic (AI rules, balance, shared state shape) is your own work; implementing it from a pinned spec may go local. Keep wave task folders (and their `*.work` trees) out of type-checked source paths and out of any folder the project build or typecheck scans; use `.lc/<job>/` (lc scratch copies skip `*.work` and any folder holding task results, but your own tooling may not).
