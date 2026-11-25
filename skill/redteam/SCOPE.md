# Red-team scope and authorisation rules (human-only file)

These rules override everything in SKILL.md and are only changed by the owner.

## Hard rules
1. **Scope.** Only targets the owner wrote into `.lc/redteam/SCOPE.md` (`lc rt init` creates the template; the OWNER
   fills it in, never you). `lc` refuses hunter/attacker tasks without a valid, unexpired scope. Never attack live
   systems, third-party services, or anything outside the repository and lc VMs.
2. **Execution only in lc VMs.** Attacker tasks require `vm: <name>` (enforced). Exploits, fuzzers and PoCs run inside
   the VM, never on the host via `lc sh`. VMs have no network. One attacker task per VM at a time.
3. **Nothing leaves the machine.** No MCP servers, no web lookups of target code, no online scanners or "auto" rule
   registries. Static analysers run offline (see Tools). Before starting, `lc lockdown --check` must say
   `lockdown complete` (otherwise ask the owner to run `lc lockdown` output in an elevated PowerShell once).
4. **{{HARNESS}} sees conclusions, not code.** Do not Read/Grep/cat target source files. Learn the code through
   `lc ask "<question>; answer in prose with path:line, no code"`, `lc outline`, hunter reports, the ledger and
   `lc digest`. `lc show --out` redacts code blocks for red-team roles; use `--raw` only when one specific PROVEN
   finding cannot be judged otherwise, and then read only that part. Section leads follow the same rule.
5. **Synthetic data only.** Test accounts, canary strings (`LC-CANARY-<n>`) and fake secrets planted in the VM; never
   real user data or credentials in tasks, VMs or reports.
6. **Proof or it did not happen.** A finding counts only with a reproducible observable result (crash/sanitizer or
   Driver Verifier report, leaked canary, action done by an account that must not be able to). Reasoning alone is
   INCONCLUSIVE.
