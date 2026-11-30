# Findings ledger

Stored in `<repo>/.lc/qa/findings.jsonl`; captured automatically from `FINDING:` lines of tasks with cards, or added
with `lc qa add`. View `lc qa findings [--status s] [--sev s]`; change `lc qa finding <id> --set <status> --note "..."`; triage an unparsed tester id with `lc qa finding U# --promote [--as "<line>"]` (becomes an F#) or `--invalid`.

## Line format (what cards write)
`FINDING: [severity][kind] where — what is wrong — evidence: what was seen`

## Severity
| Severity | Meaning | Examples |
|---|---|---|
| blocker | user cannot continue, data lost, never-rule broken, security rule broken | save lost on load; plain template in a log; verify fails open |
| high | main feature wrong or screen badly broken | covered/offscreen main button on phone; wrong gold after trade; SYSTEM service writable by Users |
| medium | wrong but has a workaround | clipped number; confusing flow; warning flood |
| low | small visual/wording issue | 9px caption; inconsistent label |
| info | not a bug, worth knowing | missing hook for testing; slow but within budget |

## States
`new -> triaged -> fixing -> fixed -> verified`; side exits: `dup` (with `--dup`), `invalid` (evidence does not show it),
`wontfix` (owner/architect decision, with reason). Only `verified` and owner-accepted `wontfix` close a blocker/high.

## Final report (architect)
1. Scope: profile(s), sections, depth, licence mode, what was NOT tested and why.
2. Never-rule results (each: held / broken + finding id).
3. Counts by severity x status; open blocker/high listed with one line each.
4. Verified fixes with the evidence type (check, test, sweep).
5. Regression assets added (`qa-checks/`, tests, sim bands) and how to run them.
6. Card quality: invalid rate per card, cards changed, proposals accepted; {{CHECKER}} usage.
7. Cleanup confirmation.
