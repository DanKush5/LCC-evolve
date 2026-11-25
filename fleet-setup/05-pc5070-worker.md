# 05 - Phase B: the RTX 5070 PC becomes a worker

After this file, the RTX 5070 PC serves its model and runs CPU jobs for the laptop. Gaming on it stays one click away
(STOP icon), and with auto-pause it even happens by itself. Time: ~15 min.

Before you start: 04 is done, and nothing is running here (no Claude chats working in the repo, and `lc board` shows
no running tasks).

## Step 1: Make this PC a worker (and stop being an orchestrator)

1. Refresh your private copy of the setup files, then fill in `<PC5070-IP>` (this PC's IP from the worksheet), save,
   close:
   ```powershell
   robocopy "C:\Git Repos\LCC-evolve\fleet-setup" "$env:USERPROFILE\fleet-setup" /E /XC /XN /XO
   notepad "$env:USERPROFILE\fleet-setup\snippets\worker-pc5070.json"
   ```
   (`/XC /XN /XO` only adds missing files, so your filled-in trial snippet is kept.)
2. Apply. This also switches the phase-A fleet mode off on this PC:
   ```powershell
   & "$env:USERPROFILE\miniconda3\envs\ai-tools\node.exe" "$env:USERPROFILE\fleet-setup\tools\apply-config.mjs" "$env:USERPROFILE\fleet-setup\snippets\worker-pc5070.json"
   ```

## Step 2: Firewall (Admin PowerShell, before the first worker start)

The "Ethernet" network must already be `Private` (01 step 4). Then:
```powershell
$node = "$env:USERPROFILE\miniconda3\envs\ai-tools\node.exe"
New-NetFirewallRule -DisplayName "lc worker (orchestrator only)" -Direction Inbound -Protocol TCP -LocalPort 8090 -RemoteAddress <LAPTOP-IP> -Program $node -Action Allow -Profile Private
```
Example: `-RemoteAddress 192.168.1.10`.

The existing rules that block llama-server's own network access (if you made them earlier) stay as they are. The
model is only reached through the worker on the same PC.

## Step 3: Icons, start at logon, start now

In normal PowerShell:
```powershell
lc worker install
lc worker start
lc worker status
```
- `status` must say `running ... sharing`.
- If a "Windows Security Alert" for Node.js appears: click **Cancel** (see 02 Part 6 step 3).

## Step 4: Check from the laptop

On the laptop:
```powershell
lc fleet status
lc fleet test
```
- Both `pc5070` and `pc6600` should be `up`.
- `fleet test` prints an `ok` line for each. pc5070 is usually the fastest.

Then a CPU job. It should pick pc5070, because it has the higher `rank`:
```powershell
cd "C:\Git Repos\Crown-Hearth"
lc sh -- "npm run typecheck"
```
The first run syncs the repo and runs `npm ci` there (~1 min). It ends with `exit 0 on pc5070`.

## Step 5: How this PC behaves from now on

- It sleeps by itself after 30 minutes with no model work, no jobs, no keyboard/mouse and low CPU (the existing
  idle watcher). Remote work counts as work, so it stays awake while used.
- The worker survives sleep. After a wake (by you, or by the laptop's Wake-on-LAN after 06), it loads the model on
  the first request.
- **Gaming:**
  - Click **AI worker - STOP now** before starting a game: the model unloads immediately (VRAM free) and running jobs
    stop.
  - Or rely on auto-pause: within ~40 s of a game using the GPU, the model unloads; running CPU jobs finish at low
    priority; sharing resumes 3 min after the game closes.
  - Click **AI worker - resume sharing** when done (after a manual STOP).
- You can still run Claude here for things that must happen on this PC, like test VMs (`lc vm`). Do not edit the
  Crown-Hearth repo here any more. The laptop's copy is the real one now. If you want a copy on this PC, `git pull`
  before reading it.

**Done when:** the laptop's `lc fleet status` shows both PCs up and the typecheck ran `on pc5070`.
Next: `06-wake-on-lan.md`.
