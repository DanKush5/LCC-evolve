# Perspectives: question generators for charters

Use these lists to turn one inventory item into candidate charters. Ask each question briefly; keep the ones whose answer
is not obvious or whose failure would hurt. Sources: general testing practice (ISO/IEC 25010 quality characteristics,
SFDPOT product elements, Nielsen's usability heuristics, WCAG 2.2), condensed in our own words.

## Personas
| Persona | Asks |
|---|---|
| First-time user | Do I know what this is and what to do next? Is anything unexplained? |
| Power user | Can I do it fast, repeat it, undo it? What happens with lots of data / late game? |
| Phone user (390x844, touch) | Does everything fit, scroll, tap (>= 40px)? No hover/right-click-only actions? |
| Careless user | Double taps, back in the middle, wrong input, closing at the wrong moment. |
| Impatient user | Skips onboarding, spams the main action, never reads popups. |
| Accessibility user | Names on controls, contrast, text size, keyboard path, no colour-only meaning. |
| Operator/admin | Install, update, rollback, logs, config, permissions, uninstall leaves nothing behind. |
| Attacker (normal account) | What can I read, write, start or change that I should not? What leaks? |

## Quality attributes (one question each)
- Correctness: does the output match the rule and the number shown to the user?
- Usability: can the persona finish the task without help? Does every element explain itself?
- Layout/visual: does it fit every target size without overlap, clipping or covered controls?
- Accessibility: names, contrast, focus, sizes (WCAG 2.2 AA as the bar).
- Performance: frame rate, turn time, memory growth over a long session, startup time.
- Reliability/recovery: what happens on crash, power loss, full disk, missing file, corrupted save/config?
- Compatibility: browsers/OS versions/DPI/locales the product claims.
- Security: who can do what; what is reachable from a normal account or untrusted input.
- Privacy: where personal/sensitive data goes (files, logs, dumps, telemetry, memory after use).
- Data integrity: saves/round trips/migrations keep everything; no silent loss.
- Updates/installation: signed, atomic, rollback, permissions of installed files.
- Explainability (games/decisions): every number/chance the user sees can be traced to visible causes.

## Product elements (SFDPOT)
- Structure: files, modules, assets, installers, what ships.
- Function: each thing it does; error handling; edge values.
- Data: inputs, outputs, persisted state, big/empty/odd values, migrations.
- Platform: OS, browser, hardware, drivers, dependencies, offline.
- Operations: how real people use it (long sessions, interruptions, many accounts).
- Time: turns, timers, races, time zones, order of events, long runs, restarts.

## Usability heuristics (quick list for sense-check charters)
Visibility of state; match with the user's world (words, metaphors); user control (undo/cancel/close); consistency;
error prevention; recognition over recall; flexibility for experts; minimal clutter; clear error messages with a way
out; help where needed.
