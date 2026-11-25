# Profile: web application (forms, accounts, API, dashboard)

Dominant perspectives: main user flows, authorization (who can see/do what), input handling, error states, layout on
target sizes, accessibility. Use `lc mock` for remote APIs (status sequences for retries/timeouts).

| Section | Cards / tools |
|---|---|
| Screens | screen-inventory -> explore-ui (desktop + phone), layout-audit, a11y-tree, repro-check |
| Flows (sign-up, sign-in, checkout, settings) | explore-ui with personas careless/impatient; sense-check on messages |
| Errors & offline | `lc mock` with 500/timeout/slow responses; explore-ui checks every error has a message and a way out |
| Authorization | two synthetic accounts; charters "user A opens user B's object by URL/id"; hunter cards for routes; redteam for proof |
| Input | empty, very long, unicode, HTML/script text, negative/huge numbers on every field (explore-ui step 6) |
| Logs | log-triage on server and console output after each wave |

Oracles: no console errors; every error state has text and a next step; API never returns another user's data;
ui-audit covered/offscreen/overflow-x = 0 at each target size; round trips (edit -> save -> reload) keep data.
