---
name: qa
description: In-depth QA of any product (web game, web app, desktop/kernel/endpoint software, service, CLI) with a main-session manager - {{HARNESS}} architect decides WHAT and HOW to test, {{HARNESS}} section leads run test charters and the find-fix-verify loop, the local model (lc, Qwen3.5-9B) does the tedious checking through small "cards" ({{CHECKER}} when a card is too hard for it). Use when the user asks to QA, test in depth, playtest, find UI problems, check balance, or hunt data/permission leaks in their own product. Builds on local-coder (lc) and, for attacks, redteam. Not for writing a few unit tests (use local-coder) and never for systems the owner does not control.
---

# QA mode

The {{LEAD}} main manager runs the job using local-coder/MANAGER.md. The architect decides what to test during bounded planning and review. QA leads ({{LEAD}}) run charters and the fix loop; the local model does
tedious checks through CARDS (`qa-cards/`, `lc qa cards`); {{CHECKER}} takes cards or answers the local model cannot handle.

## Hard rules
1. All local-coder rules apply (claims, `--agent`, never poll, patience, cleanup, VMs). Attacks: `redteam` skill.
2. Nothing leaves the machine except to {{HARNESS}} itself: no MCP, no online scanners, no web lookups of product code/data.
   Synthetic data and canaries only.
3. Measure before you look: UI via `lc ui-audit`/`browser_audit`, diffs and crops; vision only on small crops.
4. Evidence or it did not happen; `UNSURE` is a valid answer at every tier, nobody guesses.
5. Every confirmed bug gets a permanent check (`qa-checks/*.json`, test or sim band) before `verified`.
6. The local model only gets skills through tested cards. Non-commercial cards stay locked unless the manager sets
   `lc qa mode noncommercial` after the owner confirms the product is non-commercial.
7. Small local context: PRODUCT.md <= 3000 chars, one charter / one screen per task, trimmed inputs.
8. Browser scheduling (loop v5): at most ONE browsertest task machine-wide while coder tasks wait; with only browser tasks queued, one per free VM. Prefer scripted `lc browse` walks over LLM browsertest walkers.

## Which file do I read?
- Manager starting a job: establish scope using local-coder/ref/ARCH-CALL.md. Use STRATEGY.md and the applicable profile to prepare the planning packet and charters.
- Manager while leads run, and closing the job: ref/RUNNING.md.
- QA lead: QA-LEAD.md and your brief only.
- Writing or changing a card, testing cards, skill proposals: CARDS.md.
- UI checking method and tools: UI-ANALYSIS.md.
- Ledger states, severities, final report: FINDINGS.md.
- Generating charters (personas, quality attributes): heuristics/perspectives.md.
- Fixing and proving fixes: heuristics/debug-verify.md.
- Templates: templates/ (PRODUCT, INVENTORY, CHARTERS, LEAD-BRIEF). Borrowed material and licences: THIRD-PARTY.md.
