# Profile: browser game (canvas + DOM panels, turn-based or real-time)

Dominant perspectives: UI/layout on every target size, first-time-player flow, explainability of numbers, balance,
saves, performance. Security is minor (local-only game) unless there is multiplayer, a store or accounts.

## Sections (typical split)
| Section | Main cards / tools | Depth |
|---|---|---|
| UI panels (one lead per ~15 panels) | screen-inventory -> explore-ui (desktop + 390x844), layout-audit, a11y-tree, repro-check | standard; deep for panels changed recently |
| Core flows (new game, turn loop, save/load, menus, onboarding) | playtest (personas: first-time, impatient, phone), explore-ui | deep |
| Balance & mechanics | project sims (headless) -> balance-read; property-style tests (tester role) for rule modules | standard |
| Text & explainability | a11y-tree (placeholder/NaN text), sense-check on log lines, tooltips and event texts | standard |
| Performance | browser frame time over N turns, memory growth; usually {{HARNESS}}/lead-run (`lc browse` evals), not a card | smoke |
| Saves & data | round-trip/migration sims, corrupted-save charter, version-upgrade charter | standard |

## Oracles that work well for games
- Every number shown changes only with a visible cause (a log line, tooltip, breakdown). Unexplained jump = finding.
- Same seed + same inputs = same result (determinism). Run twice and compare state dumps.
- Save -> load -> state identical (hash the state if the game exposes it).
- No console errors during N turns of normal play.
- `ui-audit` at 390x844 and 1366x768 on every panel: covered/offscreen/overflow-x = 0.
- Sim bands from the project's balance docs: values inside bands for all seeds.

## Canvas
The map/board is invisible to DOM tools. Ask the project for a QA-only hook `window.__qa.scene()` returning drawn
labels/sprites with screen boxes (CSS px) and `window.__qa.state()` returning a small JSON of key numbers; ui-audit
checks scene overlaps, and cards read state instead of pixels. Until it exists: screenshots + `lc crop` + vision on
small crops, and {{HARNESS}} (lead) judges crops when vision is UNSURE.

## Iteration style ("let's fix this menu item")
UI sections run as many short loops, one panel at a time: audit + explore -> findings -> lead triage -> coder task ->
browsertest `with:` the coder task + re-audit -> apply -> repro-check committed -> next panel. Batch several panels per
wave (`tasksPerWave` tasks, see `lc capacity`), keep each task to one panel and one viewport.

## Project-specific additions
Read the project's CLAUDE.md for its own rules (e.g. e.g. a web game: mobile-readiness rule, "explain everything",
the project regression gate gate, browser QA on the production preview, sims in `tools/sims/`). Put the never-rules
into PRODUCT.md.
