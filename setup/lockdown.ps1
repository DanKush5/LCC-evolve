#Requires -RunAsAdministrator
<#
Run in an ELEVATED PowerShell:
  powershell -NoProfile -ExecutionPolicy Bypass -File <LcHome>\setup\lockdown.ps1 [-WhatIf] [-Remove]

Blocks ALL outbound network for the local-model programs (every .exe in <LcHome>\runtime\llama.cpp plus the paths in
user.json "lockdown.extraPrograms") and stops Windows Error Reporting from uploading their crash dumps. Loopback
(127.0.0.1) traffic is not affected by these rules, so lc keeps working. Safe to re-run: our rules (display name
prefix "lc-lockdown") are replaced. -Remove deletes the rules and the WER exclusions that this script added.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$LcHome = (Split-Path -Parent $PSScriptRoot),
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$Prefix = 'lc-lockdown'
$wer = 'HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting\ExcludedApplications'

# Programs: all llama.cpp executables plus extras from the user's settings (absolute paths only).
$programs = @()
$llama = Join-Path $LcHome 'runtime\llama.cpp'
if (Test-Path -LiteralPath $llama) { $programs += @(Get-ChildItem -LiteralPath $llama -Filter *.exe -File | ForEach-Object { $_.FullName }) }
$userJson = Join-Path $LcHome 'user.json'
if (Test-Path -LiteralPath $userJson) {
  try {
    $u = Get-Content -LiteralPath $userJson -Raw | ConvertFrom-Json
    if ($u.lockdown -and $u.lockdown.extraPrograms) { $programs += @($u.lockdown.extraPrograms | Where-Object { $_ -and [IO.Path]::IsPathRooted($_) }) }
  } catch { Write-Warning "could not read $userJson : $($_.Exception.Message)" }
}

# Always clear our previous rules first.
$old = @(Get-NetFirewallRule -DisplayName "$Prefix*" -ErrorAction SilentlyContinue)
if ($old.Count -and $PSCmdlet.ShouldProcess("$($old.Count) existing rule(s)", 'remove')) { $old | Remove-NetFirewallRule }

if ($Remove) {
  if (Test-Path $wer) {
    foreach ($p in $programs) {
      $n = Split-Path -Leaf $p
      if ((Get-ItemProperty -Path $wer -Name $n -ErrorAction SilentlyContinue) -and $PSCmdlet.ShouldProcess($n, 'remove WER exclusion')) { Remove-ItemProperty -Path $wer -Name $n }
    }
  }
  "lockdown removed ($($old.Count) rule(s))"
  return
}

if (-not $programs.Count) { Write-Warning "no programs found under $llama (run setup.ps1 first); nothing to block"; return }

foreach ($p in $programs) {
  $rel = if ($p.StartsWith($LcHome, [StringComparison]::OrdinalIgnoreCase)) { $p.Substring($LcHome.Length).TrimStart([char]92) } else { $p }
  if ($PSCmdlet.ShouldProcess($p, 'block outbound network')) {
    New-NetFirewallRule -DisplayName "$Prefix $rel" -Direction Outbound -Action Block -Program $p -Profile Any | Out-Null
  }
}
# Never -Force an existing key: it would wipe its values.
if (-not (Test-Path $wer) -and $PSCmdlet.ShouldProcess($wer, 'create key')) { New-Item -Path $wer -Force | Out-Null }
foreach ($p in $programs) {
  if ($PSCmdlet.ShouldProcess((Split-Path -Leaf $p), 'exclude from Windows Error Reporting')) {
    New-ItemProperty -Path $wer -Name (Split-Path -Leaf $p) -Value 1 -PropertyType DWord -Force | Out-Null
  }
}
"lockdown: $($programs.Count) outbound block rule(s), $($programs.Count) WER exclusion(s)"
