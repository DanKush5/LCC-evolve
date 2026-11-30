# Testing playbook (what to test, and which lc tools do it)

Principle: tests are CODE the local model writes (tester tasks), and RUNS that `lc` performs and reports compactly.
Nothing a model writes is executed on the host without review: unit/integration tests go through the normal
diff review, browser checks are declarative JSON, mocks are JSON specs. Long or risky runs belong in a VM.

## The tools
| Tool | Use |
|---|---|
| `lc sh --explain -- "<cmd>"` | any build/test/analysis command; exit code + error lines + tail; local model explains failures |
| `lc sh ... --junit <xml>` / `lc junit <xml or dir>` | compact results of JUnit XML: GoogleTest (`--gtest_output=xml`), ctest (`--output-junit`), pytest (`--junitxml`), jest-junit, dotnet (`--logger junit`), cargo2junit |
| `lc sh ... --sarif <file>` / `lc sarif <file>` | compact SARIF: CodeQL, MSVC `/analyze` (`/analyze:log:format:sarif`), Static Driver Verifier, ESLint/semgrep/many linters |
| `lc mock <spec.json>` | local fake of a remote API: routes with `:params`, status sequences (`responses: [503, 503, 201]` for retry tests), delays (timeouts), default 404; logs every request for assertions |
| `lc browse <check.json>` | browser checks for any web UI (headless Edge/Chrome, network limited to localhost): steps, console/page errors, failed requests, screenshots |
| `lc ui-audit <url> [--viewport 390x844] [--mobile] [--root sel] [--axe] [--wait <text\|ms>] [--steps check.json]` | UI MEASUREMENTS as text, no model: overlapping/covered controls, overflow, clipped or tiny text, small touch targets, low contrast, unnamed buttons, a11y-style tree, canvas scene hook (`window.__qa.scene()` returning `[{id,label,x,y,w,h,kind}]`), optional axe-core. Use this instead of "look at the screenshot" |
| `audit` step: `{"audit": {"name": "hud", "root": "#app", "axe": true, "max": {"overlap": 0, "small-target": 3}}}` | same audit inside an `lc browse` check; writes `audit-<name>.json/.txt` to the run folder; fails when a `max` is exceeded. `{"shot": "home", "baseline": true, "tolerance": 0.5}` compares to `<repo>/.lc/qa/baselines/home.png` |
| `lc vdiff <a.png> <b.png> [--out d.png]` / `--baseline <name> <png>` / `--accept <name> <png>` | pixel diff: % changed, up to 8 changed regions with boxes, before\|after crops (`<out>-r<n>.png`, x2); size changes reported |
| `lc crop <img> <x,y,w,h> [--scale 2] [--marks audit.json]` / `lc look <img> "<q>" --crop x,y,w,h [--marks a.json]` | zoomed crop; with marks every audit issue box is drawn with its number and a legend is printed. Vision only on small marked crops of regions the audit flagged |
| `browser_audit(root?, axe?)` (in `role: browsertest` tasks) | the audit as a tool inside the VM browser: ~60 issue lines + ~60 tree lines, JSON copied out next to the screenshots |
| `role: browsertest` task + `vm:` + `serve:` (+ `build:`, `with:`) | the local model drives a headless browser itself (click/type/drag/eval/screenshot) INSIDE an lc VM, on a build of the current working tree (+ staged task edits) made inside the VM (see below) |
| `lc vision on` + `lc look <img> "<q>"` / `look` steps | the local model answers YES/NO questions about screenshots (layout broken? element present?). ~0.9 GB VRAM, slows coding a little: turn on for a check pass, off afterwards |
| `lc changes --analyze` | per-change-group review incl. performance hotspots and test gaps (what is untested) |
| tester tasks (`role: tester`) | write unit tests, fixtures, fuzz harnesses, browser check JSON, mock specs |

Browser check format (JSON, written by tester tasks):
```
{ "name": "settings page", "url": "/settings", "viewport": "390x844", "mobile": true,
  "steps": [ {"waitForText": "Settings"}, {"click": "#save"}, {"expectText": "Saved"},
             {"expectEval": "document.querySelectorAll('.error').length === 0", "msg": "no error banners"},
             {"shot": "after-save"}, {"look": "Is the Save confirmation visible and nothing overlaps?"} ] }
```
Steps: goto, click (CSS selector), clickText, type [selector, text], press, waitFor, waitForText, expectText,
expectNoText, expectVisible, expectEval (expression runs in the page only), tap (`{"tap": {"x": 120, "y": 340}}` real CDP touch at viewport pixels, `"touch": false` = mouse click), wait (ms), shot, look (vision; `"soft": true`
records without failing). Run against a dev/preview server: `lc browse checks/ --url http://localhost:5173`.

