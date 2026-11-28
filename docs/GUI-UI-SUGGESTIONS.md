# GUI: suggested UI changes

Source: owner feedback of 2026-11-28 after using `lc gui`, plus a read of `gui/app.js`, `gui/fleet.js`, `config/defaults.json` and `config/schema.json`.
Each item says what is wrong, what to change and where. Items marked **(verify)** rest on something I have not confirmed in code.

Priority: P1 = misleading or wrong, P2 = confusing, P3 = polish.

---

## 1. Defaults that look wrong or stale

| # | Problem | Suggestion | Where |
|---|---|---|---|
| 1.1 P1 | `server.model` default is `qwen3.5-9b`. The live setup has used Ornith-1.5-9B since 2026-11-25, and the GUI model list is described as "only qwen, not ornith". | Make Ornith-1.5-9B the shipped default and list it first. Keep Qwen3.5-9B and Qwen3.6-35B-A3B (MoE) as labelled alternatives ("rollback" / "bigger, slower"). Show a one-line description under the model picker: size, VRAM need, speed, when to pick it. Populate the picker from the models actually present on disk plus the known catalogue, and mark missing ones "not downloaded". **(verify)** that the Ornith entry exists in the model catalogue the picker reads; if not, add it. | `config/defaults.json` (`server.model`), model catalogue, `gui/app.js` header |
| 1.2 P2 | `maxVramPct` = 95. Too tight: Windows, the browser and the display need headroom, and a spike gives an out-of-memory crash. | Default 85-90, or "auto" (leave room for what other processes use now). Help text: "Share of GPU memory the model server may use. Lower it if you also game or render on this PC." Put a live "GPU now: X of Y GB used" next to it. | `defaults.json` (`maxVramPct`, `maxVramMB`) |
| 1.3 P2 | `claimTtlMin` = 120. A claim that outlives a crashed agent blocks everyone else for 2 hours. | Pick 30-45 with auto-renew while the owning agent is alive **(verify the code renews)**. Help: "How long a file claim stays valid with no activity before other agents may take it." | `defaults.json` (`claimTtlMin`) |
| 1.4 P2 | `loop` = `"v4"` shows a bare version string. | Rename the options to meaning, with the version in brackets: "Chain with candidates and judge (v4, recommended)", "Single writer then verifier (v3)", etc. One sentence per option, and say which is the default and why. | `schema.json` (`loop`) |
| 1.5 P3 | Per-role `temperature` entries (0.2-0.7) and `temperatures` (list) look like arbitrary numbers. | See section 2. A single "Creativity" explanation plus per-role rationale. |

Open question for the owner: should the shipped defaults match this machine (Ornith, 90 %, 45 min), or stay conservative for unknown hardware? I suggest conservative VRAM and TTL, Ornith as the model.

---

## 2. Descriptions are too short or not specific

Rule: every setting gets **what it does, units, allowed range, effect of raising/lowering, default and why, and an example**. Today most only have a label and a one-line `help`.

Templates for the worst offenders:

- **temperature** (per role): "Randomness of the model's word choice, 0 to 2. Low (0.2-0.4) = precise and repeatable; good for review, editing, checks. Medium (0.5-0.7) = more varied; good for brainstorming and drafting. Above 1 tends to produce errors. Default 0.6 for writing, 0.2-0.4 for judging."
- **temperatures** (list): "Candidates for the multi-candidate loop: one is tried per attempt. Format: comma-separated numbers, e.g. `0.3, 0.6, 0.9`. Length = how many candidates are generated."
- **maxRuns / maxRunsPerVm / maxRunsPerDay**: say *what* a run is (one task attempt? one VM session? one scheduled job?), what happens at the limit (queued, refused, stopped) and the unit ("runs per day", "per VM").
- **maxVramPct / maxVramMB**: say which wins when both are set.
- **ctx / parallel / threads / batch / ubatch = "auto"**: show what "auto" resolves to on this PC right now ("auto -> 32768 on this GPU"), and what a manual value costs (VRAM per extra slot).
- **cacheTypeK/V (q8_0)**: list the options with one line each (f16 = best quality, most VRAM; q8_0 = near-lossless, half; q4_0 = smallest, some quality loss).

