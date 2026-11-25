#Requires -RunAsAdministrator
<#
Optional, ADMIN: installs the lc VM broker (Hyper-V) with the settings from the effective lc config (vm.* in
config/defaults.json, overridden by user.json). Run from an elevated PowerShell started by the NORMAL user account
that will use lc (that account becomes the broker's only client and LOSES Hyper-V rights):

  powershell -NoProfile -ExecutionPolicy Bypass -File <LcHome>\setup\vm.ps1 [-WhatIf] [-Uninstall [-RemoveVms]] [-ResetAccount]

Details and the security model: vm\README.md. Next steps after this script: reboot if it says so, then as the normal
user `lc vm status` and `lc vm base --iso <Windows ISO in <vmRoot>\iso>`.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$LcHome = (Split-Path -Parent $PSScriptRoot),
  [string]$ClientUser = "$env:COMPUTERNAME\$env:USERNAME",
  [string]$NodeExe = '',
  [switch]$Uninstall,
  [switch]$RemoveVms,
  [switch]$ResetAccount
)
$ErrorActionPreference = 'Stop'

function Read-Json([string]$p) {
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  $t = [IO.File]::ReadAllText($p)
  if ($t.Length -and $t[0] -eq [char]0xFEFF) { $t = $t.Substring(1) }
  if ($t.Trim()) { return ($t | ConvertFrom-Json) }
  return $null
}
# vm.* = defaults, overridden by user.json (profile/calibration layers never touch vm)
$vm = @{}
$d = Read-Json (Join-Path $LcHome 'config\defaults.json')
if ($d -and $d.vm) { foreach ($p in $d.vm.PSObject.Properties) { $vm[$p.Name] = $p.Value } }
$u = Read-Json (Join-Path $LcHome 'user.json')
if ($u -and $u.vm) { foreach ($p in $u.vm.PSObject.Properties) { $vm[$p.Name] = $p.Value } }

$installer = Join-Path $LcHome 'vm\broker\install-broker.ps1'
if (-not (Test-Path -LiteralPath $installer)) { throw "missing $installer (is -LcHome the lc-kit folder?)" }
if ($ClientUser -match '^[^\\]+\\(Administrator|SYSTEM)$') { throw "-ClientUser '$ClientUser' is not the normal account that runs lc; pass -ClientUser <PC\user>" }

$a = @{ ClientUser = $ClientUser }
if ($NodeExe) { $a.NodeExe = $NodeExe }
if ($Uninstall) { $a.Uninstall = $true; if ($RemoveVms) { $a.RemoveVms = $true } }
else {
  if ($ResetAccount) { $a.ResetAccount = $true }
  if ($vm.vmRoot) { $a.VmRoot = ([string]$vm.vmRoot).Replace('/', [string][char]92) }
  if ($vm.memoryMB) { $a.MemoryMB = [int]$vm.memoryMB }
  if ($vm.cpuShare) { $a.CpuShare = [double]$vm.cpuShare }
  if ($vm.maxTotalShare) { $a.MaxTotalShare = [double]$vm.maxTotalShare }
  if ($vm.count) { $a.Count = [int]$vm.count }
  $a.SecureBoot = [bool]$vm.secureBoot
}
if ($WhatIfPreference) { $a.WhatIf = $true }
Write-Host "install-broker.ps1 parameters: $(($a.GetEnumerator() | Sort-Object Name | ForEach-Object { '-' + $_.Name + '=' + $_.Value }) -join ' ')"
& $installer @a
