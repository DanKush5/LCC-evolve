# 07 - Daily use and troubleshooting

## Final check (once, after 05 and 06)

On the laptop:
```powershell
lc fleet status            # both PCs up (or asleep with "WoL" shown)
lc fleet test              # an "ok" line per PC that is up
cd "C:\Git Repos\Crown-Hearth"
lc sh -- "npm run test:mechanics"   # ends with "exit 0 on pc5070"
```
Then start Claude in the repo as usual (`claude`) and give it a small `lc` task. While it runs, `lc fleet status`
shows `busy` on a desktop.

## Daily use

| You want to... | Do this |
|---|---|
| Work | Use Claude on the laptop as always. `lc run/ask/sh` use the desktops by themselves. |
| Game on a desktop | Double-click **AI worker - STOP now** on it (or let auto-pause do it). Work moves to the other PC. |
| Share it again | Double-click **AI worker - resume sharing**. |
| Let current work finish, then free the PC | **AI worker - pause after current work**. |
| See what the PCs do | `lc fleet status` (laptop); **AI worker - status** icon or `lc worker status` (desktop). |
| Wake a PC now | `lc fleet wake pc5070` (works during quiet hours too). |
| Run a job on a specific PC / here | `lc sh --on pc6600 -- "npm run ..."` / `lc sh --on local -- "..."` |
| Get a file a remote job wrote | `lc sh --pull path\to\file -- "npm run ..."` (lc lists the files a job changed). |
| Check on things from your phone | Claude Code Remote Control, or Tailscale + SSH to the laptop. |
| Test VMs (`lc vm`) | Do that in a Claude session on the RTX 5070 PC (VMs live there). |

Only commands starting with `npm`, `npx`, `node`, `pnpm` or `yarn` go to a desktop; anything else runs on the laptop.

## Logs

| Where | What |
|---|---|
| Laptop `%USERPROFILE%\local-coder\logs\fleet.log` | PCs going up/down, failovers, wake packets sent |
| Desktop `%USERPROFILE%\local-coder\logs\worker.log` | requests, jobs, pauses |
| Desktop `%USERPROFILE%\local-coder\fleet-ws\_logs\` | full output of the last 30 remote jobs |
| Desktop `%USERPROFILE%\local-coder\logs\watch.log` | idle watcher: why it did or did not sleep |

Read the end of a log: `Get-Content <path> -Tail 40`

## Troubleshooting

**A PC shows `DOWN (no answer within 4s)` or `ECONNREFUSED`**
1. Is it asleep or off? Wake it (`lc fleet wake <pc>`) or press its power button.
2. On that PC run `lc worker status`. If it says `NOT running`, run `lc worker start`.
3. Is the IP right? On that PC run `Get-NetIPAddress -AddressFamily IPv4` and compare with the orchestrator's
   settings. If the router gave it another IP, the reservation (01 step 3) is missing.
4. Is the firewall rule there, with the orchestrator's IP? On that PC, in Admin PowerShell:
   ```powershell
   Get-NetFirewallRule -DisplayName "lc worker (orchestrator only)" | Get-NetFirewallAddressFilter
   ```
   If the IP is wrong, fix it:
   ```powershell
   Set-NetFirewallRule -DisplayName "lc worker (orchestrator only)" -RemoteAddress <IP1>,<IP2>
   ```
5. Is the network still `Private`? `Get-NetConnectionProfile` (01 step 4).

**`worker rejected the fleet key`**
The key files differ. Copy `%USERPROFILE%\local-coder\secrets\fleet-key.txt` from the laptop to the same path on
that PC (USB stick), then `lc worker quit` and `lc worker start` there.

**A PC shows `PAUSED (game: SomeProgram)` but you're not gaming**
Auto-pause saw another program using the GPU heavily (a video editor, a 3D app). Either:
- click **resume sharing** (it pauses again if the program keeps using the GPU), or
- turn auto-pause off on that PC. Create `%USERPROFILE%\fleet-setup\snippets\autopause-off.json` with:
  ```json
  { "worker": { "autoPause": { "enabled": false } } }
  ```
  Then apply it with `node ...\apply-config.mjs ...\autopause-off.json`, then `lc worker quit` and `lc worker start`.

**Windows Security Alert: you clicked "Allow" (or "Cancel" created a block)**
In Admin PowerShell on that PC, list the automatic rules:
```powershell
Get-NetFirewallRule -DisplayName "Node.js*" | Format-Table DisplayName, Direction, Action, Profile
```
Remove them all. Your own "lc worker (orchestrator only)" rule stays:
```powershell
Get-NetFirewallRule -DisplayName "Node.js*" | Remove-NetFirewallRule
```

**A remote job fails with `npm ci failed`**
- The desktop needs internet for `npm ci`. Check that a browser works there.
- Node versions differ: run `node --version` on both PCs; it must be the same major number.
- See the full output in the desktop's `fleet-ws\_logs\`.

**A remote job is refused: `command not in worker.jobs.allow` / `shell chaining ... not allowed`**
- Send one command per `lc sh`, without `&&`, `|` or `>`. lc captures the output itself.
- If you need it to run where you are: `lc sh --on local -- "..."`.

**`fleet: remote run failed (...); running here instead`**
The job ran on the laptop instead (slower but correct). Check the reason it printed, and the PC's status.

**All work waits: `fleet: no model PC can take this request now ... waiting`**
- Both PCs are down, paused, or in quiet hours. Wake or resume one.
- Requests wait up to 3 hours, then fail with `FLEET-DOWN`.
- Very large requests only fit on pc5070 (`maxTaskCtx` of pc6600 is 40,000 tokens): if pc5070 is stopped, those
  wait for it.

**Wake-on-LAN doesn't work** -> 06, "If it doesn't wake".

**The laptop went to sleep anyway**
Check 04 Part 2. `powercfg /query SCHEME_CURRENT SUB_SLEEP` should show `0x00000000` for the AC sleep timeout.

## Undo everything

- On each desktop:
  ```powershell
  lc worker stop
  lc worker quit
  lc worker uninstall
  ```
  Then in Admin PowerShell:
  ```powershell
  Remove-NetFirewallRule -DisplayName "lc worker (orchestrator only)"
  ```
- On the laptop: apply `trial-undo.json`, or simply stop using it.
- On the RTX 5070 PC: `apply-config.mjs` kept backups next to `config.json` (`config.json.bak-...`). Copy the oldest
  one back over `config.json` to return to the original single-PC setup.
