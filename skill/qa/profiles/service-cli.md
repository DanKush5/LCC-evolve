# Profile: service, daemon, CLI or library

Dominant perspectives: correctness over the input domain, error handling, resource use over time, configuration,
upgrade/compatibility, and (for services) permissions and network exposure.

| Section | Cards / tools |
|---|---|
| Contract | tester tasks: property-style tests (invariants over generated inputs: round-trips, idempotence, ordering, no crash on any input) |
| Errors | tester tasks per error path; log-triage on outputs; sense-check on error messages (clear cause + next step) |
| Config | insecure-defaults (hunter) on config loading; charters for missing/invalid/old config files |
| Resources | long-run charter (memory/handles/file descriptors over N operations), measured by leads via `lc sh` |
| Exposure | permission-audit for installed files/service; listeners bound only where intended |
| Compatibility | run the suite on supported runtime/OS versions in VMs |

Oracles: documented behaviour (README/--help) matches actual; exit codes and messages are consistent; no unbounded
growth; same input = same output.
