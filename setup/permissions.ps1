# setup/permissions.ps1 - Permission management for Claude Code and Codex
# Dot-sourced by setup.ps1 AFTER setup/lib.ps1

function ConvertTo-LcHashtable {
    # Read-JsonFile may return PSCustomObject trees; the merge code needs hashtables (ContainsKey, Remove, new keys)
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [System.Collections.IDictionary]) {
        $h = @{}
        foreach ($k in $Value.Keys) { $h[$k] = ConvertTo-LcHashtable $Value[$k] }
        return $h
    }
    if ($Value -is [System.Management.Automation.PSCustomObject]) {
        $h = @{}
        foreach ($p in $Value.PSObject.Properties) { $h[$p.Name] = ConvertTo-LcHashtable $p.Value }
        return $h
    }
    if ($Value -is [System.Array]) {
        return ,@($Value | ForEach-Object { ConvertTo-LcHashtable $_ })
    }
    return $Value
}

function Get-ClaudeSettingsFragment {
    # Permission rules lc-kit adds to Claude Code user settings (Read/Edit/Write rule syntax).
    # $AllowSh: 'lc sh -- <cmd>' runs ANY shell command, so allowing it without a prompt also bypasses the Read deny
    # rules below. Default: it stays behind an 'ask' rule (deny/ask win over allow in Claude Code).
    param([Parameter(Mandatory = $true)][string]$LcHome, [bool]$AllowSh = $false)
    $h = $LcHome.Replace([string][char]92, '/')
    $readWriteDeny = @("$h/secrets/**", "$h/models/**", 'C:/ProgramData/lc-vmbroker/data/**', 'C:/ProgramData/lc-vmbroker/app/**')
    $writeOnlyDeny = @("$h/user.json", "$h/state/**", "$h/runtime/**")
    $deny = @()
    foreach ($p in $readWriteDeny) { $deny += "Read($p)"; $deny += "Edit($p)"; $deny += "Write($p)" }
    foreach ($p in $writeOnlyDeny) { $deny += "Edit($p)"; $deny += "Write($p)" }
    $allow = @('Bash(lc *)', 'Bash(lc)', "Bash($h/bin/lc *)", "Bash(node $h/bin/lc.mjs *)")
    $ask = @()
    if (-not $AllowSh) { $ask = @('Bash(lc sh *)', "Bash($h/bin/lc sh *)", "Bash(node $h/bin/lc.mjs sh *)") }
    return @{ permissions = @{ allow = $allow; deny = $deny; ask = $ask } }
}

function Backup-LcFile {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) {
        $dest = "$Path.lc-backup-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
        Invoke-Action -Desc "back up $Path -> $dest" -Action { Copy-Item -LiteralPath $Path -Destination $dest -Force }
    }
}

