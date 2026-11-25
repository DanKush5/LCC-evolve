# The card library (skills for the local model)

A CARD is a short instruction file (aim <= 2.5 KB) appended to a local task's system prompt via `cards:` front matter.
Location `{{LC_HOME}}/qa-cards/<folder>/<name>.md`; `lc qa cards` lists tier, roles, model, last test.
`core/qa-report.md` (FINDING format) is always included first. Role `qa` (`prompts/qa.md`) is the neutral text role;
browsertest, tester and hunter also take cards. The local model cannot follow references, so each card is self-contained.

Front matter: `name, roles, tier (commercial|noncommercial), model (local|{{CHECKER}}), source, license, version`.
- `model: {{CHECKER}}`: the 9B model failed its tests even after rewriting; leads run it on {{CHECKER}} (ref/TRIAGE.md). lc refuses it locally.
- `tier: noncommercial`: locked unless `.lc/qa/MODE` is `noncommercial` (architect, after the owner confirms; logged).

## Writing a card for a 9B model
1. One job per card. 2. Numbered steps, short sentences, every term defined. 3. Decision RULES with thresholds and
lists of real vs fine, not taste. 4. Exact output format with one example; parsed lines (`FINDING:`, `VERDICT:`) at line
start. 5. Always an escape (`UNSURE:`, "nothing found"). 6. Caps and grouping of repeats. 7. No code beyond tiny format
examples; inputs come trimmed in the task body. 8. Never ask it to judge a whole screenshot or decide what to test.
9. Avoid notation clashes with typical inputs (e.g. `lines=3`, not `x3`, when logs contain "(x312)").

## If you need X, read Y
- Testing a card (required before use), proxy runs on {{CHECKER}}, pass bar: ref/CARD-TESTS.md
- Worker skill proposals: `qa-cards/proposals/README.md` (accept only repeatable, general, not-yet-covered, from a task that succeeded)
- Borrowed text and licences: THIRD-PARTY.md (CC-BY-SA-derived cards live in `qa-cards/thirdparty/<vendor>/` and keep
  that licence; prefer rewriting ideas in our own words; never copy text without a verified licence file).

Tool and gate errors say why and suggest a fix; read them before retrying.
