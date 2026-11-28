# setup/lib.ps1 - Shared helpers for PowerShell setup (Windows PowerShell 5.1 compatible)

# Logging functions
function Write-Step {
    param(
        [int]$n,
        [string]$title
    )
    Write-Host "[${n}/9] $title" -ForegroundColor Cyan
}

function Write-Info {
    param(
        [string]$msg
    )
    Write-Host "  $msg" -ForegroundColor Gray
}

function Write-Warn2 {
    param(
        [string]$msg
    )
    Write-Host "WARN: $msg" -ForegroundColor Yellow
}

# Action invoker with WhatIf support
function Invoke-Action {
    param(
        [string]$Desc,
        [scriptblock]$Action
    )
    if ($script:WhatIf) {
        Write-Host "WOULD: $Desc"
        return $null
    }
    Write-Host "-> $Desc"
    return & $Action
}

# Get LC home directory
function Get-LcHome {
    if ($script:LcHome) {
        return $script:LcHome
    }
    return Split-Path $PSScriptRoot -Parent
}

# Test if a command exists
function Test-HasCommand {
    param(
        [string]$name
    )
    return (Get-Command $name -ErrorAction SilentlyContinue) -ne $null
}

# Get node major version from path (0 if missing or unparsable)
function Get-NodeMajor {
    param(
        [string]$path
    )
    if (-not $path -or -not (Test-Path $path)) {
        return 0
    }
    try {
        $output = (& $path --version 2>&1 | Out-String).Trim()
        if ($output -match 'v(\d+)\.') {
            return [int]$Matches[1]
        }
    } catch {
        return 0
    }
    return 0
}

# Find a usable node.exe path (major >= 20)
function Find-Node {
    $candidates = @()
    # 1. Get-Command node
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { $candidates += $cmd.Source }
    # 2. ProgramFiles\nodejs\node.exe
    $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe')
    # 3. LcHome\state\node-path.txt
    $stateFile = Join-Path (Get-LcHome) 'state\node-path.txt'
    if (Test-Path $stateFile) {
        $saved = Get-Content $stateFile -Raw -ErrorAction SilentlyContinue
        if ($saved) { $candidates += $saved.Trim() }
    }
    foreach ($p in $candidates) {
        if ((Get-NodeMajor $p) -ge 20) {
            return $p
        }
    }
    return $null
}

# Invoke LC node script
function Invoke-LcNode {
    param(
        [string[]]$LcArgs
    )
    # Returns [pscustomobject]@{ ExitCode; Output = lines of stdout+stderr } (never throws on a non-zero exit).
    $nodePath = Find-Node
    if (-not $nodePath) {
        throw "node.exe not found"
    }
    $scriptPath = Join-Path (Get-LcHome) 'bin\lc.mjs'
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = @(& $nodePath $scriptPath @LcArgs 2>&1 | ForEach-Object { "$_" }) } finally { $ErrorActionPreference = $old }
    [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $out }
}

# Get SHA256 hash of a file
function Get-Sha256 {
    param(
        [string]$file
    )
    $hash = Get-FileHash -Path $file -Algorithm SHA256
    return $hash.Hash.ToLower()
}

