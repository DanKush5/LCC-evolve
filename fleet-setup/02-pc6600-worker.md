# 02 - RX 6600 PC becomes a worker

Time: about 45-60 min (mostly downloads and copying). You need the USB stick (any format; nothing on it is over 4 GB).
Below, `E:` is the USB stick: use its real drive letter (see "This PC" in Explorer).

Model: both desktops run **Ornith-1.5-9B**. The RTX 5070 uses the Q4_K_M file (5.9 GB). This PC uses **Q4_K_S**
(5.6 GB, almost the same quality, a little smaller for the 8 GB card). It is downloaded directly on this PC in
Part 2.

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
4. Copy these setup files:
   ```powershell
   robocopy "C:\Git Repos\LCC-evolve\fleet-setup" E:\lc-transfer\fleet-setup /E
   ```
5. Note two version numbers; you need the same ones on the RX 6600 PC:
   ```powershell
   & "$env:USERPROFILE\miniconda3\envs\ai-tools\node.exe" --version
   & "$env:USERPROFILE\local-coder\runtime\llama.cpp\llama-server.exe" --version
   ```
   - Node: e.g. `v26.10.0`; you need the same major number (`26`).
   - llama.cpp: the `version: NNNNN` line gives the build number, e.g. `12198` = release `b12198`.
6. Eject the stick (right-click it in Explorer -> Eject).

## Part 2: On the RX 6600 PC, install the basics

1. **AMD graphics driver:**
   1. In a browser, open https://www.amd.com/en/support/download/drivers.html, download "AMD Software: Adrenalin
      Edition" (auto-detect), and run it.
   2. Choose the default/full install.
   3. Restart when it asks. The Vulkan support llama.cpp needs comes with this driver.
2. **Node.js:**
   1. Open https://nodejs.org/en/download, choose the version with the same major number as in Part 1 step 5
      (e.g. 26.x), Windows, x64, ".msi" installer.
   2. Run it and click Next through the defaults. Keep "Add to PATH" ticked; the "Tools for Native Modules" box is not
      needed.
   3. Open a **new** PowerShell and check: `node --version` shows `v26...`.
3. **llama.cpp, Vulkan build:**
   1. Open `https://github.com/ggml-org/llama.cpp/releases/tag/bNNNNN`, with the build number from Part 1 step 5
      in place of `NNNNN`.
   2. Under "Assets", download **`llama-bNNNNN-bin-win-vulkan-x64.zip`**. Not "cuda", not "cpu", not "hip".
   3. If that exact build has no Vulkan zip, take the newest release that has one, and note it (fine; just less
      identical).
4. **The model (Ornith-1.5-9B, Q4_K_S, 5.6 GB):** in PowerShell. It takes a few minutes; the second command checks
   the file is complete and genuine, and must print `True`:
   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\Downloads\lc-model" | Out-Null
   curl.exe -L --fail -o "$env:USERPROFILE\Downloads\lc-model\Ornith-1.5-9B-Q4_K_S.gguf" "https://huggingface.co/bartowski/Ornith-1.5-9B-GGUF/resolve/main/Ornith-1.5-9B-Q4_K_S.gguf"
   (Get-FileHash "$env:USERPROFILE\Downloads\lc-model\Ornith-1.5-9B-Q4_K_S.gguf").Hash -eq '7FA926008802B024CDFA782AB5EDA8A2824DE1A5FED27E7508D634958C0946AD'
   ```
   If it prints `False`, delete the file and run the download again.

## Part 3: Copy everything into place

Plug in the USB stick. In **PowerShell**:
1. ```powershell
   robocopy E:\lc-transfer\local-coder "$env:USERPROFILE\local-coder" /E
   robocopy E:\lc-transfer\fleet-setup "$env:USERPROFILE\fleet-setup" /E
   ```
2. Move the downloaded model into place:
   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\local-coder\models" | Out-Null
   Move-Item "$env:USERPROFILE\Downloads\lc-model\Ornith-1.5-9B-Q4_K_S.gguf" "$env:USERPROFILE\local-coder\models\"
   Test-Path "$env:USERPROFILE\local-coder\models\Ornith-1.5-9B-Q4_K_S.gguf"
   ```
   It must print `True`.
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

The settings give this PC **6 slots sharing a 64k-token context pool**. The pool is what lets several tasks run at
once; normal lc tasks use ~10-20k tokens each, and the big ones go to the RTX 5070.

How it fits in 8 GB (estimates scaled from the RTX 5070's measurements; Vulkan may differ a little):

| Part | VRAM |
|---|---|
| Model weights (Ornith Q4_K_S) | ~5.2 GB |
| Working buffers at `-ub 1024` (runtime + one prompt chunk) | ~0.9-1.1 GB |
| 6 slots' own state (~50 MB each) | ~0.3 GB |
| Pool: 64k tokens (q8_0 K + q4_0 V, ~19 KB per token) | ~1.2 GB |
| **Total** | **~7.7-7.9 GB** |

That is tight on an 8 GB card, so it only fits if Windows' desktop does not also sit on the card (step 0).

0. **Free the card from the desktop (recommended):**
   1. Check whether the CPU has built-in graphics:
      ```powershell
      Get-CimInstance Win32_VideoController | Format-Table Name, AdapterRAM
      ```
      If you see a second entry besides the RX 6600 (e.g. "AMD Radeon(TM) Graphics" or "Intel UHD/Iris"), it has
      built-in graphics.
   2. In that case, plug the monitor cable into the **motherboard's** HDMI/DisplayPort instead of the graphics card.
      If the motherboard port shows nothing, enable the built-in graphics in the BIOS: usually "IGD Multi-Monitor",
      "iGPU" or "Integrated Graphics" = Enabled.
   3. This frees ~0.5-1 GB on the RX 6600.
   4. If you game on this PC, plug back into the card for gaming. The worker is paused then anyway.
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
- **The log mentions cache type / unsupported / KV:** in `worker-pc6600.json` change the `"q4_0"` after
  `"--cache-type-v"` to `"q8_0"` and `"ctx": 65536` to `"ctx": 49152`. Apply again (step 4.4) and retry.
- **Out of memory, or Shared GPU memory climbs:** work down this ladder, one rung at a time. Apply again and retry
  after each change; stop at the first rung that fits:
  1. If you have not done step 0 (monitor on the motherboard), do it first.
  2. `"-ub", "1024"` -> `"-ub", "512"`. Reading long prompts gets a little slower; generation is unchanged.
  3. `"ctx": 65536` -> `"ctx": 49152`. Keep `"parallel": 6`.
  - Lower `"parallel"` (to 5) only as a last resort. Each slot costs ~50 MB, while 16k tokens of pool cost ~0.3 GB,
    so the pool is the bigger lever.
- **If it fits with room to spare** (Dedicated GPU memory under ~7.3 GB while busy): try `"ctx": 81920` for more
  tasks at once.
- **Check that it really is fast with several tasks**, not just one. From the RTX 5070 PC (after 03 step 2), or here:
  ```powershell
  lc health --gen
  ```
  Then, during a normal wave, see `lc fleet status` on the orchestrator. Up to `6 busy` on pc6600 is the goal.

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
