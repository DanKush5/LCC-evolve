# Skill tiers (capability: low | medium | high)

Every catalogue model has a measured capability. Tier folders hold only the files that differ from the base; the skills stay model-neutral.
- **low** (alias `guided`, default): the base files in skill/local-coder/. Small slices (~100-300 lines), precise briefs, early escalation.
- **medium**: tiers/medium/. Slices ~300-500 changed lines in up to 3 files, looser briefs (pin interfaces and edge cases), escalate after ONE failed repair; tests and logic stay precise.
- **high** (alias `loose`): tiers/high/. Slices up to ~800-1000 lines, WHAT/WHERE briefs, `think: off` by default, repair close-enough drafts, escalate late.
- Choosing: `lc tier` prints the capability and its source. Order: config `tier` > the model's catalogue entry `capability` (written by `lc model measure` into state/models.local.json, overlaying config/models.json) > `low` until measured. Legacy `tier: guided|loose` still works.
- Measuring: start the model, then `lc model measure [--model id] [--base-url URL] [--claude-ref label] [--force]`. It runs eval/run.mjs against the running server (core suite think low; long suite think off and high) and compares with the cached Claude reference cards (eval/cards/haiku-v2.json, haiku-long.json; only run when missing). A shipped capability in config/models.json is not overridden without --force.
- Thresholds (config/defaults.json `modelCap`): HIGH = core pass >= 85% of the reference AND long suite >= 80% at some thinking level; MEDIUM = core >= 60% of the reference; otherwise LOW.
- Hard suite (eval/cases-hard.mjs, 6 task types, graded by fraction of checks): run ONLY for a model that is already HIGH, at the thinking level that did best on long. Mean score < `modelCap.highHard` (0.6) demotes it to MEDIUM (`measured.hard` and `demoted: true` are recorded); models that are not HIGH skip it (`hard: null`).
- One button: the GUI calibration panel (and `lc calibrate --measure`) runs `lc model measure` right after a SUCCESSFUL calibration; a failed or cancelled calibration never measures, and a failed measure never undoes the calibration.
- Reading: for any skill file read tiers/<tier>/<file> if it exists, else the base file (`tierFile()` in bin/tier.mjs). Briefs keep pointing at base names.
- Per-type rules inside a tier still follow the card: a type rated BAD (e.g. test-writing) is never a local draft that ships unchecked.
