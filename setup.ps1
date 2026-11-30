<#
lc-kit first-time setup (Windows 10/11, no admin needed). Run from the repo folder:

  powershell -ExecutionPolicy Bypass -File setup.ps1 [options]

Options:
  -Skip <names>     comma list of steps to skip: Prereqs, Profile, Runtime, Models, Browser, Install, Permissions, Vm, Finish
  -Unattended       no questions, take the defaults (profile anthropic, best model for your GPU; installs nothing
                    that needs consent: winget/CLI installs, Claude/Codex settings merge are asked with their default)
  -WhatIf           print the plan, change nothing, download nothing
  -Profile <name>   single | worker | orchestrator (legacy provider names anthropic, openai, and google also work)          -Model <id>   a key of config\models.json
  -Step <names>     run only these steps (same names as -Skip), e.g. -Profile single -Step Install
  -ClaudeMd yes|no  write the marked manager-tier block into ~/.claude/CLAUDE.md (default: ask; unattended: no)
  -StatusLine yes|no  add the usage-gauge status line to ~/.claude/settings.json (single role; default: ask; unattended: no)
  -Force            replace a skill folder or agent file you changed yourself (a backup is kept)
  -Uninstall [-Purge]   remove PATH entry, rendered skills, settings added by setup; -Purge also user.json/models/runtime
