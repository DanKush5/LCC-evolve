# 06 - Wake-on-LAN (so the orchestrator can wake a sleeping desktop)

Optional but recommended: without it, a sleeping desktop only does work after you wake it yourself.

How it works:
- The orchestrator sends a small "magic packet" to the PC's network card. The card listens even while the PC sleeps,
  and powers it on.
- It works from **Sleep**, which is what the idle watcher uses. From **Shut down** it can power the PC on, but the
  worker only starts after you log in, so leave the desktops on Sleep, not Shut down.
- It needs an **Ethernet cable** (01) and works only inside your home network.
- Your normal internet use is not affected.

Do Part A on each desktop, then Part B, then the test in Part C.

## Part A1: RTX 5070 PC (ASRock B850M Pro RS WiFi): BIOS

1. Restart the PC. While it starts, press **Del** repeatedly to enter the UEFI setup.
2. If you see the simple "EZ Mode" screen, press **F6** for Advanced Mode.
3. Go to **Advanced -> ACPI Configuration**.
4. Set **"PCIE Devices Power On"** to **Enabled**. On ASRock boards this is the setting that lets the onboard
   network card wake the PC.
5. If you also see **"Deep Sleep"** or **"ErP Ready"**, set it to **Disabled**. It cuts power to the network card.
6. Press **F10**, then confirm "Save and Exit".

## Part A2: RX 6600 PC: BIOS

1. Find the motherboard maker and model. In PowerShell:
   ```powershell
   Get-CimInstance Win32_BaseBoard | Format-List Manufacturer, Product
   ```
2. Restart and enter the UEFI setup: Del, or F2 on some boards; the start screen says which.
3. Set the wake option for your maker, and turn off ErP / Deep Sleep:

| Maker | Setting to Enable | Usually found under | Also set Disabled |
|---|---|---|---|
| ASRock | PCIE Devices Power On | Advanced -> ACPI Configuration | Deep Sleep / ErP |
| ASUS | Power On By PCI-E | Advanced -> APM Configuration | ErP Ready |
| MSI | Resume By PCI-E Device (or "PCIE Device Power On") | Settings -> Advanced -> Wake Up Event Setup | ErP Ready |
| Gigabyte | Wake on LAN | Settings -> Platform Power | ErP |

4. If you can't find it, search the web for "<your board model> wake on LAN bios".
5. Save and exit (usually F10).

## Part B: Windows settings (both desktops)

1. Find the adapter's name and description:
   ```powershell
   Get-NetAdapter -Physical | Format-Table Name, InterfaceDescription, Status
   ```
   The cabled one is usually named `Ethernet`. On the RTX 5070 PC its description is
   "Realtek Gaming 2.5GbE Family Controller".
2. In **Admin PowerShell** (replace `Ethernet` if your adapter is named differently):
   ```powershell
   Get-NetAdapterAdvancedProperty -Name Ethernet | Where-Object DisplayName -match 'Wake|Magic|Shutdown|Green|Energy' | Format-Table DisplayName, DisplayValue
   ```
   This lists the wake-related settings with their exact names on your card.
3. Turn them on, using the names shown by step 2. On Realtek cards (RTX 5070 PC) they are:
   ```powershell
   Set-NetAdapterAdvancedProperty -Name Ethernet -DisplayName "Wake on Magic Packet" -DisplayValue "Enabled"
   Set-NetAdapterAdvancedProperty -Name Ethernet -DisplayName "Shutdown Wake-On-Lan" -DisplayValue "Enabled"
   ```
   - On Intel cards the first name is the same. A "Shutdown Wake-On-Lan" line may not exist; skip it then.
   - If step 2 listed "Green Ethernet" or "Energy-Efficient Ethernet", set it to `Disabled`. It sometimes drops the
     link during sleep:
     ```powershell
     Set-NetAdapterAdvancedProperty -Name Ethernet -DisplayName "Green Ethernet" -DisplayValue "Disabled"
     ```
4. Let the adapter wake the PC, but only by a magic packet, not by any network traffic:
   ```powershell
   Set-NetAdapterPowerManagement -Name Ethernet -WakeOnMagicPacket Enabled -WakeOnPattern Disabled
   powercfg /deviceenablewake "$((Get-NetAdapter -Name Ethernet).InterfaceDescription)"
   powercfg /devicequery wake_armed
   ```
   The last command must list your Ethernet adapter. (It may list the mouse or keyboard too; that's fine.)
5. Turn off "Fast startup". It interferes with waking from a full shutdown:
   ```powershell
   reg add "HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Power" /v HiberbootEnabled /t REG_DWORD /d 0 /f
   ```
6. **Same thing in the GUI**, if you prefer:
   1. Device Manager -> Network adapters -> your Ethernet adapter -> Properties.
   2. **Power Management** tab: tick "Allow this device to wake the computer" and "Only allow a magic packet to
      wake the computer".
   3. **Advanced** tab: "Wake on Magic Packet" = Enabled.

## Part C: Test it

1. On the desktop: Start -> Power -> **Sleep**. Wait until the fans stop (~30 s), then 1 more minute.
2. On the orchestrator (the RTX 5070 PC in phase A, the laptop in phase B):
   ```powershell
   lc fleet wake pc6600
   ```
   (or `pc5070`).
   - It prints `Wake-on-LAN sent to pc6600`.
   - The desktop should power up within ~10 s.
3. After ~30-60 s:
   ```powershell
   lc fleet status
   ```
   It should show that PC `up`.

If it doesn't wake:
- Check the MAC in the orchestrator's settings: it must be the **Ethernet** adapter's MAC (01 step 2), not Wi-Fi's.
- Check `powercfg /devicequery wake_armed` on the desktop (Part B step 4).
- Check the BIOS setting again (Part A).
- Some routers or switches drop broadcast packets. Add `"broadcast": "192.168.1.255"` to that machine's entry
  (use your network's first three numbers + `.255`).

## How automatic waking behaves

- The orchestrator wakes a sleeping desktop when tasks have waited over 60 s, or when no model PC is up at all.
  It wakes each PC at most once per 5 min.
- No automatic waking during **quiet hours**, 23:30-07:30 in the snippets. To change them, edit `"quietHours"` in the
  snippet and apply again. `lc fleet wake <pc>` always works, also during quiet hours.
- A desktop the orchestrator woke goes back to sleep by itself 30 minutes after the work ends.
