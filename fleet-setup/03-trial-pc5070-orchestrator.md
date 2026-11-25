# 03 - Phase A trial: the RTX 5070 PC borrows the RX 6600

The RTX 5070 PC stays your main PC: Claude, the repo, its own model. It also sends model work to the RX 6600. CPU
jobs stay on the RTX 5070 PC (best CPU) unless you ask for the RX 6600 with `--on pc6600`. Undo is one command
(step 7). Time: ~20 min plus testing.

Before you start: 02 is done (the RX 6600 PC's `lc worker status` says running and sharing).

## Step 1: Point the RTX 5070 PC at the RX 6600

1. On the **RTX 5070 PC**, in PowerShell, make a private copy of the setup files outside the repo. Your filled-in
   IPs and MACs go there, never into LCC-evolve:
   ```powershell
   robocopy "C:\Git Repos\LCC-evolve\fleet-setup" "$env:USERPROFILE\fleet-setup" /E
   notepad "$env:USERPROFILE\fleet-setup\snippets\trial-pc5070-orchestrator.json"
   ```
2. Replace `<PC6600-IP>` with the RX 6600 PC's IP and `<PC6600-MAC>` with its MAC from the worksheet. Keep the
   quotes. Save, close.
3. Apply:
   ```powershell
   & "$env:USERPROFILE\miniconda3\envs\ai-tools\node.exe" "$env:USERPROFILE\fleet-setup\tools\apply-config.mjs" "$env:USERPROFILE\fleet-setup\snippets\trial-pc5070-orchestrator.json"
   ```
   (On this PC `node` is not on PowerShell's PATH, hence the full path. `lc` itself finds node on its own.)

## Step 2: Check that it sees the RX 6600

```powershell
lc fleet status
lc fleet test
```
- `fleet status` should list `local` (this PC) as `up` and `pc6600` as `up; model starts on demand; ...`.
- `fleet test` sends one tiny request to each and prints `ok "ready" in X s (N tok/s)` per PC. The first answer from
  pc6600 takes longer, because its model loads on first use.

If pc6600 is `DOWN`, see `07-daily-use-and-troubleshooting.md`, "A PC shows DOWN".

## Step 3: Try a remote CPU job

In the repo folder:
```powershell
cd "C:\Git Repos\Crown-Hearth"
lc sh --on pc6600 -- "npm run typecheck"
```
- The first time it copies the repo (~4,700 files) and runs `npm ci` on the RX 6600 PC (needs its internet; ~1 min).
- Expect the first lines to say `fleet: pc6600: synced ...` and the result line to say `exit 0 on pc6600, ...`.
- Run it again: it should take only a few seconds and say `0 sent`.

## Step 4: Use it normally for a while

Work as usual: Claude, `lc run` waves, leads. Model requests now spread over both PCs (up to 8 + 6 tasks at once).
To see it working while a wave runs:
```powershell
lc fleet status
```
You will see `N busy` on both PCs.

## Step 5: Try the kill switch

While a wave is running:
1. On the RX 6600 PC, double-click **AI worker - STOP now**.
2. On the RTX 5070 PC, the wave keeps going: the lc output may show
   `fleet: pc6600 dropped the request ...; re-sending to another PC`.
3. `lc fleet status` shows `pc6600 PAUSED`.
4. Double-click **AI worker - resume sharing** on the RX 6600 PC. Within ~10 s it is `up` again.

## Step 6: Decide

Keep the fleet (go on to Phase B / file 04) if:
- the RX 6600's speed from 02 Part 5 is at least ~15 tok/s, and
- its answers in normal waves are not worse (watch `lc digest` for more FAIL/fix rounds than usual).

## Step 7: Undo (any time)

```powershell
& "$env:USERPROFILE\miniconda3\envs\ai-tools\node.exe" "$env:USERPROFILE\fleet-setup\tools\apply-config.mjs" "$env:USERPROFILE\fleet-setup\snippets\trial-undo.json"
```
The RTX 5070 PC is back to exactly the single-PC behaviour. On the RX 6600 PC, `lc worker stop` (or the STOP
icon) frees it; `lc worker uninstall` removes the icons and the start-at-logon entry.
