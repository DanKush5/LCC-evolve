# First run, calibration, and one-step install / fleet enrollment

Addendum to `GUI-UI-SUGGESTIONS.md` (2026-11-28). It replaces that file's item 6 (first-run) and adds install and fleet-join design.

Owner decisions:
- Shipped defaults stay **conservative**.
- The **first launch of the GUI must ask the important questions**.
- **Calibration should push the machine hard** and tune everything it can.
- **Installing on a new machine and building a fleet must take minutes, not manual labour.**
- The **orchestrator needs no local model**.
- Workers join through a **signed download link/file**.

Where the repo is today:
- `fleet-setup/` is a 7-file manual guide (network, per-PC steps, Wake-on-LAN).
- `setup.ps1` and `setup/*.ps1` install the pieces.
- `lc fleet`, `lc worker` and `bin/gui-fleet.mjs` exist.
- `makeKey` only creates a shared key file (`secrets/fleet-key.txt`) that the user copies to each worker by hand.
- `lc calibrate` has `--quick` and `--sweep` (`bin/calibrate.mjs`).

---

## 1. First-run wizard

It opens automatically the first time the GUI runs on a machine (`setupDone` unset in `user.json`) and can be re-run from a "Setup" button. Every step has a recommended answer pre-selected and a one-line "why", and can be skipped.

1. **Role of this PC.** This decides everything below.
   - **Single PC**: everything local (default).
   - **Fleet orchestrator**: runs the coding agents and hands work to worker PCs. It needs **no local model, no llama.cpp and no model download** (section 3).
   - **Fleet worker**: serves a model and CPU jobs to an orchestrator. The main path is "I have a join link/file" (section 4).
2. **Hardware check.** Detect GPU, VRAM, RAM, CPU cores and disk space, and show them. Warn about a missing GPU driver, low disk, power plan or sleep settings, missing Hyper-V (for VMs), and Wake-on-LAN off in BIOS or NIC.
3. **Model** (Single and Worker only). Recommend by VRAM (Ornith-1.5-9B default). Show size, download and progress. Skip this step for an orchestrator.
4. **Network and safety.** Which interface/IP to listen on. Whether a firewall rule is needed (shown as an admin command, section 5). Whether this PC may be woken or may sleep. Quiet hours.
5. **Calibration.** "Tune this PC now (about 20-40 min, uses nearly all GPU/RAM/CPU, don't use the PC meanwhile)" or "Later". Show a "last calibrated: never" chip until done.
6. **Things a first-time user should know**, as a short checklist with toggles:
   - where files and state live;
   - the idle watcher, which stops the model after 30 min idle and may sleep the PC (ask whether sleeping is allowed);
   - `lc` on PATH;
   - update channel;
   - what stays on the machine;
   - how to undo (rollback model, `lc stop`);
   - where logs are.
7. **Summary screen.** List what will be installed or changed, then **Apply**. Nothing changes on disk before this.

---

## 2. Calibration that pushes the machine

After calibration the PC should run near its safe maximum. The conservative shipped defaults only cover the time before calibration.

- **Aggressive by design.** The sweep approaches the limits of VRAM, RAM and CPU (target about 90-95 % of free VRAM at the winning point). It backs off one step below the first failure: OOM, swap storm, timeout or thermal throttle. Show a live graph of VRAM, RAM, CPU and GPU temperature.
- **What it tunes.** Each becomes a calibrated value that can be pinned (item 5 of the main file).
  - parallel slots
  - context length per slot
  - batch and ubatch size
  - flash attention on/off
  - KV-cache type (f16, q8_0, q4_0: quality versus room)
  - prompt-cache size and reuse
  - thread count
  - GPU layers (`ngl`)
  - max VRAM %
  - concurrent tasks / `maxRuns`
  - compaction thresholds
  - **the VM profile**: VM count, CPU share and memory per VM, and whether VMs fit next to the model
