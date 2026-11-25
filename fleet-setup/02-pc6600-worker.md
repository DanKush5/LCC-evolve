# 02 - RX 6600 PC becomes a worker

Time: about 45-60 min (mostly downloads and copying). You need the USB stick (exFAT/NTFS, 16 GB+).
Below, `E:` is the USB stick: use its real drive letter (see "This PC" in Explorer).

## Part 1: On the RTX 5070 PC, put everything on the USB stick

1. Plug in the USB stick and open **PowerShell**.
2. Make sure the shared fleet key exists. It prints `exists:` or `created:` and the file path:
   ```powershell
   lc fleet key
   ```
3. Copy the local-coder folder, without the big or machine-specific parts (~3 MB):
   ```powershell
   robocopy "$env:USERPROFILE\local-coder" E:\lc-transfer\local-coder /E /XD models runtime state logs chats archive .lc fleet-ws /XF api-key.txt *.bak-*
   ```
   robocopy ends with a summary table; "FAILED 0" is what matters.
4. Copy the model (5.7 GB, a few minutes):
   ```powershell
   robocopy "$env:USERPROFILE\local-coder\models" E:\lc-transfer\models Qwen3.5-9B-Q4_K_M.gguf
   ```
5. Copy these setup files:
   ```powershell
   robocopy "C:\Git Repos\LCC-evolve\fleet-setup" E:\lc-transfer\fleet-setup /E
   ```
6. Note two version numbers; you need the same ones on the RX 6600 PC:
   ```powershell
   & "$env:USERPROFILE\miniconda3\envs\ai-tools\node.exe" --version
   & "$env:USERPROFILE\local-coder\runtime\llama.cpp\llama-server.exe" --version
   ```
   - Node: e.g. `v26.10.0`; you need the same major number (`26`).
   - llama.cpp: the `version: NNNNN` line gives the build number, e.g. `12198` = release `b12198`.
7. Eject the stick (right-click it in Explorer -> Eject).

## Part 2: On the RX 6600 PC, install the basics

1. **AMD graphics driver:**
   1. In a browser, open https://www.amd.com/en/support/download/drivers.html, download "AMD Software: Adrenalin
      Edition" (auto-detect), and run it.
   2. Choose the default/full install.
   3. Restart when it asks. The Vulkan support llama.cpp needs comes with this driver.
2. **Node.js:**
   1. Open https://nodejs.org/en/download, choose the version with the same major number as in Part 1 step 6
      (e.g. 26.x), Windows, x64, ".msi" installer.
   2. Run it and click Next through the defaults. Keep "Add to PATH" ticked; the "Tools for Native Modules" box is not
      needed.
   3. Open a **new** PowerShell and check: `node --version` shows `v26...`.
3. **llama.cpp, Vulkan build:**
   1. Open `https://github.com/ggml-org/llama.cpp/releases/tag/bNNNNN`, with the build number from Part 1 step 6
      in place of `NNNNN`.
   2. Under "Assets", download **`llama-bNNNNN-bin-win-vulkan-x64.zip`**. Not "cuda", not "cpu", not "hip".
   3. If that exact build has no Vulkan zip, take the newest release that has one, and note it (fine; just less
      identical).

## Part 3: Copy everything into place

Plug in the USB stick. In **PowerShell**:
1. ```powershell
   robocopy E:\lc-transfer\local-coder "$env:USERPROFILE\local-coder" /E
   robocopy E:\lc-transfer\models "$env:USERPROFILE\local-coder\models" Qwen3.5-9B-Q4_K_M.gguf
   robocopy E:\lc-transfer\fleet-setup "$env:USERPROFILE\fleet-setup" /E
   ```
2. Check the model copied correctly. The command must print `True`:
   ```powershell
   (Get-FileHash "$env:USERPROFILE\local-coder\models\Qwen3.5-9B-Q4_K_M.gguf").Hash -eq '03B74727A860A56338E042C4420BB3F04B2FEC5734175F4CB9FA853DAF52B7E8'
   ```
   If `False`, copy the model again.
3. Unpack llama.cpp (change `NNNNN` to your build number):
   ```powershell
   $dst = "$env:USERPROFILE\local-coder\runtime\llama.cpp"
   New-Item -ItemType Directory -Force $dst | Out-Null
   Expand-Archive "$env:USERPROFILE\Downloads\llama-bNNNNN-bin-win-vulkan-x64.zip" $dst -Force
   Test-Path "$dst\llama-server.exe"
   ```
   - It must print `True`.
   - If `False`, the zip had a subfolder: open `$dst` in Explorer, move everything from the inner folder up into
     `runtime\llama.cpp`, and check again.
