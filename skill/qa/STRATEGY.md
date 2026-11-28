# QA strategy: deciding what to test (architect)

Do not test what is easy or comes to mind first. Build these five artifacts in order (`lc qa init` creates the files),
each mechanically, then judge.

1. **Product model** `.lc/qa/PRODUCT.md` (<= 3000 chars, every local task sees it; templates/PRODUCT.md). Must have
   the NEVER-rules (blocker oracles), where sensitive data may live, vocabulary/tone, targets, out of scope.
   Include unresolved product boundaries in the initial scope questions to the owner.
2. **Surface inventory** `.lc/qa/INVENTORY.md`: every screen, flow, entry point (routes, IPC, IOCTLs, services,
   installers, updates, configs, saves) and data store, built from code (`screen-inventory` card tasks per folder,
   `lc outline`, `lc ask`), with ids and a "changed since <ref>" mark (recency predicts bugs).
3. **Perspectives**: pick the profile(s) in `profiles/` (several can apply), then run high-value items through
   heuristics/perspectives.md (personas, quality attributes, SFDPOT). Every useful question = candidate charter.
4. **Risk ranking** `.lc/qa/CHARTERS.md`: impact (1-5; never-rule = 5) x likelihood (1-5; recent change, complexity,
   nearby findings, test gaps from `lc changes --analyze`) x detectability (1-3). Top ~30% = wave 1; every never-rule
   gets a charter regardless. Keep a "not tested and why" list.
   Charter = one local task: `C017 | S04 Market | phone 390x844 | goal + oracle | card | risk | section`.
5. **Sections and depth**: group charters by shared tool/VM/mental model, one lead each (rolling pool of leads sized by the manager (max 5),
   templates/LEAD-BRIEF.md). Depth per section: smoke, standard, or deep (deep only for top risk). No card fits a
   charter -> the lead returns the uncovered case to the manager for routing to {{CHECKER}}; consider a new card (CARDS.md). Licence mode: commercial unless the owner
   confirmed otherwise.

Next: ref/RUNNING.md once leads are running.
