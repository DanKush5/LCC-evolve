# Fleet setup: start here

Goal: three PCs share the local-coder (`lc`) work.

| PC | Role | What it does |
|---|---|---|
| **MSI GL62M 7RD laptop** | orchestrator (final setup) | runs Claude Code, holds the repo, never sleeps, wakes the desktops when work waits |
| **RTX 5070 PC** (ASRock B850M Pro RS, Ryzen 5 9600X) | worker | serves the model (fast GPU), runs CPU-heavy tests and sims (best CPU) |
| **RX 6600 PC** | worker | serves a second copy of the model, runs CPU jobs |

On each desktop you can click **AI worker - STOP now** at any moment (e.g. to game). Work moves to the other PC, and
nothing is lost except the one answer that was being written, which is redone elsewhere.

The full design and the security notes are in `%USERPROFILE%\local-coder\FLEET.md` on the RTX 5070 PC.

## The order to do things

There are two phases. Phase A needs no laptop and is easy to undo, so it shows whether the RX 6600 is worth it before
you move anything.

**Phase A: trial (about 1-2 hours)**
1. `01-network.md`: fixed IPs, cables, network set to Private. Fill in the worksheet below.
2. `02-pc6600-worker.md`: install everything on the RX 6600 PC and make it a worker.
3. `03-trial-pc5070-orchestrator.md`: the RTX 5070 PC stays your main PC and borrows the RX 6600.
4. `06-wake-on-lan.md`: the RX 6600 part (optional for the trial).

**Phase B: move to the laptop (about 2-3 hours, plus hardware upgrades if you do them)**
5. `04-laptop-orchestrator.md`: install and move Claude, the repo and lc state to the laptop.
6. `05-pc5070-worker.md`: turn the RTX 5070 PC into a worker.
7. `06-wake-on-lan.md`: the RTX 5070 part.
8. `07-daily-use-and-troubleshooting.md`: the final checks, then daily use.

## Worksheet (fill in as you go; keep it on paper or in a private note, NOT in this repo)

| Item | Value | Where it comes from |
|---|---|---|
| Laptop IP | `192.168.___.___` | 01-network.md step 3 |
| RTX 5070 PC IP | `192.168.___.___` | 01-network.md step 3 |
| RX 6600 PC IP | `192.168.___.___` | 01-network.md step 3 |
| RTX 5070 PC Ethernet MAC | `__-__-__-__-__-__` | 01-network.md step 2 |
| RX 6600 PC Ethernet MAC | `__-__-__-__-__-__` | 01-network.md step 2 |
| RX 6600 PC physical CPU cores | `__` | 02-pc6600-worker.md step 6.2 |

## Things you need

- A **USB stick of at least 16 GB**, formatted **exFAT or NTFS**. FAT32 cannot hold the 5.7 GB model file. To check:
  right-click the stick in Explorer -> Properties -> "File system".
- An **Ethernet cable** for each desktop (the laptop may stay on Wi-Fi).
- Admin rights on each PC (for the firewall and network-adapter steps).

## Conventions in these files

- "**PowerShell**" means: Start menu -> type `powershell` -> Enter.
- "**Admin PowerShell**" means: Start menu -> type `powershell` -> right-click "Windows PowerShell" -> "Run as
  administrator" -> Yes.
- Commands are typed or pasted exactly as shown, one block at a time. `%USERPROFILE%` / `$env:USERPROFILE` is your user
  folder (e.g. `C:\Users\<you>`).
- The `snippets\` folder holds ready-made settings. Each PC works on its own copy of this folder in
  `%USERPROFILE%\fleet-setup` (outside the repo, so your IPs and MACs never get committed). There you fill in the
  `<...>` placeholders with Notepad, then apply them with `tools\apply-config.mjs`. It makes a backup and refuses to run while a placeholder is left, so you never edit
  `config.json` by hand.
- Never put the fleet key file (`secrets\fleet-key.txt`), IPs or MAC addresses into this repo or a chat.