- **Measure real throughput, not just fit.** Report prefill and generation tokens/s, and aggregate throughput versus slot count. Pick the best total throughput within quality rules: a floor on generation speed and a minimum context.
- **Safety rails.**
  - Explicit consent before starting ("this will use almost all resources").
  - Refuse on battery. If the model server is running, offer "stop it for me" (the current preflight only refuses).
  - A hard time limit.
  - A watchdog that aborts and restores the previous settings if the PC stops responding or a trial crashes.
  - Back up `user.json` first, and write results per stage with rollback.
- **Resume and repeat.** An interrupted run resumes from the last finished stage. Suggest a re-run when the GPU, driver, RAM or model changes.
- **Report.** A before/after table (setting, default, calibrated, why), a headroom gauge, and an "undo calibration" button.
- **Fleet.** Each worker calibrates itself and reports its capacity. The orchestrator shows each machine's calibrated slots and speed on the Fleet page. An orchestrator has no model to calibrate, but may calibrate CPU and VM capacity if it runs VMs.

---

## 3. Orchestrator-only install (no local model)

- A new install **profile** `orchestrator` installs only what an orchestrator needs:
  - Node, the `lc` CLI, the GUI, skills and rulebooks;
  - the fleet client and the Wake-on-LAN sender;
  - Claude Code integration and git.
- It must **not** download llama.cpp, model weights or GPU runtimes.
- In this profile the GUI hides `server.*`, VRAM, slots and model calibration, or greys them with the reason "this PC has no local model (orchestrator)".
- The **fleet manager** page shows:
  - each machine, its calibrated capacity and its state (up, asleep, paused, busy);
  - wake and pause buttons;
  - an **Add worker** button (section 4).
- Profiles are `single` (everything), `orchestrator` (no model) and `worker` (model plus worker service, no Claude Code needed). Choose with `setup.ps1 -Profile <name>` or from the wizard. Switching later installs only the missing pieces.

---

## 4. Adding workers: signed join link / file

Goal: click **Add worker** on the orchestrator, send the worker one link or small file, and the worker joins by itself.

### Orchestrator side

1. "Add worker" creates a **join package**: a small signed file such as `lc-join-gpu-pc.lcjoin`. It can also be shown as a short link or QR code if it is reachable on the LAN. It contains:
   - the orchestrator's address(es) (IP and hostname) and port;
   - the fleet id;
   - a **one-time enrollment token** with an expiry (e.g. 24 h, single use);
   - the **orchestrator's public key / fingerprint**;
   - the machine name to assign;
   - the **install profile** and component versions with **SHA-256 hashes**;
   - the signature over all of it.
2. The orchestrator hosts only the tiny bootstrap and the enrollment endpoint. The worker downloads every component directly from its source and verifies the hash listed in the package (section 7).
3. Optional "pre-register by MAC" sets up Wake-on-LAN before the worker is ever online.

### Worker side (one command)

```
powershell -ExecutionPolicy Bypass -File lc-join.ps1 lc-join-gpu-pc.lcjoin
```

The GUI shows this one-liner with a copy button. The script:

1. **Verifies the signature and fingerprint.** It refuses anything tampered with or expired. It never runs an unsigned join file.
2. Checks prerequisites and installs what is missing (Node, git, VC++ runtime, GPU driver check, Hyper-V if VMs are wanted). It downloads components and **verifies each hash**.
3. Runs the `worker` profile install, creates the credentials from the token (no manual key copy), and starts the worker service.
4. **Calls the orchestrator to enroll**, sending a hardware summary, MAC addresses and IP. The orchestrator adds the machine to the fleet (name, host, port, MAC) with no typing and burns the token.
5. Enables Wake-on-LAN where it can (NIC power-management settings). BIOS toggles cannot be automated, so it shows the exact steps. It also reports sleep and idle settings.
6. Offers to run calibration right away and sends the results to the orchestrator.
7. Prints a final summary. The orchestrator's Fleet page shows the new machine "online" live.