Every step is idempotent: re-run the script any time (see docs\SETUP.md).
#>
[CmdletBinding()]
param(
  [string[]]$Skip = @(),
  [switch]$Unattended,
  [switch]$WhatIf,
  [string]$Profile = '',
  [string]$Model = '',
  [switch]$Uninstall,
  [switch]$Purge,
  [string[]]$Step = @(),
  [ValidateSet('', 'yes', 'no')][string]$ClaudeMd = '',
  [ValidateSet('', 'yes', 'no')][string]$StatusLine = '',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$script:LcHome = $PSScriptRoot
$script:WhatIf = [bool]$WhatIf
$script:Unattended = [bool]$Unattended
$script:ProfileArg = $Profile
$script:InstallRole = ''
if ($Profile -in 'single','worker','orchestrator') { $script:InstallRole = $Profile; $script:ProfileArg = $env:LC_SETUP_PROVIDER }
$script:ModelArg = $Model
$script:Purge = [bool]$Purge
$script:ClaudeMdArg = $ClaudeMd
$script:StatusLineArg = $StatusLine
$script:ForceArg = [bool]$Force
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

. (Join-Path $PSScriptRoot 'setup\lib.ps1')
. (Join-Path $PSScriptRoot 'setup\permissions.ps1')
. (Join-Path $PSScriptRoot 'setup\steps-prereq.ps1')
. (Join-Path $PSScriptRoot 'setup\steps-download.ps1')
. (Join-Path $PSScriptRoot 'setup\steps-install.ps1')

$known = 'Prereqs', 'Profile', 'Runtime', 'Models', 'Browser', 'Install', 'Permissions', 'Vm', 'Finish'
$skipSet = @($Skip | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($s in $skipSet) {
  if ($known -notcontains $s) { throw "unknown step '$s' in -Skip. Valid: $($known -join ', ')" }
}

$existing = Read-JsonFile (Join-Path $script:LcHome 'user.json')
if (-not $script:InstallRole -and -not $Uninstall) {
  if ($existing -and $existing.fleet.enabled -and $existing.fleet.useLocal -eq $false) { $script:InstallRole = 'orchestrator' }
  elseif ($existing -and $null -ne $existing.worker) { $script:InstallRole = 'worker' }
  elseif (-not $existing -and -not $Unattended -and -not $WhatIf) {
    $answer = Read-Host 'Install role: single, orchestrator (no local model), or worker [single]'
    if ($answer -and $answer -notin 'single','worker','orchestrator') { throw 'Choose single, worker or orchestrator.' }
    $script:InstallRole = if ($answer) { $answer } else { 'single' }
  }
}
if ($existing.profile -and -not $script:ProfileArg) { $script:ProfileArg = $existing.profile }
$onlySet = @($Step | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($s in $onlySet) { if ($known -notcontains $s) { throw "unknown step '$s' in -Step. Valid: $($known -join ', ')" } }
if ($onlySet.Count -gt 0) { $skipSet += @($known | Where-Object { $onlySet -notcontains $_ }) }
if ($script:InstallRole -eq 'orchestrator') { $skipSet += 'Models','Runtime','Vm' }
if ($script:InstallRole -eq 'worker') { $skipSet += 'Permissions','Browser','Vm' }
if ($Uninstall) {
  Write-Step 1 'Uninstall'
  Invoke-Uninstall -Purge:$script:Purge
  return
}

function Step-Vm {
  $vmScript = Join-Path $script:LcHome 'setup\vm.ps1'
  Write-Info 'Optional: Hyper-V test VMs (needs Windows Pro/Enterprise, one admin prompt, a reboot).'
  Write-Info 'The broker removes YOUR account from Hyper-V Administrators so agents cannot touch Hyper-V (see vm\README.md).'
  if (-not (Confirm-Choice -Prompt 'Set up the VM broker now?' -Default $false)) { Write-Info "skipped; later: powershell -ExecutionPolicy Bypass -File `"$vmScript`" (elevated)"; return }
  $argList = "-NoProfile -ExecutionPolicy Bypass -File `"$vmScript`""
  Invoke-Action -Desc "run elevated: powershell $argList" -Action { Start-Process powershell -Verb RunAs -ArgumentList $argList -Wait }
}

$steps = @(
  @{ n = 'Prereqs';     t = 'Prerequisites (Node, git, GPU)';          f = { Step-Prereqs } },
  @{ n = 'Profile';     t = 'Provider profile and local model';        f = { Step-Profile } },
  @{ n = 'Runtime';     t = 'llama.cpp runtime';                       f = { Step-LlamaCpp } },
  @{ n = 'Models';      t = 'Model download';                          f = { Step-Model } },
  @{ n = 'Browser';     t = 'Browser test tools';                      f = { Step-Browser } },
  @{ n = 'Install';     t = 'API key, PATH, skills';                   f = { Step-Install } },
  @{ n = 'Permissions'; t = 'Agent permission rules (asks first)';     f = { Step-Permissions } },
  @{ n = 'Vm';          t = 'Test VMs (optional, admin)';              f = { Step-Vm } },
  @{ n = 'Finish';      t = 'Quick calibration and GUI';               f = { Step-Finish } }
)
# Steps that need the choices made by Prereqs/Profile get them from the saved config when those two are skipped.
# Steps 3+ need the choices from Prereqs/Profile; when those are skipped take them from user.json / defaults.
$uj = Read-JsonFile (Join-Path $script:LcHome 'user.json')
if (-not $script:ModelId) { $script:ModelId = if ($uj -and $uj.server -and $uj.server.model) { [string]$uj.server.model } else { 'ornith-1.5-9b' } }
if (-not $script:Backend) { $script:Backend = if ($uj -and $uj.server -and $uj.server.backend -and $uj.server.backend -ne 'auto') { [string]$uj.server.backend } else { 'cpu' } }
if (-not $script:Harness) { $script:Harness = if ($uj -and $uj.profile -eq 'openai') { 'codex' } elseif ($uj -and $uj.profile -eq 'google') { 'agy' } else { 'claude-code' } }
$i = 0
foreach ($s in $steps) {
  $i++
  Write-Step $i $s.t
  if ($skipSet -contains $s.n) { Write-Info "skipped (-Skip $($s.n))"; continue }
  try { & $s.f }
  catch { Write-Warn2 "step $($s.n) failed: $($_.Exception.Message)"; Write-Info "fix it and re-run: setup.ps1 (finished steps are skipped quickly) or -Skip $($s.n)"; if ($script:Unattended -or $s.n -in 'Prereqs', 'Profile') { throw } }
}
Write-Host ''
Write-Host 'setup finished.' -ForegroundColor Green