# Save file from URL with integrity checks
function Save-File {
    param(
        [string]$Url,
        [string]$Dest,
        [string]$Sha256,
        [long]$SizeBytes
    )
    
    # Check if file already exists and is valid
    if (Test-Path $Dest) {
        $exists = $true
        if ($Sha256) {
            $fileSha256 = Get-Sha256 $Dest
            if ($fileSha256 -ne $Sha256) {
                $exists = $false
            }
        }
        if (-not $exists -and $SizeBytes) {
            $fileSize = (Get-Item $Dest).Length
            if ($fileSize -ne $SizeBytes) {
                $exists = $false
            }
        }
        if ($exists) {
            Write-Host "already present"
            return
        }
    }

    if ($script:WhatIf) {
        Write-Host "WOULD: download $Url -> $Dest"
        return
    }

    $partFile = $Dest + '.part'
    
    # Create parent directory
    $parentDir = Split-Path $Dest -Parent
    if (-not (Test-Path $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }

    # Try curl.exe first
    if (Test-HasCommand curl.exe) {
        Invoke-Action -Desc "download $Url -> $partFile" {
            curl.exe -L --fail --retry 5 --retry-delay 3 -C - -o $partFile $Url
        }
    } else {
        # Fall back to Start-BitsTransfer
        Invoke-Action -Desc "download $Url -> $partFile" {
            Start-BitsTransfer -Source $Url -Destination $partFile
        }
    }

    # Verify integrity
    if ($Sha256) {
        $fileSha256 = Get-Sha256 $partFile
        if ($fileSha256 -ne $Sha256) {
            throw "download corrupt: expected $Sha256, got $fileSha256 ($Url)"
        }
    } elseif ($SizeBytes) {
        $fileSize = (Get-Item $partFile).Length
        if ($fileSize -ne $SizeBytes) {
            throw "download corrupt: expected $SizeBytes, got $fileSize ($Url)"
        }
    }

    # Move to final destination
    Move-Item -Path $partFile -Destination $Dest -Force

    # Clean up part file if it still exists
    if (Test-Path $partFile) {
        Remove-Item $partFile -Force
    }
}

# Get GitHub release asset
function Get-GitHubAsset {
    param(
        [string]$Repo,
        [string]$Tag,
        [string]$Name
    )
    
    if ($env:LC_JOIN_MANIFEST) {
        $manifest = Read-JsonFile $env:LC_JOIN_MANIFEST
        $pinned = @($manifest.runtimes | Where-Object { $_.name -eq $Name -and $_.version -eq $Tag })
        if ($pinned.Count -ne 1 -or $pinned[0].sha256 -notmatch '^[0-9a-f]{64}$') {
            throw "The signed invitation lacks the hash for $Name"
        }
        return $pinned[0]
    }

    $apiUrl = "https://api.github.com/repos/$Repo/releases/tags/$Tag"
    
    $headers = @{
        "User-Agent" = "lc-kit-setup"
    }
    
    $response = Invoke-RestMethod -Uri $apiUrl -Headers $headers -ErrorAction Stop
    
    $asset = $response.assets | Where-Object { $_.name -eq $Name }
    
    if (-not $asset) {
        $available = ($response.assets | Select-Object -First 8).name -join ', '
        throw "release asset not found: $Name in $Repo@$Tag (available: $available)"
    }
    
    return [pscustomobject]@{
        url = $asset.browser_download_url
        sha256 = $(if ($asset.digest -and "$($asset.digest)".StartsWith('sha256:')) { "$($asset.digest)".Substring(7) } else { $null })
        size = $asset.size
    }
}

# Confirm choice with WhatIf support
function Confirm-Choice {
    param(
        [string]$Prompt,
        [bool]$Default = $true
    )
    
    if ($script:Unattended) {
        Write-Host $Prompt -ForegroundColor Gray
        return $Default
    }
    
    $defaultChar = if ($Default) { 'y' } else { 'n' }
    $promptText = "Prompt [$defaultChar/n] "
    $answer = Read-Host $promptText

    if ([string]::IsNullOrWhiteSpace($answer)) {
        return $Default
    }

    return ([char]$answer[0]).ToLower() -eq 'y'
}

# Read JSON file (strips UTF-8 BOM)
function Read-JsonFile {
    param(
        [string]$path
    )
    
    if (-not (Test-Path $path)) {
        return $null
    }
    
    $content = Get-Content -Path $path -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
    if ($content) {
        # Strip UTF-8 BOM if present
        $bom = [string][char]0xFEFF
        if ($content[0] -eq [char]0xFEFF) {   # ordinal test: String.StartsWith is culture-sensitive and treats U+FEFF as ignorable
            $content = $content.Substring($bom.Length)
        }
        return $content | ConvertFrom-Json
    }
    return $null
}

# Write JSON file (UTF-8 without BOM)
function Write-JsonFile {
    param(
        [string]$path,
        [object]$object,
        [int]$Depth = 20
    )
    
    if ($script:WhatIf) {
        Write-Host "WOULD: write JSON to $path"
        return
    }
    
    # Create parent directory if needed
    $parentDir = Split-Path $path -Parent
    if (-not (Test-Path $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    
    $encoding = New-Object System.Text.UTF8Encoding $false
    $json = $object | ConvertTo-Json -Depth $Depth
    [IO.File]::WriteAllText($path, $json, $encoding)
}