Implementation: extend `schema.json` per key with `help` (what/why), `example`, `range`, `effect` (what changes when you raise/lower), `appliesTo` (see section 3). Render a short help line always, with a "More" disclosure for the long text. A test should fail if a non-hidden key has no `help` or no `example`.

---

## 3. Unclear what a change actually does

Today the GUI does `PUT /api/user`, which writes `user.json` and returns. It never says what happened next. **(verify)** Which keys the already-running server reads: I expect `server.*` to need a server restart, and agent/skill settings to be picked up by the next `lc` command or the next newly spawned agent, but not by agents already running. Confirm per key, then show it.

Suggestions:

1. Give each key an **`appliesTo`** value in the schema: `now` (read on the next request), `next-task` (next `lc run`), `next-agent` (agents spawned after this change; running ones keep old values), `server-restart` (needs `lc stop`/`lc start`), `reinstall` (skill/rulebook files that need regenerating).
2. Show it as a small badge on every row ("Applies: next task") and as a legend at the top of the page.
3. After Save, show a **result panel**, not a one-word status: "Saved 3 settings. 2 apply to the next task. 1 (Max VRAM) needs a server restart. [Restart server now]". Only offer the button for keys that need it.
4. Show the **effective value** and its source (default / user / calibration / project) per row, as now, but explain the source word in a tooltip.
5. For skill-file-backed settings, say plainly: "Saved to user.json; regenerated into the skill the next time an agent of this type starts."

---

## 4. No guidance on what to type (formats and options)

- Text boxes for lists and maps (`list`/`map` types render as a bare 3-row textarea) give no format. Add per-key:
  - a **placeholder** that is a real example (e.g. `0.3, 0.6, 0.9`, or `{"architect": "opus"}`),
  - a "Format:" line ("comma-separated", "one per line", "JSON object"),
  - inline validation as you type with a specific message ("expected a number, got 'abc' at item 2").
- Free-text fields that really take a fixed set of values must be **dropdowns** (enum), not text.
- Where a value is a model name, path, port, host or MAC, show the **expected shape** and a "Browse"/"Detect" button when the GUI can fill it.
- Put the list of allowed options in the help for every enum, with a sentence on each.
- Add a "Show example" link that fills the field with the example value (not saved until Save).

---

## 5. "Locked" is confusing and inconsistent

Current behaviour (`renderRow` in `gui/app.js`): tunable keys get a clickable 🔓/🔒 that means "calibration may not change this". Non-tunable keys get a **disabled** 🔒 button reading "Calibration never changes this". The value inputs are never disabled in either case, so a "locked" row is still fully editable. That is exactly what the owner saw.

Suggestions:

1. **Stop using one padlock for two meanings.** Rename the concept: "Pin" (hold my value; calibration must not overwrite it) instead of "Lock". Use a pin icon and the label text "Pinned" / "Auto-tuned".
2. Show it as a **labelled toggle**, not an icon-only button: `[ ] Let calibration tune this`. Checked = calibration may change it; unchecked = pinned to my value.
3. Remove the disabled padlock from non-tunable rows. They simply show nothing, or a muted "fixed by calibration: never" is unnecessary noise.
4. If something is truly read-only (derived values, e.g. the resolved `auto` value), render it as plain text with a "read-only" style (no input border), never as an input box.
5. Add one explanatory paragraph at the top of the Server/Tuning pages: "Some values are tuned for your PC by calibration. Pin a value to stop calibration from changing it."
6. Editing a tunable key by hand should auto-pin it and tell the user ("Pinned at your value; calibration will skip it. Unpin to let it re-tune.").

---

## 6. First-run experience: ask about the fleet immediately

> Superseded and expanded by `GUI-FIRST-RUN-AND-FLEET-JOIN.md` (wizard, aggressive calibration, orchestrator-only install, signed worker join link, admin-command cards). The text below is the original short version.

