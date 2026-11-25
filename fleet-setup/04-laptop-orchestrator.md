# 04 - Phase B: the MSI laptop becomes the orchestrator

The laptop runs Claude Code and holds the repo. It never sleeps, and it runs no model. Model work and CPU jobs go
to the desktops. Time: ~1.5-2 h, plus any hardware upgrade.

Before you start:
- phase A works (03);
- **finish or stop all running Claude work and lc waves on the RTX 5070 PC.** After this file, the laptop's copy of
  the repo is the one you work in.

## Part 1 (recommended): Hardware check on the laptop

In **PowerShell** on the laptop:
```powershell
Get-PhysicalDisk | Format-Table FriendlyName, MediaType, @{n='GB';e={[int]($_.Size/1GB)}}
Get-CimInstance Win32_PhysicalMemory | Format-Table BankLabel, @{n='GB';e={$_.Capacity/1GB}}, Speed
```
- **Disk:**
  - If Windows (C:) is on a disk with `MediaType` = `HDD`, everything will be slow.
  - The GL62M 7RD has an M.2 slot (SATA): an M.2 2280 **SATA** SSD (not NVMe) plus a fresh Windows install or a
    clone is the single biggest improvement. Check the MSI support page for the GL62M 7RD to confirm the slot type
    before buying.
  - If C: is already an SSD, skip this.
- **RAM:**
  - If you see one 8 GB module, buy one more **8 GB DDR4-2400 SO-DIMM (260-pin)**. Ideally use the same speed as
    shown.
  - Fitting it means opening the bottom cover: power off, unplug, remove the screws. One may be under a warranty
    sticker; if the laptop is still under warranty, have a shop do it.
  - 8 GB works, but Claude with several leads will be tight.
- **Battery:** the laptop will be plugged in all the time. Install **MSI Center** or **Dragon Center** from MSI's
  support page for the GL62M 7RD, then Battery Master -> **"Best for Battery"** (stops charging at ~60%). If neither
  offers it on this model, skip this.

## Part 2: Laptop power settings (never sleep on charger)

In **Admin PowerShell** on the laptop:
```powershell
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change monitor-timeout-ac 10
powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
powercfg /setactive SCHEME_CURRENT
```
This means: on the charger the laptop never sleeps or hibernates, the screen turns off after 10 min, and closing the
lid does nothing. On battery nothing changes.

## Part 3: Install software on the laptop

1. **Git for Windows:** https://git-scm.com/download/win -> "64-bit Git for Windows Setup" -> run it, defaults
   everywhere. Claude Code on Windows needs it.
2. **Node.js:** https://nodejs.org/en/download -> the same major version as the other PCs (e.g. 26.x), Windows x64
   .msi -> defaults.
3. Open a **new** PowerShell and check:
   ```powershell
   git --version
   node --version
   ```
4. **Claude Code:** in PowerShell:
   ```powershell
   irm https://claude.ai/install.ps1 | iex
   ```
   Close and reopen PowerShell, run `claude`, and log in with your account in the browser window that opens. Then
   type `/exit`.
5. Configure git with your name and e-mail (same as on the RTX 5070 PC; see `git config --global --list` there):
   ```powershell
   git config --global user.name "<your name>"
   git config --global user.email "<your e-mail>"
   ```
6. (Optional) **Tailscale**, see 01 step 5.

## Part 4: On the RTX 5070 PC, put your work on the USB stick

In **PowerShell** on the RTX 5070 PC (`E:` = the USB stick):
1. Make sure everything in the repo is committed and pushed:
   ```powershell
   cd "C:\Git Repos\Crown-Hearth"
   git status
   git push
   git remote get-url origin
   ```
   - `git status` should show nothing to commit. If it shows changes, commit them first, or ask Claude to.
   - Write down the URL that `get-url` prints.
2. Copy lc and its key (no models: the laptop runs none):
   ```powershell
   robocopy "$env:USERPROFILE\local-coder" E:\lc-transfer\local-coder /E /XD models runtime state logs chats archive .lc fleet-ws /XF api-key.txt *.bak-*
   ```
3. Copy lc's memory for every repo. These folders are not in git. This copies `.lc` and `.lcmem` from each repo
   under `C:\Git Repos` that has them:
   ```powershell
   Get-ChildItem "C:\Git Repos" -Directory | ForEach-Object {
     foreach ($d in '.lc', '.lcmem') {
       if (Test-Path "$($_.FullName)\$d") { robocopy "$($_.FullName)\$d" "E:\lc-transfer\repo-lc\$($_.Name)\$d" /E /NFL /NDL }
     }
   }
   ```
