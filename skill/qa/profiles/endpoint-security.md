# Profile: endpoint / kernel-level security software (e.g. Windows biometric app: driver + service + UI + admin server)

Dominant perspectives: attacker with a normal account, privacy of sensitive data, permissions, reliability under
fault (a driver crash is a blue screen), update integrity. UI matters less, but the enrollment/sign-in flow must be
tested for fail-open behaviour. Attack work is done under the `redteam` skill (scope file, VMs, conclusions only);
this profile covers the QA side and hands proven-attack work to it.

Everything runs in lc VMs (no network, checkpoint reset). Never on the host. Synthetic users and canaries only.

## Sections (typical split)
| Section | Main cards / tools | Notes |
|---|---|---|
| Data leaks (biometric templates, frames, keys) | leak-paths (hunter) -> canary-sweep (qa) on VM sweep output | sweep: files, %TEMP%, logs, event logs, ETW, crash/memory dumps, pagefile (via dump), registry, pipes, clipboard; memory AFTER the operation |
| Permissions | permission-audit on AccessChk / icacls / `sc sdshow` / `Get-Acl` output from the VM | files, install dir, services, drivers, device objects, pipes, registry, scheduled tasks |
| Insecure defaults & fail-open | insecure-defaults (hunter) -> fp-check-lite on each [S#] -> attacker tasks (redteam) | include "sensor unplugged", "service stopped", "policy file missing", "time skew" |
| Driver robustness | Driver Verifier on, IOCTL fuzzing in VM (tools such as ioctlhammer BSD-3 / kAFL MIT, run by leads), log-triage on results | crash = blocker; reported via redteam ledger |
| Updates & install | permission-audit on installed files; update with bad signature / downgrade / interrupted update charters | never-rule: unsigned code never runs |
| Flows (enroll, verify, fallback PIN, admin) | explore-ui or vmtest charters; sense-check on messages | fail-open on any error = blocker |
| Code-level | hunter cards per module; fp-check-lite triage; zeroize-style wipe checks (leak-paths step 4) | {{HARNESS}} sees conclusions, not code |

## Canary protocol (leaks)
1. vmtest task enrolls synthetic users whose templates/IDs contain unique markers `LC-CANARY-<n>` (and known byte
   patterns for binary data; also their hex and UTF-16 forms).
2. Run the operations (enroll, verify, fail, cancel, crash mid-way, update).
3. Sweep in the VM: string search over files/registry/event logs, ETW capture, process and kernel dumps taken AFTER
   each operation; record hits with time and place.
4. canary-sweep card judges each hit against PRODUCT.md's "where sensitive data may live".
5. A LEAK finding is verified fixed only when the same sweep shows no hit there.

## Never-rules to put into PRODUCT.md (adapt)
Plain biometric data never on disk, in logs, dumps or the registry; never readable by non-SYSTEM accounts; buffers
wiped after use; any error in verification denies access; only signed code loads; a normal user cannot stop/modify the
service or driver or talk to admin-only IOCTLs.

## Tools (offline, in VM)
Sysinternals AccessChk/ProcMon/Strings, `icacls`, `sc`, `Get-Acl`, Driver Verifier, WinDbg (`!analyze -v` output ->
log-triage), ETW (`wpr`/`logman`), Application Verifier, static analysis with SARIF output (`lc sarif`). CodeQL CLI is
free only for open-source/research code: do not use it on commercial code without a GitHub Advanced Security licence.
See `TESTING-PLAYBOOK.md` (Windows kernel example) and `vm/README.md`.