Today the first-run banner only suggests calibration, and Fleet is a buried nav tab. Role (single PC / orchestrator / worker) changes the whole setup.

Suggestions:

1. When `firstRun` is true, show a **setup wizard** (modal or full page), 3 short steps, each skippable and re-runnable from a "Setup" button:
   1. "How will you use this?": **Single PC** (default) / **Orchestrator** (use other PCs as workers) / **Worker** (this PC serves another one). Plain-language one-liner under each, with a diagram.
   2. Model choice: recommend by detected GPU/VRAM (Ornith-1.5-9B first), show download state.
   3. Calibrate now (10-20 min) or later.
2. Choosing Orchestrator or Worker jumps straight into the right Fleet form with its fields pre-explained; choosing Single PC hides Fleet entirely behind "Advanced".
3. Store `setupDone` in `user.json` so it is asked once.

---

## 7. Layout and visual structure

Keep the plain style, add structure and hierarchy:

- **Grouping:** wrap each settings group in a titled card with a heading, a one-sentence summary and a divider line. Within a card, sub-headings for related keys (e.g. Server -> Model / Memory / Performance / Network).
- **Typography:** distinct scale: page title, group heading, field label (semi-bold), help text (smaller, muted), values in a monospace face. Currently labels, values and help look alike.
- **Row layout:** two columns. Left: label, help and "Applies:" badge. Right: control, unit and source tag. Keep the control column a fixed width so inputs line up; stop the unit/source/lock/reset buttons from wrapping unpredictably.
- **Dividers and spacing:** a thin rule between rows, more space between groups, a sticky header and a sticky Save bar showing "3 unsaved changes [Save] [Discard]".
- **Changed state:** a clear left accent on changed rows, and a count in the nav next to groups that have unsaved changes.
- **Source tags:** small coloured pills (default grey, user blue, calibration green) instead of bare text.
- **Navigation:** the flat tab list mixes settings groups with tools (Activity, Fleet, Calibration, Hardware). Split into two sections: "Dashboard" (Activity, Hardware) and "Settings" (groups), then "Tools" (Calibration, Fleet).
- **Header:** the Profile/Model/Server/Calibration items sit in one line. Make Server and Calibration real status chips (green/red/amber dot plus text); Model gets its description (item 1.1).
- **Search:** a search box over all settings (label, key, help) is cheap and replaces hunting through groups.
- **Advanced:** instead of a global checkbox that silently adds nav entries, mark advanced rows with a tag and collapse them under "Advanced settings" in each card.
- **Accessibility/dark mode:** check contrast, focus rings, and keep a dark theme option (the rest of the tool is terminal-first).

---

## 8. Other issues spotted

- **Reset button** only appears after a change or when the source is `user`; label it "Reset to default (X)" and show the default value in the tooltip.
- **Save feedback** is a transient status line; replace it with the result panel in item 3.
- **Errors** appear as inline text with no link back from a summary; add a top banner "2 settings have errors" with jump links.
- **Server start/stop** button sits in the header with no confirmation that it affects running agents; warn before stopping while tasks are active.
- **Fleet page** (`gui/fleet.js`): the field help is sparse (e.g. MAC "for wake", port). Add examples, how to find the IP/MAC, and a "Test connection" button per machine.
- **Calibration:** explain what it will change (list the tunable keys), how long it blocks the model, and what quick vs sweep mean (the radio labels are terse).

---

## 9. Suggested order of work

1. Data/defaults fixes (1.1-1.4) and the `appliesTo` field (3), since they correct wrong information.
2. Pin/lock rework (5) and read-only rendering.
3. Descriptions, examples and formats (2, 4) driven from `schema.json`, with a lint test.
4. Layout and typography pass (7).
5. First-run wizard (6).
6. Remaining polish (8).

Tests: extend `test/` with a schema lint (help/example/appliesTo present), a check that read-only rows render no editable input, and a first-run wizard smoke test.
