# Run from an elevated Windows PowerShell terminal. Only requested changes are applied.
[CmdletBinding()]
param(
    [ValidateSet('worker','orchestrator')][string]$Role = 'worker',
    [System.Net.IPAddress]$Peer,
    [ValidateRange(1,65535)][int]$Port = 8090,
    [switch]$Firewall,
    [switch]$StartAtBoot,
    [string]$WorkerAccount,
    [ValidateSet('Keep','Disable','Enable')][string]$HardwareWake = 'Keep'
)
$ErrorActionPreference = 'Stop'
if ($Firewall) {
    if (-not $Peer) { throw 'Supply the peer LAN IP with -Peer.' }
    $name = "LC fleet $Role $($Peer.IPAddressToString) port $Port"
    $rule = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
    if (-not $rule) {
        New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Profile Private -Protocol TCP -LocalPort $Port -RemoteAddress $Peer.IPAddressToString
    } else { Enable-NetFirewallRule -DisplayName $name }
}
if ($HardwareWake -ne 'Keep') {
    $adapters = @(Get-NetAdapter -Physical)
    if (-not $adapters.Count) { throw 'No physical adapters detected. Check firmware wake settings.' }
    foreach ($adapter in $adapters) {
        $config = Get-NetAdapterPowerManagement -Name $adapter.Name
        if ($HardwareWake -eq 'Disable') {
            $params = @{}
            if ($config.WakeOnMagicPacket -eq 'Enabled') { $params['WakeOnMagicPacket'] = 'Disabled' }
            if ($config.WakeOnPattern -eq 'Enabled') { $params['WakeOnPattern'] = 'Disabled' }
            if ($params.Count) { Set-NetAdapterPowerManagement -Name $adapter.Name @params }
        } elseif ($config.WakeOnMagicPacket -ne 'Unsupported') {
            Set-NetAdapterPowerManagement -Name $adapter.Name -WakeOnMagicPacket Enabled
        }
        Get-NetAdapterPowerManagement -Name $adapter.Name | Format-Table Name,WakeOnMagicPacket,WakeOnPattern
    }
    Write-Host 'Check firmware / BIOS for additional wake settings, including wake from shutdown.'
}

if ($StartAtBoot) {
    if ($Role -ne 'worker' -or -not $WorkerAccount) { throw 'Supply the worker account with -WorkerAccount.' }
    $kit = Split-Path $PSScriptRoot -Parent
    $cli = Join-Path $kit 'bin\lc.mjs'
    $savedNode = Join-Path $kit 'state\node-path.txt'
    $node = if (Test-Path $savedNode) { (Get-Content $savedNode -Raw).Trim() } else { (Get-Command node.exe).Source }
    if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $cli)) { throw 'Install the worker components before registering startup.' }
    $task = New-ScheduledTaskAction -Execute $node -Argument ('"' + $cli + '" worker run --no-gui') -WorkingDirectory $kit
    $principal = New-ScheduledTaskPrincipal -UserId $WorkerAccount -LogonType S4U -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable
    Register-ScheduledTask -TaskName 'LC fleet worker' -Action $task -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $principal -Settings $settings -Force | Out-Null
    Write-Host 'Worker registered for Windows startup. Its local dashboard opens at sign-in.'
}