### Exploratory browser testing BY THE LOCAL MODEL (always inside an lc VM; vm/README.md section 9)
One-time per VM: `lc vm create web1`, `lc vm browser-prep web1 --repo <project>` (browser kit + npm + that project's
node_modules keyed by its lockfile; re-run after `npm install` changes the lockfile). Per job: `lc vm start web1`,
`lc vm open web1 --agent <agent>`, then tasks like:
```
---
role: browsertest
vm: web1
build: build          # npm script run INSIDE the VM on the current working tree (omit to serve a prebuilt folder)
serve: dist           # folder to serve (build output, or a prebuilt folder)
with: .lc/s1/w1/03-fix-hud.md   # optional: overlay these tasks' STAGED (not yet applied) edits before building
viewport: 390x844     # optional
explore: on
---
Start a new game, open the Settings panel, change Graphics quality to Low, check the HUD still shows food and gold.
```
- LIVE mode (preferred for iterative UI work; hot reload, no build per task):
  `lc vm start web1`, `lc vm live start web1 --repo <project> [--script dev] [--port 5173]` runs the project's dev
  server INSIDE the VM on a copy of the working tree. Tasks with `live: on` (no `serve:`/`build:`) attach to it; each
  task first syncs the changed files (`lc vm live sync web1` does the same by hand) and the page hot-reloads. The VM
  is NOT reset after live tasks, so several live tasks may run in parallel on one VM (each gets its own browser).
  `with: <task.md>` also works in live mode (overlays staged edits, removed again when the task ends), but it changes
  what EVERY live task on that VM sees: use it only when no other live task runs there, or give each lead its own VM
  (`web1`, `web2`; each running VM needs ~4 GB RAM + 6 GB free reserve). `lc vm live status web1` shows the server's
  state and log tail; `lc vm live stop web1` resets the VM.
- Local changes need no build on the host: `build:` copies git's view of the working tree (tracked + untracked, not
  ignored; no secrets/.git/.lc/node_modules) into the VM and builds there offline. `with:` lets you test a worker's
  diff BEFORE `lc apply`: write the coder task, run it, then a browsertest with `with: <coder task>`; apply only if it
  passes. Build failures (compiler errors) are returned to the model as its first tool result.
- Model-written code is built and executed only inside the VM this way, never on the host.
- Tools: `browser_goto/click/click_xy/drag/wheel/type/press/wait/text/eval/screenshot/audit/console/viewport`; report
  `RESULT: PASS|FAIL|BLOCKED`. ~2.5 s per action; first action ~20 s (copy + build + start); the VM resets after each
  task (build, site and screenshots inside it are gone). Canvas games: screenshot + `click_xy`, `drag` to pan,
  `wheel` to zoom. Screenshots copied out to `<repo>/.lc/browser/<task>-<time>/` (delete when done). Vision
  (`lc vision on`) lets the model ask yes/no questions about its screenshots.
- Host dev servers are unreachable from the VM (no network). Stop the VM when the job is done (`lc vm stop web1`).

## Example: Windows kernel-level app (camera biometrics, hardware inventory, admin server)
Assumed parts: a kernel driver (KMDF), a user-mode service, a UI, an admin server API.