4. Check that llama.cpp sees the graphics card:
   ```powershell
   & "$env:USERPROFILE\local-coder\runtime\llama.cpp\llama-server.exe" --list-devices
   ```
   You should see a line like `Vulkan0: AMD Radeon RX 6600 (8176 MiB, ...)`. If not: reinstall the AMD driver,
   restart, try again.

## Part 4: Install lc and apply the settings

1. Install lc. It creates a local key for the model server and adds `lc` to your PATH:
   ```powershell
   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\local-coder\install.ps1"
   ```
   Close PowerShell and open a new one, so the new PATH applies.
2. Find this PC's number of physical CPU cores and write it into the worksheet:
   ```powershell
   (Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum
   ```
3. Fill in the settings file:
   ```powershell
   notepad "$env:USERPROFILE\fleet-setup\snippets\worker-pc6600.json"
   ```
   - Replace `<PC6600-IP>` with this PC's IP from the worksheet (keep the quotes), e.g. `"host": "192.168.1.21",`.
   - Replace `"<PHYSICAL-CORES>"` (including its quotes) with the number from step 2, e.g. `"threads": 6,`.
   - Save (Ctrl+S) and close Notepad.
4. Apply it. It keeps a backup and stops if a placeholder is left or the file has a typo:
   ```powershell
   node "$env:USERPROFILE\fleet-setup\tools\apply-config.mjs" "$env:USERPROFILE\fleet-setup\snippets\worker-pc6600.json"
   ```
   It must print `updated ...`.

## Part 5: Test the model on this PC

1. Open Task Manager (Ctrl+Shift+Esc) -> Performance -> GPU, so you can watch the memory.
2. Start the model:
   ```powershell
   lc start
   ```
   Wait for `ready at http://127.0.0.1:8088` (up to ~2 min the first time).
3. Run the speed test:
   ```powershell
   lc health --gen
   ```
   Write down the tokens/second. For comparison, the RTX 5070 does ~45-50 tok/s for one task.
4. In Task Manager, check two things:
   - "Dedicated GPU memory" stays below the 8 GB limit;
   - "Shared GPU memory" does not climb above ~1 GB.
5. Stop it:
   ```powershell
   lc stop
   ```

**If `lc start` fails:**
- Look at the end of the log:
  ```powershell
  Get-Content "$env:USERPROFILE\local-coder\logs\server.log" -Tail 30
  ```
- **The log mentions cache type / unsupported / KV:** in `worker-pc6600.json` delete the four entries
  `"--cache-type-k", "q8_0", "--cache-type-v", "q8_0",`, apply again (step 4.4) and retry.
- **Out of memory, or Shared GPU memory climbs:** change `"ctx": 49152` to `"ctx": 32768`. Apply again and
  retry.

## Part 6: Firewall, shortcuts, start the worker

1. In **Admin PowerShell**, create the firewall rule. Do this BEFORE the worker starts for the first time.
   - It lets ONLY your orchestrator PCs reach the worker port: the RTX 5070 PC (phase A) and the laptop (phase B).
   - Put in the two IPs from the worksheet.
   ```powershell
   $node = (Get-Command node).Source
   New-NetFirewallRule -DisplayName "lc worker (orchestrator only)" -Direction Inbound -Protocol TCP -LocalPort 8090 -RemoteAddress <PC5070-IP>,<LAPTOP-IP> -Program $node -Action Allow -Profile Private
   ```
   Example of the address part: `-RemoteAddress 192.168.1.20,192.168.1.10`.
2. Back in normal **PowerShell**:
   ```powershell
   lc worker install
   lc worker start
   lc worker status
   ```
   - `install` puts four icons on your desktop (STOP now / pause / resume / status) and makes the worker start
     automatically when you log in.
   - `status` must say `running ... sharing`.
3. If Windows shows a "Windows Security Alert" for **Node.js** asking to allow access:
   - click **Cancel**. Your rule from step 1 already allows what is needed; "Allow" would open every port.
   - If you clicked Allow by accident, see 07, "Windows Security Alert".

## Part 7: Clean up

- Keep the USB stick for 04 (laptop), or delete the transfer folder now. It contains the fleet key:
  `Remove-Item E:\lc-transfer -Recurse -Force`
- On this PC you may delete `"$env:USERPROFILE\Downloads\llama-b*-bin-win-vulkan-x64.zip"`.

**Done when:** `lc worker status` says running and sharing, and the four desktop icons exist.
Next: `03-trial-pc5070-orchestrator.md`.
