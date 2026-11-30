#Requires -RunAsAdministrator
<#
Installs (or removes) the lc VM broker. Run ONCE in an elevated PowerShell (as the admin account), then reboot if
it says so:

  powershell -NoProfile -ExecutionPolicy Bypass -File "<full path>\vm\broker\install-broker.ps1" [-WhatIf]

It does not depend on the current directory (an elevated shell usually starts in C:\Windows\System32) or on PATH:
everything is resolved from the script's own location. On a re-run -ClientUser, -NodeExe and -VmRoot default to the
values of the existing install (the account that was granted access, the installed node.exe, the configured vmRoot).
A first install needs them explicitly when they cannot be derived: -ClientUser <COMPUTER\user> (the normal account
that runs Claude and lc, NOT the elevated admin account) and -NodeExe <full path to node.exe>.

What it does:
  1. Enables Hyper-V if needed (reboot required afterwards).
  2. Creates the local account `lcvmsvc` with a random password nobody ever sees (stored only by Task Scheduler),
     hidden from the sign-in screen, denied interactive and remote-desktop logon.
  3. Makes `lcvmsvc` the ONLY member of "Hyper-V Administrators" (removes everyone else, including the normal user
     that runs Claude and lc). From then on Windows refuses every Hyper-V call from the normal user.
  4. Creates C:\ProgramData\lc-vmbroker (owner and writer: Administrators only) and copies node.exe and the broker
     code there; prints SHA-256 hashes. The normal user can read the code and the logs, never change them.
  5. Creates C:\lc-vms (VM disks; no access for the normal user) and C:\lc-vms\iso (the normal user may drop the
     Windows ISO there).
  6. Registers the scheduled task `lc-vmbroker` (runs as lcvmsvc at startup, restarted if it dies) and starts it
     when Hyper-V is already active.
Updating the broker code later = run this script again (as administrator); it replaces the files and restarts,
keeping the account password and data\ (the VM login). -ResetAccount = new password; the VM login is then lost and
the base image must be rebuilt (lc vm base --delete; lc vm base --iso ...).
(Installs before 2026-11-08 evening wiped data\ on every run; that forced one base rebuild.)
Remove everything: add -Uninstall (and -RemoveVms to also delete all lc VMs and C:\lc-vms).
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$ClientUser = '',      # '' = the existing install's client user (first install: required)
  [string]$NodeExe = '',         # '' = the installed node.exe (first install: required)
  [string]$VmRoot = '',          # '' = the existing install's vmRoot, else C:\lc-vms
  [int]$MemoryMB = 0,            # 0 = keep the config.json value
  [double]$CpuShare = 0,
  [double]$MaxTotalShare = 0,
  [int]$Count = 0,               # max VMs
  [bool]$SecureBoot = $false,
  [ValidateSet('', 'nominal', 'measured')][string]$Admission = '',   # '' = keep the shipped value (nominal)
  [switch]$Uninstall,
  [switch]$RemoveVms,
  [switch]$ResetAccount
)
$ErrorActionPreference = 'Stop'
$Root = 'C:\ProgramData\lc-vmbroker'
$Svc = 'lcvmsvc'
$TaskName = 'lc-vmbroker'
$Src = Split-Path -Parent $PSScriptRoot          # $LcHome\vm (never the current directory)
$UsageCmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
$SID_SYSTEM = 'S-1-5-18'; $SID_ADMINS = 'S-1-5-32-544'; $SID_HVADMINS = 'S-1-5-32-578'