function Merge-ClaudeSettings {
    # Appends missing rules (existing entries and order untouched); records ONLY the newly added entries.
    param([Parameter(Mandatory = $true)][string]$LcHome, [string]$SettingsPath = "$env:USERPROFILE\.claude\settings.json")
    if (-not (Confirm-Choice -Prompt "Add lc permission rules (deny secrets/models/state, allow 'lc' commands) to $SettingsPath?" -Default $true)) { return $false }
    $allowSh = Confirm-Choice -Prompt "Also run 'lc sh' (any test/build shell command) WITHOUT asking? Needed for unattended leads; it can read anything you can." -Default $false
    $fragment = Get-ClaudeSettingsFragment -LcHome $LcHome -AllowSh $allowSh
    $cur = ConvertTo-LcHashtable (Read-JsonFile $SettingsPath)
    if ($null -eq $cur) { $cur = @{} }
    if (-not ($cur['permissions'] -is [hashtable])) { $cur['permissions'] = @{} }
    $perm = $cur['permissions']
    $added = @{ allow = @(); deny = @(); ask = @() }
    foreach ($kind in 'allow', 'deny', 'ask') {
        $existing = @(); if ($perm.ContainsKey($kind) -and $null -ne $perm[$kind]) { $existing = @($perm[$kind]) }
        foreach ($e in $fragment.permissions[$kind]) {
            if ($existing -notcontains $e) { $existing += $e; $added[$kind] += $e }
        }
        $perm[$kind] = @($existing)
    }
    if ($added.allow.Count -eq 0 -and $added.deny.Count -eq 0 -and $added.ask.Count -eq 0) { Write-Info 'lc permission rules already present'; return $true }
    Backup-LcFile $SettingsPath
    Invoke-Action -Desc "write $SettingsPath (+$($added.allow.Count) allow, +$($added.deny.Count) deny, +$($added.ask.Count) ask rules)" -Action { Write-JsonFile $SettingsPath $cur }
    $statePath = Join-Path $LcHome 'state\permissions-added.json'
    $state = ConvertTo-LcHashtable (Read-JsonFile $statePath)
    if ($null -eq $state) { $state = @{} }
    if (-not ($state['claude'] -is [hashtable])) { $state['claude'] = @{ allow = @(); deny = @(); ask = @() } }
    foreach ($kind in 'allow', 'deny', 'ask') {
        $rec = @(); if ($null -ne $state['claude'][$kind]) { $rec = @($state['claude'][$kind]) }
        foreach ($e in $added[$kind]) { if ($rec -notcontains $e) { $rec += $e } }
        $state['claude'][$kind] = @($rec)
    }
    Invoke-Action -Desc "record added rules in $statePath" -Action { Write-JsonFile $statePath $state }
    return $true
}

function Remove-ClaudeSettings {
    # Removes only the entries recorded as added by Merge-ClaudeSettings.
    param([Parameter(Mandatory = $true)][string]$LcHome, [string]$SettingsPath = "$env:USERPROFILE\.claude\settings.json")
    $statePath = Join-Path $LcHome 'state\permissions-added.json'
    $state = ConvertTo-LcHashtable (Read-JsonFile $statePath)
    if ($null -eq $state -or -not ($state['claude'] -is [hashtable])) { Write-Info 'nothing to remove'; return $true }
    $cur = ConvertTo-LcHashtable (Read-JsonFile $SettingsPath)
    if ($null -ne $cur -and $cur['permissions'] -is [hashtable]) {
        $perm = $cur['permissions']
        foreach ($kind in 'allow', 'deny', 'ask') {
            if ($perm.ContainsKey($kind) -and $null -ne $perm[$kind] -and $null -ne $state['claude'][$kind]) {
                $drop = @($state['claude'][$kind])
                $keep = @(@($perm[$kind]) | Where-Object { $drop -notcontains $_ })
                if ($keep.Count -eq 0) { $perm.Remove($kind) } else { $perm[$kind] = $keep }
            }
        }
        if ($perm.Count -eq 0) { $cur.Remove('permissions') }
        Backup-LcFile $SettingsPath
        Invoke-Action -Desc "write $SettingsPath (lc rules removed)" -Action { Write-JsonFile $SettingsPath $cur }
    }
    $state.Remove('claude')
    Invoke-Action -Desc "update $statePath" -Action { Write-JsonFile $statePath $state }
    return $true
}

function Get-CodexConfigSnippet {
    <#
    .SYNOPSIS
        Returns TOML text block for Codex configuration
    #>
    $snippet = @'
# >>> lc-kit >>>
# Codex config reference: https://developers.openai.com/codex/config-basic
approval_policy = "on-request"
sandbox_mode = "workspace-write"

# Dotted key keeps every line top-level (a [table] here would swallow keys appended after it)
sandbox_workspace_write.network_access = false
# Paths agents must not read (secrets, models, user.json):
#   - <LcHome>/secrets/**
#   - <LcHome>/models/**
#   - <LcHome>/user.json
# Note: Codex has no per-path deny rules, so secrets/ protection relies on the sandbox plus the folder ACL guidance in docs/SETUP.md
# <<< lc-kit <<<
'@

    return $snippet
}