1. **User-mode unit tests** (most of the logic): policy rules, message parsing, retry/backoff, crypto wrappers (with
   official test vectors), inventory parsing, biometric pipeline stages. GoogleTest/Catch2 (C++), xUnit (C#) or
   `cargo test`. Tester tasks write them; run `lc sh --junit build/test-results.xml -- "ctest --output-junit ..."`.
   Isolate the OS behind interfaces (camera source, WMI/SetupAPI queries, HTTP client) so tests use fakes.
2. **Hardware inventory**: fixture files captured from several real machines (WMI/SMBIOS/TPM/PnP dumps) and golden
   outputs; edge cases (no TPM, two cameras, USB hot-plug, virtual hardware). Pure unit tests over the fixtures.
3. **Camera / biometrics**: never live faces in tests. A frame-source abstraction fed with recorded or synthetic
   clips; accuracy on a labelled, consented or synthetic set with fixed thresholds (FAR, FRR / EER) checked in CI;
   spoof/liveness cases (printed photo, screen replay); latency per frame; privacy tests (templates encrypted at rest,
   never logged: tests grep the logs). `lc look` is only for UI previews, not for biometric accuracy.
4. **Admin server communication**: contract tests against the OpenAPI spec with `lc mock` (enrolment, policy pull,
   telemetry), retry sequences (503, 503, 201), timeouts (`delayMs`), 4xx handling, offline queueing and idempotency,
   request bodies asserted from the mock log. TLS/mTLS (pinning, expired or wrong certificates) needs a local test CA
   and TLS endpoint (not built into `lc mock` yet). Fuzz the message parsers (libFuzzer/cargo-fuzz).
5. **Driver static analysis** (every change): MSVC Code Analysis with driver rules (SARIF), CodeQL with Microsoft's
   Windows driver query suite (required for WHCP/WHQL), Static Driver Verifier, InfVerif, ApiValidator. All report
   via `lc sarif`; tester/fixer tasks triage and fix findings.
6. **Driver runtime tests**: ONLY in a disposable Hyper-V VM with checkpoints (never on the host: a driver bug blue-
   screens the machine): test signing on, Driver Verifier (standard + I/O verification + low-resource simulation),
   IOCTL tests and fuzzing (sizes, malformed buffers, access checks from a low-privilege process), install/upgrade/
   uninstall with pnputil, reboot persistence, a soak run with pool/handle leak checks. Crash dumps:
   `lc sh --explain -- "cdb -z memory.dmp -c \"!analyze -v; q\""` gives a compact report and a local explanation.
7. **Security**: privilege boundaries (who may open the device, IOCTL access checks), service runs least-privileged,
   secrets scanning, dependency CVE scan, signing pipeline.
8. **UI**: if it has a web admin console, `lc browse` checks (+ `look`); native UI via its test framework
   (WinAppDriver/FlaUI) through `lc sh --junit`.

### Driver runtime tests in isolated VMs (`lc vm`; full guide: `vm/README.md`)
Who may do what:
- Lifecycle (status, create, start, stop, reset, destroy, open/close leases) is for {{HARNESS}} agents only, through the
  `lc vm` CLI. The local model never gets these tools.
- The local model tests INSIDE a VM only: a task with `role: vmtest` and `vm: <name>` gets `vm_exec`, `vm_copy_in`,
  `vm_read`, `vm_reset`, and only if a {{HARNESS}} agent leased that VM to the task's agent (`lc vm open <name> --agent X`).
  It reports RESULT / CASES / CRASHES / NOTES.
- Every Hyper-V action goes through the VM broker (scheduled task `lc-vmbroker`, account `lcvmsvc`); this user has no
  Hyper-V rights, so neither {{HARNESS}} nor lc can change a VM's isolation. The broker only touches VMs tagged
  `lc-managed` and logs every request (`lc vm broker-log`).

Every VM: no network adapter (files move over the Hyper-V host-guest channel), a differencing disk over a read-only
base image, fixed memory (4 GB), no GPU, no devices, no nested virtualisation, CPU capped at 20% of the host (3 vCPU at
80% on 12 logical CPUs), Secure Boot off (test-signed drivers), a `clean` checkpoint to reset to; isolation re-checked
after every lifecycle step and every 5 s while running. Limits live in the broker's admin-owned config.
Concurrency: a new VM is admitted only if all running lc VMs stay within 60% of the host CPU (3 VMs at once), host
load is under 85%, and free RAM covers the VM plus a 6 GB reserve (Qwen's server itself uses ~22 GB RAM). ALWAYS run
`lc vm status` first; `create`/`start` refuse with the reason when the budget does not allow.

Flow for a driver test ({{HARNESS}}):
1. `lc vm status` -> `lc vm create drv1` (or `start`) -> `lc vm open drv1 --agent lead-drivers`.
2. A `role: vmtest`, `vm: drv1` task (explore on so it can read the repo): "copy build/x64/Release/mydrv into the VM,
   install with pnputil, enable Driver Verifier standard checks for mydrv.sys, reboot, run tests/ioctl_tests.exe,
   report". `lc run` it like any wave (one background command).
3. Read the report; crash dumps can be fetched with `lc vm exec drv1 -- "..."` or analysed in the VM by a vmtest task.
4. `lc vm close drv1`, then `lc vm stop` / `lc vm destroy drv1` when finished. `lc vm reset drv1` returns it to clean.

Setup (broker installed and base built 2026-11-08), accounts, limits, every command, rebuilding the base and
troubleshooting: `{{LC_HOME}}/vm/README.md` (skill `test-vms`).
For building and static analysis on the host: Visual Studio 2022 Build Tools + WDK, CodeQL CLI with Microsoft's
Windows driver query pack, Debugging Tools for Windows.

## Other project types
- **Web app**: unit tests (vitest/jest), API contract tests with `lc mock`, `lc browse` checks per key screen at
  desktop and phone sizes, `look` for layout sanity on a release candidate.
- **Game / canvas app**: pure-logic sims (deterministic seeds), `lc browse` with `expectEval` against debug hooks
  (e.g. `window.__ch.snap()`), screenshots + `look` for "renders, HUD visible, nothing overlapping"; exploratory
  play-throughs as `role: browsertest` tasks in a VM (`build: build`, `with:` a coder task to test it before apply).
- **Backend service**: unit + contract tests, `lc mock` for third-party APIs, load test numbers via `lc sh`.
- **Library**: unit tests + property-based tests, API docs examples compiled as tests.
