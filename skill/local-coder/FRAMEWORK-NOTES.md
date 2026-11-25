# Framework and paper notes (read 2026-11-10 by six {{CHECKER}} readers; {{HARNESS}} compared against our rulebooks)

Sources were fetched and read this session. Caveat: WebFetch paraphrases pages through a small model, so numbers are as-returned, not byte-checked; re-open the URL before quoting one externally. None of these studies a ~35B local model writing code, so treat them as priors.

## Evidence by source
| Source (opened) | What it says | Where it landed |
|---|---|---|
| MAST arxiv.org/abs/2503.13657 (+html v3) | 14 failure modes in 3 classes over 1600+ traces; shares of failures: step repetition 15.7, reasoning-action mismatch 13.2, unaware of termination 12.4, disobey task spec 11.8, incorrect verification 9.1, missing verification 8.2, task derailment 7.4, no clarification asked 6.8, premature termination 6.2. Topology fixes (verifier-only termination, review loop) beat prompt rewording on AG2/ChatDev but modestly (ChatDev ProgramDev 25.0 -> 34.4 prompt / 40.6 topology) | ARCHITECT.md failure-class map, 5b, step 5 |
| Who&When arxiv.org/abs/2505.00212 | Automated failure blame ~54% agent-level, step-level text says 8.77% vs abstract 14.2% (unreconciled): unreliable | triage records facts, architect decides |
| HALO arxiv.org/abs/2505.13516 | Planner emits one subtask at a time from history; removing planner -11.3% avg (GPT-4o); no retry mechanism | step 1 incremental detail (inferred benefit) |
| VeriMAP arxiv.org/abs/2510.17109 | Planner attaches verification functions per subtask (AND-gated); 3 retries with failing output fed back, then replan, max 5; replanning +9.5 pts BigCodeBench-Hard (gpt-4o-mini executor). Text/table disagree on an Olympiads number: cite only the BigCodeBench figure | 5b, LEAD.md retries carry evidence |
| PARC arxiv.org/abs/2512.03549 | Isolated worker contexts, shared workdir, summary record (not raw logs) to later tasks; halt on unresolved prerequisite; 99%/step over 100 steps = ~37% | 5b, handoffs, briefs |
| CoAct, PEAR (abstracts only) | PEAR: weak planner hurts more than weak executor | keep strongest model at architect tier (not acted on) |
| MetaGPT arxiv.org/abs/2308.00352 | Documents not dialogue; subscribe-by-role message pool; executable feedback up to 3 retries (+4.2% HumanEval, +5.4% MBPP); all roles vs engineer-only: ~4x fewer revisions for ~50% more cost | contract registry 1c, retry cap |
| ChatDev arxiv.org/abs/2307.07924 | Dehallucination ablation: quality 0.395 -> 0.309 without it; roles removed 0.221. Experiential co-learning NOT in this paper | brief lint (lead asks on the worker's behalf) |
| Magentic-One arxiv.org/abs/2411.04468 | Task ledger + progress ledger; stall counter, replan when > 2; removing both ledgers -31% GAIA. Exact orchestrator prompts not read | 5b |
| LangGraph supervisor source | Handoff = tool + ToolMessage; upward `output_mode="last_message"` default keeps only the final message; channel state with reducers, input/output schemas filter what crosses | our report-only return path already matches; no change |
| deepagents source | Task tool text: "stateless... returns a single final report... state exactly what it should return"; summarisation offloads full history to a file the summary points to; patch dangling tool calls before resume; todo rule: exactly one in_progress | 4c crash repair; briefs state what to return (already) |
| Aider source (architect_coder, editblock_coder, repomap) | Editor gets a fresh context with only the architect's reply; edit match cascade exact -> indent-insensitive -> `...`; failed-block feedback returns only failed blocks + closest-line hint + "replacement already present" warning; repo map = tree-sitter def/ref graph, PageRank personalised on mentioned identifiers, fitted to a token budget | backlog items 2, 4 |
| SWE-agent arxiv.org/abs/2405.15793 | Lint-on-edit guard reverts invalid edits: 18.0% vs 15.0% without; 100-line file window 18.0% vs 30-line 14.3% vs full file 12.7%; search capped at 50 results 18.0% vs iterative 12.0% | backlog items 3, 5 |
| Anthropic multi-agent research, context engineering, long-running harness, tool-writing posts | Briefs need objective, output format, tool guidance, task boundaries; scale effort to task; JSON feature list where only `passes` may change; "unacceptable to remove or edit tests"; error messages that steer to the fix; start minimal and add rules only after observed failures | briefs (out of scope, shared state), tests never edited |
| Cognition "Multi-Agents: What's Actually Working" (2026; the 2025 post was not opened) | Single-writer for writes; read-only subagents safe; reviewers get a clean context (diff only); failure modes: review loops, weak-model escalation, overly prescriptive managers | claims board already; backlog item 6 |
| Manus context-engineering post | Stable prompt prefix, append-only context, keep failed attempts and traces visible, file system as restorable memory | backlog items 6, 7 |
| OpenHands | NOT verified: guessed URLs 404. Re-fetch via `gh api repos/All-Hands-AI/OpenHands/contents/...` before using stuck-detection/condenser ideas | open |

## RAG decision
No embedding index: exact lookups (`lc where`, `lc outline`, `lc sections`) fit code, the repo changes every wave, and RAM/GPU are taken. If the chat review shows invented names/paths, build Aider's ranked signature map (item 4), not embeddings.

## lc backlog (needs lc code changes; ranked by evidence; each needs a "does lc already do this?" check first, only item 1 was grepped)
1. Cross-attempt repeat detection: hash each staged diff / SEARCH block per task chain; identical to a previous attempt = auto-escalate instead of rerun (MAST step repetition 15.7%). lc already refuses repeated tool calls inside one worker run (lc.mjs ~514) but a grep found nothing across retries.
2. Edit-match failure feedback in Aider's shape: only the failed blocks, closest-line hint (~0.6 similarity), warn if the replacement text already exists. Do NOT add fuzzy content matching (Aider's is dead code). Check current worker-repair message first.
3. Pre-stage lint/syntax gate that rejects a broken edit before it is staged, returning the error with "NOT applied" (SWE-agent +3 pts). Overlaps our sandbox typecheck: only worth it if typecheck runs after staging today.
4. Brief context = ranked, token-budgeted signature map (Aider repomap approach) built from `lc outline`, only if invented names/paths show up in reviews.
5. Cap tool output for the worker: file views ~100 lines with omitted-line counts, search results ~50 with "narrow your query". Check current read_file/search limits.
6. Reviewer sees diff + acceptance criteria only (clean context), while retries keep the previous failure text (Cognition, Manus). Check prompts/reviewer.md.
7. Prompt-prefix stability for llama.cpp cache hits: no timestamps/changing paths at the top of coder prompts, deterministic ordering; measure cache stats before claiming a gain.
8. `lc lint-brief`, `lc contracts check`, `check: red-first` front matter (from the first review).

## Not adopted
- A framework runtime (LangGraph/CrewAI): our constraints are Windows permissions, the VM broker, the claims board and one shared llama.cpp server; a runtime would be a second state store beside `lc`.
- Free dynamic spawning, company-role simulations, worker-to-worker chat: cost without added verification, or unauditable.
