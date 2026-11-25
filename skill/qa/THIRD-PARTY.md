# Third-party sources (surveyed 2026-11-24)

| Source | Licence (verified file) | Used how | Where |
|---|---|---|---|
| anthropics/skills `webapp-testing` | Apache-2.0 (skills/webapp-testing/LICENSE.txt) | idea: reconnaissance-then-action (inspect rendered page, then act with discovered selectors); rewritten | qa-cards/ui/explore-ui.md |
| anthropics/skills `skill-creator` | Apache-2.0 | idea: test skills with/without baseline on realistic prompts, assertions, iterate | skill/qa/CARDS.md (testing) |
| obra/superpowers `systematic-debugging`, `verification-before-completion`, `writing-skills` | MIT, Copyright (c) 2025 Jesse Vincent | condensed adaptation (root cause first; evidence before claims; skill micro-tests with a control) | skill/qa/heuristics/debug-verify.md, CARDS.md |
| trailofbits/skills `fp-check` | CC-BY-SA-4.0 (repo LICENSE; no per-plugin licence) | adapted text, condensed for a small model (changes listed in card) | qa-cards/thirdparty/tob/fp-check-lite.md (stays CC-BY-SA-4.0) |
| trailofbits/skills `insecure-defaults`, `zeroize-audit`, `spec-to-code-compliance` | CC-BY-SA-4.0 | ideas/categories only, rewritten in our own words | qa-cards/security/insecure-defaults.md, leak-paths.md; general/sense-check.md |

Licence notes:
- MIT: keep the copyright notice above with the adapted text. Apache-2.0: attribution, state changes.
- CC-BY-SA-4.0: attribution, link https://creativecommons.org/licenses/by-sa/4.0/, state changes, adaptations under the
  same licence. Applies to the card text only, not to products tested with it. Commercial use allowed.

Considered, not adopted:
- lackeyjb/playwright-skill (MIT): useful recipes, but it runs npm installs and downloads browsers; our lc browse /
  browsertest already cover it offline.
- ToB `c-review`, `code-improver` (need the Workflow tool), `second-opinion` (sends code to external services), anything
  using MCP: excluded by rule.
- Skills without a verifiable licence file (openai/plugins game-playtest, AccessLint/skills, wizeline/sdlc-agents,
  various skills.sh entries, jthack/ffuf skill): not copied. Re-check before any future use.
- Tools to run (not skills), all in VMs: kAFL (MIT), ioctlhammer (BSD-3); DIBF (GPLv2: standalone use only).
  CodeQL CLI: licence does not cover private commercial code without GitHub Advanced Security.
No NonCommercial-licensed material was found worth adding; `qa-cards/noncommercial/` is empty.