function Sid([string]$account) { (New-Object Security.Principal.NTAccount $account).Translate([Security.Principal.SecurityIdentifier]).Value }
function Icacls([string]$path, [string[]]$grants, [switch]$KeepChildAces) {
  # Reset owner to Administrators (a folder the normal user pre-created would otherwise stay under its control),
  # drop inherited and existing ACEs, grant exactly what is listed. -KeepChildAces: do not reset the children's own
  # ACEs (Hyper-V gives each VM's disk files an ACE for that VM; resetting them would break existing VMs).
  & icacls.exe $path /setowner "*$SID_ADMINS" /T /C /Q | Out-Null
  if (-not $KeepChildAces) { & icacls.exe $path /reset /T /C /Q | Out-Null }
  $icArgs = @($path, '/inheritance:r', '/grant:r') + $grants + @('/C', '/Q')
  & icacls.exe @icArgs | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $path" }
}
function Set-Rights([string]$sid, [string[]]$rights, [switch]$Remove) {
  $tmp = Join-Path $env:TEMP ('lc-secedit-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory $tmp | Out-Null
  try {
    & secedit.exe /export /cfg "$tmp\cur.inf" /areas USER_RIGHTS | Out-Null
    $cur = Get-Content "$tmp\cur.inf"
    $lines = @('[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1', '[Privilege Rights]')
    foreach ($r in $rights) {
      $line = $cur | Where-Object { $_ -match "^$r\s*=" } | Select-Object -First 1
      $vals = @(if ($line) { ($line -split '=', 2)[1].Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ } })
      $vals = @($vals | Where-Object { $_ -ne "*$sid" })
      if (-not $Remove) { $vals += "*$sid" }
      $lines += "$r = $($vals -join ',')"
    }
    $lines | Set-Content "$tmp\new.inf" -Encoding Unicode
    & secedit.exe /configure /db "$tmp\new.sdb" /cfg "$tmp\new.inf" /areas USER_RIGHTS /quiet | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "secedit failed ($LASTEXITCODE)" }
  } finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
}
function Stop-Broker {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$Root\", [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# Defaults from the existing install (read-only; nothing is changed here).
$prevCfg = $null
try { $prevCfg = Get-Content -Raw -LiteralPath "$Root\app\broker\config.json" -ErrorAction Stop | ConvertFrom-Json } catch { $prevCfg = $null }
$prevNode = "$Root\app\node.exe"
function Get-PrevClientUser {
  # the one principal on the installed client\ folder that is neither SYSTEM, Administrators nor the service account
  try {
    $acl = Get-Acl -LiteralPath "$Root\client" -ErrorAction Stop
    $names = @($acl.Access | ForEach-Object { $_.IdentityReference.Value } |
      Where-Object { $_ -and $_ -notmatch '^(NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators)$' -and $_ -notmatch "\\$Svc$" } | Select-Object -Unique)
    if ($names.Count -eq 1) { return $names[0] }
  } catch {}
  return ''
}
if (-not $VmRoot) { $VmRoot = if ($prevCfg -and $prevCfg.vmRoot) { ([string]$prevCfg.vmRoot).Replace('/', '\') } else { 'C:\lc-vms' } }

# ---------------------------------------------------------------- uninstall
if ($Uninstall) {
  if (-not $PSCmdlet.ShouldProcess($Root, 'uninstall the lc VM broker')) { return }
  Stop-Broker
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false; "removed task $TaskName" }
  if ($RemoveVms -and (Get-Command Get-VM -ErrorAction SilentlyContinue)) {
    Get-VM | Where-Object { $_.Notes -eq 'lc-managed' -or $_.Name -eq 'lc-base-build' } | ForEach-Object { Stop-VM -VM $_ -TurnOff -Force -ErrorAction SilentlyContinue; Remove-VM -VM $_ -Force; "removed VM $($_.Name)" }
    if (Test-Path $VmRoot) { Get-ChildItem $VmRoot -Recurse -File | ForEach-Object { $_.IsReadOnly = $false }; Remove-Item -Recurse -Force $VmRoot; "removed $VmRoot" }
  }
  $u = Get-LocalUser -Name $Svc -ErrorAction SilentlyContinue
  if ($u) {
    $sid = $u.SID.Value
    try { Remove-LocalGroupMember -SID $SID_HVADMINS -Member $sid -ErrorAction Stop } catch {}
    Set-Rights $sid @('SeBatchLogonRight', 'SeDenyInteractiveLogonRight', 'SeDenyRemoteInteractiveLogonRight') -Remove
    Remove-LocalUser -Name $Svc; "removed account $Svc"
  }
  Remove-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList' -Name $Svc -ErrorAction SilentlyContinue
  if (Test-Path $Root) { Remove-Item -Recurse -Force $Root; "removed $Root" }
  'uninstalled. Nobody is in "Hyper-V Administrators" now; lc vm commands report the broker as not installed.'
  return
}

# ---------------------------------------------------------------- install
# Resolve ClientUser and NodeExe (read-only checks before anything is changed)
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if ([string]::IsNullOrEmpty($ClientUser)) {
  $ClientUser = Get-PrevClientUser
  if (-not $ClientUser) {
    throw "-ClientUser is required on a first install: the normal account that runs Claude and lc (not the elevated admin '$me'). Run:`n  $UsageCmd -ClientUser <COMPUTER\user> -NodeExe <full path to node.exe> -WhatIf"
  }
  "client user (from the existing install): $ClientUser"
} elseif ($ClientUser -notmatch '\\' -and $ClientUser -notmatch '@') { $ClientUser = "$env:COMPUTERNAME\$ClientUser" }
if (-not $PSBoundParameters.ContainsKey('ClientUser') -and $ClientUser -ieq $me) {
  throw "refusing the elevated admin account '$me' as the client user (it would keep Hyper-V rights). Pass -ClientUser <COMPUTER\user> explicitly:`n  $UsageCmd -ClientUser <COMPUTER\user> -WhatIf"
}
if ($ClientUser -ieq "$env:COMPUTERNAME\$Svc") { throw "-ClientUser must not be the service account $Svc" }
if ([string]::IsNullOrEmpty($NodeExe)) {
  # prefer a node.exe OUTSIDE $Root (step 4 wipes $Root); fall back to the installed one (it is staged to a temp copy first)
  $cmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -and -not $_.Source.StartsWith("$Root\", [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1
  if ($cmd) { $NodeExe = $cmd.Source; "node.exe (from PATH): $NodeExe" }
  elseif (Test-Path -LiteralPath $prevNode -PathType Leaf) { $NodeExe = $prevNode; "node.exe (from the existing install): $NodeExe" }
  else { throw "node.exe not found (it is not on PATH in this shell). Run:`n  $UsageCmd -ClientUser $ClientUser -NodeExe <full path to node.exe> -WhatIf" }
}
$clientSid = Sid $ClientUser                      # throws if the user does not exist
foreach ($f in @($NodeExe, "$Src\vm.mjs", "$Src\vm-base.ps1", "$Src\broker\broker.mjs", "$Src\broker\ops.ps1", "$Src\broker\config.json")) {
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "missing: $f" }
}
if (-not $PSCmdlet.ShouldProcess($Root, 'install the lc VM broker (accounts, Hyper-V rights, files, task)')) { return }

# Stage EVERY source file into a temp dir outside $Root before any destructive step (step 4 wipes $Root, which may hold $NodeExe).
$Stage = Join-Path ([IO.Path]::GetTempPath()) ('lc-broker-stage-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force "$Stage\broker" | Out-Null
Copy-Item -LiteralPath $NodeExe -Destination "$Stage\node.exe" -ErrorAction Stop
Copy-Item -LiteralPath "$Src\vm.mjs", "$Src\vm-base.ps1" -Destination "$Stage\" -ErrorAction Stop
Copy-Item -LiteralPath "$Src\broker\broker.mjs", "$Src\broker\ops.ps1", "$Src\broker\config.json" -Destination "$Stage\broker\" -ErrorAction Stop
& "$Stage\node.exe" --version | Out-Null
if ($LASTEXITCODE -ne 0) { throw "node.exe does not run on its own; pass -NodeExe <path to a standalone node.exe>" }
$RecoverCmd = "$UsageCmd -ClientUser $ClientUser -NodeExe `"$Stage\node.exe`" -VmRoot $VmRoot"
"staged sources in $Stage"

# 1. Hyper-V
$needReboot = $false
$feat = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All
if ($feat.State -ne 'Enabled') {
  'enabling Hyper-V (takes a minute)...'
  $r = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart
  $needReboot = $true
}
$hvActive = [bool](Get-Command Get-VM -ErrorAction SilentlyContinue) -and -not $needReboot

# 2. Service account (random password nobody sees; only Task Scheduler stores it).
# On an UPDATE (account and task already exist) the password is KEPT: the VM login in $Root\data is DPAPI-encrypted
# for this account, and an administrator password reset makes it unreadable (then every VM needs a base rebuild).
# -ResetAccount forces a new password (and a new task registration); the VM login is then lost.
$u = Get-LocalUser -Name $Svc -ErrorAction SilentlyContinue
$taskExists = [bool](Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
$keepAccount = $u -and $taskExists -and -not $ResetAccount
$pwPlain = $null
if ($keepAccount) { Enable-LocalUser -Name $Svc; 'account exists: password kept (VM login stays readable)' }
else {
  $chars = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%*+-=?'
  $bytes = New-Object byte[] 40; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pwPlain = (-join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })) + 'aA9!'
  $pw = ConvertTo-SecureString $pwPlain -AsPlainText -Force
  if ($u) { Set-LocalUser -Name $Svc -Password $pw -PasswordNeverExpires $true; Enable-LocalUser -Name $Svc }
  else { $u = New-LocalUser -Name $Svc -Password $pw -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'lc VM broker (sole Hyper-V administrator)' }
}
$svcSid = (Get-LocalUser -Name $Svc).SID.Value
$ul = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
New-Item -Path $ul -Force | Out-Null
New-ItemProperty -Path $ul -Name $Svc -Value 0 -PropertyType DWord -Force | Out-Null
Set-Rights $svcSid @('SeBatchLogonRight', 'SeDenyInteractiveLogonRight', 'SeDenyRemoteInteractiveLogonRight')
"account: $Svc ($svcSid), batch logon only"

# 3. Hyper-V Administrators = lcvmsvc only
$members = @()
try { $members = @(Get-LocalGroupMember -SID $SID_HVADMINS -ErrorAction Stop) } catch { $members = @() }
foreach ($m in $members) {
  if ($m.SID.Value -ne $svcSid) { Remove-LocalGroupMember -SID $SID_HVADMINS -Member $m.SID.Value; "removed $($m.Name) from Hyper-V Administrators" }
}
if (-not ($members | Where-Object { $_.SID.Value -eq $svcSid })) { Add-LocalGroupMember -SID $SID_HVADMINS -Member $svcSid }
'Hyper-V Administrators: only lcvmsvc'

# 4. Broker folder (fresh every install, so nothing pre-created by another user survives), EXCEPT data\ (the VM
# login; only SYSTEM, Administrators and lcvmsvc could ever write there) unless the account was reset.
Stop-Broker
try {
  if (Test-Path -LiteralPath $Root) {
    Get-ChildItem -LiteralPath $Root -Force | Where-Object { -not ($keepAccount -and $_.Name -eq 'data') } | Remove-Item -Recurse -Force
  }
  foreach ($d in @('', '\app', '\app\broker', '\data', '\work', '\log', '\client')) { New-Item -ItemType Directory -Force "$Root$d" | Out-Null }
  Copy-Item -LiteralPath "$Stage\node.exe" -Destination "$Root\app\node.exe" -ErrorAction Stop
  Copy-Item -LiteralPath "$Stage\vm.mjs", "$Stage\vm-base.ps1" -Destination "$Root\app\" -ErrorAction Stop
  Copy-Item -LiteralPath "$Stage\broker\broker.mjs", "$Stage\broker\ops.ps1", "$Stage\broker\config.json" -Destination "$Root\app\broker\" -ErrorAction Stop
} catch {
  Write-Warning "install failed after the broker folder was cleared: $($_.Exception.Message)"
  Write-Warning "recover by re-running (the staged files are kept): $RecoverCmd"
  throw
}
Remove-Item -Recurse -Force $Stage -ErrorAction SilentlyContinue
# install parameters override the broker limits (0 = keep the shipped value); the broker reads only this admin-owned copy
$bc = Get-Content -Raw "$Root\app\broker\config.json" | ConvertFrom-Json
if ($MemoryMB -gt 0) { $bc.memoryMB = $MemoryMB }
if ($CpuShare -gt 0) { $bc.cpuShare = $CpuShare }
if ($MaxTotalShare -gt 0) { $bc.maxTotalShare = $MaxTotalShare }
if ($Count -gt 0) { $bc.maxVms = $Count }
if ($Admission) { $bc.admission = $Admission }   # 'measured' = adaptive admission + dynamic per-VM CPU limit (rollback: -Admission nominal)
$bc.vmRoot = $VmRoot.Replace('\', '/'); $bc.secureBoot = $SecureBoot
[IO.File]::WriteAllText("$Root\app\broker\config.json", ($bc | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))   # no BOM: node JSON.parse rejects it
& "$Root\app\node.exe" --version | Out-Null
if ($LASTEXITCODE -ne 0) { throw "the copied node.exe does not run on its own; pass -NodeExe <path to a standalone node.exe>" }
Icacls $Root @("*${SID_SYSTEM}:(OI)(CI)F", "*${SID_ADMINS}:(OI)(CI)F", "*${svcSid}:(OI)(CI)RX", "*${clientSid}:(OI)(CI)RX")
Icacls "$Root\data" @("*${SID_SYSTEM}:(OI)(CI)F", "*${SID_ADMINS}:(OI)(CI)F", "*${svcSid}:(OI)(CI)M")
Icacls "$Root\work" @("*${SID_SYSTEM}:(OI)(CI)F", "*${SID_ADMINS}:(OI)(CI)F", "*${svcSid}:(OI)(CI)M")
Icacls "$Root\log" @("*${SID_SYSTEM}:(OI)(CI)F", "*${SID_ADMINS}:(OI)(CI)F", "*${svcSid}:(OI)(CI)M", "*${clientSid}:(OI)(CI)RX")
Icacls "$Root\client" @("*${SID_SYSTEM}:(OI)(CI)F", "*${SID_ADMINS}:(OI)(CI)F", "*${svcSid}:(OI)(CI)M", "*${clientSid}:(OI)(CI)R")
'installed files (SHA-256):'
Get-ChildItem "$Root\app" -Recurse -File | ForEach-Object { '  {0}  {1}' -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash.Substring(0, 16), $_.FullName.Substring($Root.Length + 1) }

# 5. VM storage
if ((Test-Path -LiteralPath $VmRoot) -and ((Get-Item -LiteralPath $VmRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "$VmRoot is a link; remove it first" }
New-Item -ItemType Directory -Force "$VmRoot\iso", "$VmRoot\base" | Out-Null
# (No grant for "NT VIRTUAL MACHINE\Virtual Machines": that group only exists once Hyper-V runs, and Hyper-V gives
# each VM an ACE on its own disk files itself.)
Icacls $VmRoot @("*${SID_SYSTEM}:(OI)(CI)F", "*${SID_ADMINS}:(OI)(CI)F", "*${svcSid}:(OI)(CI)F") -KeepChildAces
# Children may still carry explicit ACEs for the normal user from an older setup: strip that user everywhere.
& icacls.exe $VmRoot /remove:g "*$clientSid" /T /C /Q | Out-Null
& icacls.exe "$VmRoot\iso" /grant "*${clientSid}:(OI)(CI)M" /C /Q | Out-Null
"VM storage: $VmRoot (normal user: no access, except $VmRoot\iso for the Windows ISO)"

# 6. Scheduled task
$action = New-ScheduledTaskAction -Execute "$Root\app\node.exe" -Argument "`"$Root\app\broker\broker.mjs`"" -WorkingDirectory "$Root\app"
$triggers = @(
  (New-ScheduledTaskTrigger -AtStartup),
  # revive it within 5 minutes if it ever exits (a running instance makes this a no-op)
  (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650))
)
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable
if ($pwPlain) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings -User "$env:COMPUTERNAME\$Svc" -Password $pwPlain -RunLevel Limited -Force | Out-Null
  $pwPlain = $null
  "task: $TaskName (runs as $Svc at startup; revived every 5 min if stopped)"
} else { "task: $TaskName kept (same paths; runs as $Svc)" }
if (Get-Command Set-VMHost -ErrorAction SilentlyContinue) { try { Set-VMHost -EnableEnhancedSessionMode $false } catch {} }

if ($needReboot -or -not $hvActive) {
  ''
  'DONE. Reboot now to finish enabling Hyper-V; the broker starts by itself at boot.'
  "After the reboot, as $ClientUser (normal shell): lc vm status"
} else {
  Start-ScheduledTask -TaskName $TaskName
  $ok = $false
  for ($i = 0; $i -lt 30 -and -not $ok; $i++) { Start-Sleep 1; $ok = Test-Path "$Root\client\endpoint.json" }
  ''
  if ($ok) { "DONE. Broker running. As $ClientUser (normal shell): lc vm status" }
  else { "Task registered but the broker did not report in 30 s; check: Get-ScheduledTaskInfo $TaskName (LastTaskResult) and $Root\log" }
}
"Note: sign out and back in as $ClientUser (or reboot) so its old Hyper-V Administrators membership is gone from its logon token."
