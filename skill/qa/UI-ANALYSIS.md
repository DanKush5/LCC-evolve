# UI analysis: measure first, look last

Small vision models (and, less so, large ones) miss overlaps, clipping, 2px misalignments and contrast problems in
full screenshots, and they hallucinate problems. So UI checking is layered: each layer is cheaper and more reliable than
the next, and a layer only passes ambiguous items upward.

| Layer | Tool | Output | Who reads it |
|---|---|---|---|
| 1. Measurements | `lc ui-audit <url>` (host, localhost only) / `browser_audit` (in-VM browsertest) / `{"audit": ...}` step in lc browse checks | numbered issues: covered, overlap, overflow-x, clipped-text, offscreen, small-target, small-text, low-contrast, no-name, scene-* (canvas) | local model with `layout-audit` card (or explore-ui inline) |
| 2. Element tree | same audit (`axTree`) | role "name" [states] lines | local model with `a11y-tree` card |
| 3. Rules as checks | `{"audit": {..., "max": {"covered": 0}}}`, `expectEval` measurements | PASS/FAIL, no judgement | nobody (deterministic) |
| 4. Visual diff | `lc vdiff --baseline <name> <png>` | changed % + boxes + crops of changed regions | lead decides intended/unintended |
| 5. Crops + marks | `lc crop <png> x,y,w,h --scale 2 --marks audit.json` | zoomed crop with numbered boxes + legend | local vision (`lc look` with yes/no question about ONE numbered box) or the lead itself |
| 6. {{HARNESS}} vision | the lead Reads the crop PNG | judgement | lead; architect for disputes |

## Rules
- Run the audit at every target viewport (project defaults; e.g. a web game: 390x844 mobile and 1366x768).
- Re-audit after every state change that matters (panel open, tab switch, long text, late-game numbers).
- Vision questions are about one small region and one yes/no fact: "Is the text in box 3 cut off?" not "Does
  this screen look right?". Never send a full screenshot to the local model for open-ended judgement.
- Baselines: accept a baseline only after a human/lead looked at it (`lc vdiff --accept`). Store per viewport:
  `<screen>-<w>x<h>`. Re-accept intentionally changed screens in the same wave as the change.
- Visual diffs are noisy on animated/canvas content: freeze animation (a QA flag or `prefers-reduced-motion`), fix the
  seed, wait for idle before the shot, or diff only DOM panels.
- Canvas: ask the project for `window.__qa.scene()` (labels/sprites with CSS-px boxes) and `window.__qa.state()`;
  the audit then checks scene overlaps and cards read state as text.
- False positives are a bug in the tooling or the card: if a lead marks >30% of one issue type FINE on a project,
  tune the audit options (root, minTarget) for that project in the brief, or fix the card wording.

## What measurements cannot see (send these to layers 4-6)
Wrong image/icon, wrong colour meaning, ugly-but-legal spacing, z-order glitches inside canvas, animation glitches,
visual consistency across panels. Use vdiff on before/after, and crops judged by the lead.
