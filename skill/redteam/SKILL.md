---
name: redteam
description: Authorised, in-depth red teaming of an app or codebase the owner controls, using the local model as many cheap hunters and attackers while {{HARNESS}} designs the threat model, invents and chains attack ideas, and verifies findings, seeing as little source code as possible. Builds on the local-coder skill and the `lc` CLI (hunter/attacker roles, hypothesis ledger, isolated lc VMs). Use when the user asks to red team, pentest, attack, or security-test their own app or code in depth. Not for routine unit tests of known holes (use local-coder testing) and never for systems the owner does not control.
---

# Red team with the local model

Read the local-coder skill first; every rule there still applies (claims, `--agent`, never poll, patience, cleanup).
This skill changes the division of labour: in normal coding {{HARNESS}} decides and the local model types. Here {{HARNESS}}
INVENTS (threat model, attack ideas, chains, judgement) and the local model EXPLORES AND TRIES (many cheap, diverse
attempts, each proving or disproving one idea in an isolated VM).

## Hard rules
Read SCOPE.md in this folder first; it overrides everything here.

## Roles
| Who | Does |
|---|---|
| main {{HARNESS}} session (architect, high effort) | threat model, hypothesis generation, choosing what to try, chaining, final severity |
| {{LEAD}} sub-agent (verifier / deep-diver) | adversarial check of each PROVEN finding; hand investigation of one promising INCONCLUSIVE point (may read just that code) |
| `role: hunter` (local) | breadth over code: suspicious points `[S#][sev] path:line … attack idea … prove`, no exploits |
| `role: attacker` (local, in a leased VM) | one hypothesis, several attempts, VERDICT PROVEN/DISPROVEN/INCONCLUSIVE + evidence + repro in words |
| `role: tester` / `fixer` (local) | harnesses, fuzz targets, regression tests, fixes (normal edit flow with reviews) |
| `role: vmtest` (local, in VM) | set up the target in a VM (install, accounts, canaries) before attackers run |

## Process (one job = one name, e.g. `auth`, `driver-ioctl`)
0. **Preflight**: `lc rt scope`, `lc lockdown --check`, `lc vm status`, `lc load`, `lc board`. Record BASE ref.
1. **Recon** (cheap): `lc outline` of entry files, 3-6 `lc ask` questions (entry points, auth model, parsers,
   privileged code, data stores, update/IPC channels). A `scout` task can map the attack surface in prose.
2. **Threat model** (you, high effort): assets, attacker profiles (anonymous, low-privilege user, malicious
   file/peer, local admin vs kernel), trust boundaries, invariants that must never break ("user A never reads B's
   data", "an IOCTL from a non-admin never writes kernel memory"). Write `.lc/redteam/<job>/THREAT-MODEL.md` in prose.
3. **Breadth wave**: hunter tasks per area, explore on. Give each area TWO hunters with different lenses (one by bug
   class, one by attacker goal), so they do not find the same things. Up to 16 run at once.
4. **Hypotheses**: merge hunter points with your own ideas into the ledger: `lc rt add <job> "<idea>" ...`.
   Aim for variety, not count: use the lenses below and at least a few ideas that need two steps.
5. **Prove wave**: one attacker task per hypothesis (`job:` + `hyp:` front matter, the ledger records verdicts
   automatically). High-value ideas get 2-3 attackers with different angles in the brief. Throughput is the number
   of VMs (budget 3); queue the rest. Prepare each VM once: a `vmtest` task installs the target, test accounts and
   canaries, then you run `lc vm snapshot <name>` so every later reset (`vm_reset`, `lc vm reset`) returns to the
   prepared state. Attackers reset only after a crash or when the brief says so.
6. **Triage**: `lc rt ledger <job>`. PROVEN -> a {{LEAD}} verifier tries to show it is false, and an independent
   attacker reproduces it from the REPRO words on a freshly reset VM; only then it is confirmed. Promising
   INCONCLUSIVE -> one {{LEAD}} deep-dive, or a sharper re-try.
7. **Depth rounds**: chains (combine confirmed and low findings toward a bigger goal), variants (hunter: "find other
   places with the same root cause as H3"), attackers' NEXT IDEAS into the ledger. Repeat 5-7 until a round finds
   nothing new or the budget ends. Stop early on a critical finding and tell the owner.
8. **Fixes** (only if the owner asks): fixer tasks with the normal review flow; then re-run the attacker REPRO,
   which must become DISPROVEN, and a tester adds a regression test.
9. **Report** `.lc/redteam/<job>/REPORT.md`: confirmed findings (severity, impact, repro in words, root cause
   path:line, fix), what was tried and disproven, areas NOT covered. No exploit code in the report.
10. **Cleanup**: `lc vm close`, `lc vm stop`/`destroy`, `lc release --all --agent <name>`, delete scratch files.

## Creativity: how to get ideas the obvious scan misses
- Assume the obvious is fixed; ask what the developer believed and how to violate that belief.
- Lenses (rotate them across hunters and hypotheses): STRIDE per boundary; attacker goals (read others' data, act
  as someone else, persist, escalate, crash, exhaust); bug classes (injection, traversal, deserialisation, integer
  and size, memory lifetime, races/TOCTOU, replay, crypto misuse, unsafe defaults, secrets in logs); business logic
  and state machines (skip a step, repeat a step, do it twice concurrently, undo/redo, negative or huge values);
  trust in the client or in local files (saves, configs, caches, update packages); error and recovery paths.
- Ask each attacker for NEXT IDEAS; read them as the raw material for the next round.
- Hunters run at temperature 0.7 and attackers at 0.6 on purpose (variety). Two different framings of the same idea
  beat one long task.

## Tools
- Static analysis offline: Semgrep with local rule files and `--metrics=off` (never `--config auto`, it needs the
  registry), CodeQL with query packs downloaded once. Add their executables to `lockdown.extraPrograms` in
  `local-coder/config.json` and re-run `lc lockdown`. Run via `lc sh --sarif <file> -- "<cmd>"` and give the SARIF to
  hunter tasks for triage; you read only the `lc sarif` summary.
- Fuzzing and sanitizers inside the VM (libFuzzer/AFL++/WinAFL, ASan builds, Driver Verifier); tester tasks write
  fuzz targets, attacker tasks run them.
- Web targets: run the app and its tools inside the VM. VM-to-VM attacks on networked services need the private lc
  VM switch (not set up yet; until then target and attack tools share one VM).

## Task templates
```
---
role: hunter
explore: on
---
Area: <folder/files>. Threat model excerpt: <assets, boundary, invariant>. Lens: <bug class or attacker goal>.
Already in the ledger (do not repeat): <H ids + one-line ideas>.
```
```
---
role: attacker
vm: rt1
job: auth
hyp: H4
explore: on
---
Hypothesis H4: <idea>. Target: <what is installed in the VM, where, accounts and canaries available>.
Success condition: <observable proof>. Angle: <the specific approach for this attacker>. Do not reset the VM unless it crashes.
```