4. Copy your Claude Code rules, settings, agents and memory for all projects. The laptop becomes the only PC that
   runs Claude Code, so it gets all of it; the desktops need none of it.
   ```powershell
   robocopy "$env:USERPROFILE\.claude" E:\lc-transfer\claude CLAUDE.md settings.json
   robocopy "$env:USERPROFILE\.claude\agents" E:\lc-transfer\claude\agents /E
   Get-ChildItem "$env:USERPROFILE\.claude\projects" -Directory | Where-Object {
     (Test-Path "$($_.FullName)\memory") -and (Get-ChildItem "$($_.FullName)\memory" -File)
   } | ForEach-Object { robocopy "$($_.FullName)\memory" "E:\lc-transfer\claude\projects\$($_.Name)\memory" /E /NFL /NDL }
   ```
   The skills come with lc (step 2); `install.ps1` links them all on the laptop.
5. Copy these setup files (fresh copy without your filled-in values):
   ```powershell
   robocopy "C:\Git Repos\LCC-evolve\fleet-setup" E:\lc-transfer\fleet-setup /E
   ```

## Part 5: On the laptop, put everything in place

Plug in the stick. In **PowerShell** on the laptop:
1. lc:
   ```powershell
   robocopy E:\lc-transfer\local-coder "$env:USERPROFILE\local-coder" /E
   robocopy E:\lc-transfer\fleet-setup "$env:USERPROFILE\fleet-setup" /E
   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\local-coder\install.ps1"
   ```
   Close PowerShell, open a new one.
2. The repos, at the same paths as before (Claude's memory is filed by folder path, so a repo in another folder
   would not find its memory). Clone Crown-Hearth and any other repo you work on, then put lc's memory back:
   ```powershell
   New-Item -ItemType Directory -Force "C:\Git Repos" | Out-Null
   git clone <URL from Part 4 step 1> "C:\Git Repos\Crown-Hearth"
   Get-ChildItem E:\lc-transfer\repo-lc -Directory | ForEach-Object {
     if (Test-Path "C:\Git Repos\$($_.Name)") { robocopy $_.FullName "C:\Git Repos\$($_.Name)" /E /NFL /NDL }
     else { Write-Host "not cloned yet, skipped: $($_.Name)" }
   }
   cd "C:\Git Repos\Crown-Hearth"
   npm install
   ```
   `npm install` is only for the rare local fallback; normal tests run on the desktops. If a repo was reported as
   skipped, clone it later and run the loop again.
3. Claude rules, settings, agents and memory:
   ```powershell
   robocopy E:\lc-transfer\claude "$env:USERPROFILE\.claude" /E
   Get-ChildItem "$env:USERPROFILE\.claude\skills"
   ```
   The list must show `local-coder`, `qa`, `redteam` and `test-vms`. If one is missing, run `install.ps1` again
   (step 1).
4. **If your Windows user name on the laptop differs from the one on the RTX 5070 PC:** your global Claude
   instructions contain the old user-folder path.
   1. Open them:
      ```powershell
      notepad "$env:USERPROFILE\.claude\CLAUDE.md"
      ```
   2. Press Ctrl+H. In "Find what" put the old folder (e.g. `C:\Users\OLDNAME`), in "Replace with" put your new one
      (`echo $env:USERPROFILE` shows it), then "Replace All". Do the same with forward slashes
      (`C:/Users/OLDNAME`). Save.
5. Update the one line about the model's location. In the same `CLAUDE.md`, the "Local coding model" bullet says the
   model is on `127.0.0.1:8088`. Add after it:
   `- FLEET: this laptop runs no model; lc sends model work and npm/node jobs to the worker PCs (see %USERPROFILE%\local-coder\FLEET.md). Test VMs live on the RTX 5070 PC.`
   Save.

## Part 6: Apply the laptop's fleet settings

1. Fill in the four placeholders from the worksheet (IPs and MACs of both desktops), then save:
   ```powershell
   notepad "$env:USERPROFILE\fleet-setup\snippets\laptop-orchestrator.json"
   ```
2. Apply:
   ```powershell
   node "$env:USERPROFILE\fleet-setup\tools\apply-config.mjs" "$env:USERPROFILE\fleet-setup\snippets\laptop-orchestrator.json"
   ```
3. Check:
   ```powershell
   lc fleet status
   ```
   - `pc6600` should be `up`.
   - `pc5070` will show `DOWN` until you finish file 05. That is expected.
   - If pc6600 shows `DOWN`: its firewall rule (02 Part 6 step 1) must include the laptop's IP.

## Part 7: Clean up the stick

It holds the fleet key. Delete the transfer folder:
```powershell
Remove-Item E:\lc-transfer -Recurse -Force
```

**Done when:** `lc fleet status` on the laptop shows pc6600 up.
Next: `05-pc5070-worker.md`.