### Security

- The token is single-use and expires.
- The file holds no long-lived secret that would matter after enrollment. Do not put the shared fleet key itself in it.
- Traffic stays on the LAN, with a pinned fingerprint (TLS) or signed requests.
- The orchestrator lists pending enrollments and the user clicks **Approve** before the machine becomes active.
- **Revoke** removes a worker and its key.

### What this replaces

The `fleet-setup/` guide becomes the fallback and troubleshooting reference. Per-PC IP worksheets, hand-copied key files and per-machine config edits go away.

---

## 5. Steps that need admin rights

Some actions need an elevated shell: firewall rules, Hyper-V, NIC Wake-on-LAN settings, power plan, services, the VM broker. Never fail silently and never send the user to dig through docs.

- Detect whether a step needs elevation. If it does, the GUI shows a card, "This needs administrator rights", with:
  - the **exact command(s)** in a copy box;
  - a one-sentence reason for each;
  - the instruction "Open an admin terminal, paste, then press **Check again**".
- Group all elevated actions of one install into **one script** (`lc-admin-setup.ps1`), shown in full before it runs, so the user elevates once.
- "Check again" re-tests each prerequisite and ticks it green. The rest of the wizard can continue, with skipped items marked "pending admin".
- Where possible offer a `Start-Process -Verb RunAs` button, but always keep the copy-paste fallback.

---

## 6. Suggested order of work

1. Install profiles (`single`, `orchestrator`, `worker`) and hiding model settings for the orchestrator (3).
2. Join package: signing, enrollment endpoint, `lc-join.ps1`, approve/revoke UI (4).
3. First-run wizard and admin-command cards (1, 5).
4. Aggressive calibration with rollback and report (2).
5. Then the main file's list: defaults, `appliesTo`, pin/lock, descriptions, layout.

## 7. Decisions (owner, 2026-11-28)

- **Downloads go direct to the worker.** The orchestrator may hold little or nothing locally. The join file lists, for each component (installer, `lc` bundle, llama.cpp runtime, model weights), the source URL, the exact version and the SHA-256 hash. The worker fetches each from its source and verifies the hash. The orchestrator only hosts the tiny bootstrap and the enrollment endpoint.
- **Self-signed per-orchestrator key.** It is generated at first run and its fingerprint is embedded in every join file. The join file also embeds how to reach the orchestrator: all known IPs and the hostname, the port, a fallback order, and the fleet id. The worker pins the fingerprint, so it only talks to that orchestrator. If the orchestrator's address changes, the worker can refresh the address list through the pinned key. No cross-machine trust list.
- **Enrollment always needs approval, with identifying details.** There is no auto-approve.

### Enrollment request: what the approver sees

The worker sends this with its token, and the orchestrator shows it in a **Pending enrollments** list on the Fleet page:

- computer name, Windows user and OS version
- LAN IP(s), MAC address(es), the IP the request actually came from, and whether it matches the reported IP
- approximate location: hostname and network (SSID or subnet), plus a public-IP country/city lookup only if the user opts in
- hardware: CPU model and cores, RAM, GPU model and VRAM, disk free, whether Hyper-V and Wake-on-LAN are available
- the requested role and profile, the token's label (e.g. "gpu-pc") and when it was created
- a short **verification code** (e.g. 6 digits) shown on both the worker's screen and the approval dialog, so the user confirms the request comes from the PC they are standing at
- warnings: name or MAC already in the fleet, request from an unexpected subnet, token near expiry

Buttons: **Approve** (can edit the machine name and allowed capacity), **Reject**, **Reject and block this MAC**. Until approved, the worker gets no credentials and does no work. All decisions are logged with time and approver. Pending requests expire (e.g. after 1 h), and the one-time token is burned on first use whether or not it is approved.