function Install-CodexConfig {
    <#
    .SYNOPSIS
        Installs or updates Codex configuration in config.toml
    .PARAMETER LcHome
        Path to lc home (repo root)
    .PARAMETER ConfigPath
        Path to Codex config.toml (default: $env:USERPROFILE\.codex\config.toml)
    #>
    param(
        [Parameter(Mandatory=$true)]
        [string]$LcHome,
        [string]$ConfigPath = "$env:USERPROFILE\.codex\config.toml"
    )

    # Get the snippet
    $snippet = Get-CodexConfigSnippet

    # Confirm with user
    $confirm = Confirm-Choice -Prompt "Add lc configuration to $ConfigPath?" -Default $true

    if (-not $confirm) {
        return $false
    }

    # Check for existing marker block
    $existing = Get-Content $ConfigPath -Raw -Encoding utf8 -ErrorAction SilentlyContinue
    if ($null -eq $existing) { $existing = '' }

    # Strip any previous lc-kit block (multi-line: needs (?s)), then check the rest for conflicts
    $outside = [regex]::Replace($existing, '(?s)\s*# >>> lc-kit >>>.*?# <<< lc-kit <<<\r?\n?', '')
    if ($outside -match '(?m)^\s*(approval_policy|sandbox_mode)\s*=') {
        Write-Warn2 "Warning: File already defines top-level approval_policy or sandbox_mode outside our markers (TOML duplicate keys are errors). Skipping."
        return $false
    }

    # Top-level keys must come BEFORE any [table] header, so the block goes first
    $content = $snippet + "`n" + $outside.TrimStart()

    # Backup if exists
    if (Test-Path $ConfigPath) {
        Invoke-Action -Desc "Backup $ConfigPath" -Action {
            $timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
            $backupPath = "$ConfigPath.lc-backup-$timestamp"
            Copy-Item $ConfigPath $backupPath -Force
        }
    }

    # Write back
    Invoke-Action -Desc "Update $ConfigPath" -Action {
        [System.IO.File]::WriteAllText($ConfigPath, $content, (New-Object System.Text.UTF8Encoding($false)))
    }

    # Record addition
    $statePath = "$LcHome\state\permissions-added.json"
    $state = ConvertTo-LcHashtable (Read-JsonFile $statePath)
    if ($null -eq $state) {
        $state = @{}
    }

    $state.codex = $true

    Invoke-Action -Desc "Update $statePath" -Action {
        Write-JsonFile -Path $statePath -Object $state
    }

    return $true
}

function Remove-CodexConfig {
    <#
    .SYNOPSIS
        Removes lc configuration marker block from config.toml
    .PARAMETER LcHome
        Path to lc home (repo root)
    .PARAMETER ConfigPath
        Path to Codex config.toml
    #>
    param(
        [Parameter(Mandatory=$false)]
        [string]$LcHome = (Get-LcHome),
        [string]$ConfigPath = "$env:USERPROFILE\.codex\config.toml"
    )

    $originalContent = Get-Content $ConfigPath -Raw -Encoding utf8 -ErrorAction SilentlyContinue
    if ($null -eq $originalContent) { return $true }

    # Remove marker block (multi-line: needs (?s)) and surrounding blank lines
    $content = [regex]::Replace($originalContent, '(?s)\s*# >>> lc-kit >>>.*?# <<< lc-kit <<<\r?\n?', '').Trim()

    if ($content -ne $originalContent.Trim()) {
        Invoke-Action -Desc "Update $ConfigPath" -Action {
            [System.IO.File]::WriteAllText($ConfigPath, $content, (New-Object System.Text.UTF8Encoding($false)))
        }
    }

    $statePath = "$LcHome\state\permissions-added.json"
    $state = ConvertTo-LcHashtable (Read-JsonFile $statePath)
    if ($null -ne $state) {
        $state.codex = $false
        Invoke-Action -Desc "Update $statePath" -Action {
            Write-JsonFile -Path $statePath -Object $state
        }
    }

    return $true
}
