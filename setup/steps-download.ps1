# steps-download.ps1 - Functions dot-sourced by setup.ps1
# PowerShell 5.1, plain ASCII, no hardcoded user paths, no top-level side effects

function Step-LlamaCpp {
    $LcHome = Get-LcHome
    $Repo = Read-JsonFile (Join-Path $LcHome 'config\defaults.json') | Select-Object -ExpandProperty downloads | Select-Object -ExpandProperty llamaCppRepo
    $Tag = Read-JsonFile (Join-Path $LcHome 'config\defaults.json') | Select-Object -ExpandProperty downloads | Select-Object -ExpandProperty llamaCppTag
    
    $RuntimePath = Join-Path $LcHome 'runtime\llama.cpp'
    $MarkerPath = Join-Path $LcHome 'runtime\llama.cpp\.lc-version'
    $ServerPath = Join-Path $RuntimePath 'llama-server.exe'
    $DlDir = Join-Path $LcHome 'runtime\_dl'
    $NewDir = Join-Path $LcHome 'runtime\llama.cpp.new'
    $TempDlDir = Join-Path $DlDir '_temp'
    
    # Check if already installed and valid
    if (Test-Path $MarkerPath) {
        $existing = Get-Content $MarkerPath
        $existingParts = $existing -split ' '
        $existingTag = $existingParts[0]
        $existingBackend = $existingParts[1]
        $existingCudaPair = $existingParts[2]
        
        # Check if llama-server.exe exists AND marker matches current config
        if ((Test-Path $ServerPath) -and ($existingTag -eq $Tag) -and ($existingBackend -eq $script:Backend)) {
            Write-Info "llama.cpp $existingTag already installed"
            return
        }
    }
    
    # Determine variant
    $IsCuda = ($script:Backend -eq 'cuda')
    $CudaVersion = if ($script:Gpu) { [double]($script:Gpu.CudaVersion -replace '[^\d\.]', '') } else { 0 }
    
    if ($IsCuda) {
        # Pick by driver MAJOR version: CUDA minor-version compatibility lets a 13.5 build run on any 13.x driver
        # (verified: 13.0/13.1 runtime on a driver reporting 13.3). A 12.x driver gets the 12.4 build; Blackwell GPUs
        # with a 12.x driver below 12.8 were already sent to the CPU backend by Step-Prereq.
        if ($CudaVersion -ge 13) {
            $LlamaAssetName = "llama-$Tag-bin-win-cuda-13.5-x64.zip"
            $CudartAssetName = "cudart-llama-bin-win-cuda-13.5-x64.zip"
        } else {
            $LlamaAssetName = "llama-$Tag-bin-win-cuda-12.4-x64.zip"
            $CudartAssetName = "cudart-llama-bin-win-cuda-12.4-x64.zip"
        }
    } else {
        $LlamaAssetName = "llama-$Tag-bin-win-cpu-x64.zip"
        $CudartAssetName = $null
    }
    
    # Get assets
    $LlamaAsset = Get-GitHubAsset -Repo $Repo -Tag $Tag -Name $LlamaAssetName
    if ($CudartAssetName) {
        $CudartAsset = Get-GitHubAsset -Repo $Repo -Tag $Tag -Name $CudartAssetName
    }
    
    # Create temp dir first
    Invoke-Action -Desc "Creating extraction directory" -Action {
        New-Item -ItemType Directory -Path $TempDlDir -Force | Out-Null
        New-Item -ItemType Directory -Path $NewDir -Force | Out-Null
    }
    
    # Check free space for runtime downloads (model is checked in Step-Model)
    $RuntimeNeed = [long]$LlamaAsset.size
    if ($CudartAsset) { $RuntimeNeed += [long]$CudartAsset.size }
    $RuntimeNeed += 1GB
    $RuntimeDrive = New-Object System.IO.DriveInfo ([System.IO.Path]::GetPathRoot($LcHome))
    if ($RuntimeDrive.AvailableFreeSpace -lt $RuntimeNeed) {
        throw "not enough free disk space on $($RuntimeDrive.Name): need $([math]::Round($RuntimeNeed / 1GB, 2)) GB for llama.cpp, have $([math]::Round($RuntimeDrive.AvailableFreeSpace / 1GB, 2)) GB"
    }

    # Download llama.cpp
    $LlamaDest = Join-Path $TempDlDir $LlamaAssetName
    Save-File -Url $LlamaAsset.url -Dest $LlamaDest -Sha256 $LlamaAsset.sha256 -SizeBytes $LlamaAsset.size
    
    # Download cudart if needed
    if ($CudartAssetName) {
        $CudartDest = Join-Path $TempDlDir $CudartAssetName
        Save-File -Url $CudartAsset.url -Dest $CudartDest -Sha256 $CudartAsset.sha256 -SizeBytes $CudartAsset.size
    }
    
    # Extract llama.cpp
    Invoke-Action -Desc "Extracting llama.cpp" -Action {
        Expand-Archive -Path $LlamaDest -DestinationPath $NewDir -Force
    }
    
    # Extract cudart into the same folder
    if ($CudartAssetName) {
        Invoke-Action -Desc "Extracting cudart" -Action {
            Expand-Archive -Path $CudartDest -DestinationPath $NewDir -Force
        }
    }
    
    # Verify llama-server.exe exists (skipped under WhatIf: nothing was extracted)
    $ServerNew = Join-Path $NewDir 'llama-server.exe'
    if (-not $script:WhatIf -and -not (Test-Path $ServerNew)) {
        throw "llama-server.exe not found in extraction"
    }

    # Swap: move current runtime aside (if any), then move new extraction into place
    Invoke-Action -Desc "Swapping llama.cpp installation" -Action {
        $OldPath = Join-Path $LcHome 'runtime\llama.cpp.old'
        if (Test-Path $OldPath) {
            Remove-Item -Path $OldPath -Recurse -Force
        }
        if (Test-Path $RuntimePath) {
            Rename-Item -Path $RuntimePath -NewName 'llama.cpp.old'
        }
        Move-Item -Path $NewDir -Destination $RuntimePath
    }
    
    # Write marker
    Invoke-Action -Desc "Writing version marker" -Action {
        $CudaPair = if ($CudartAssetName) { $CudartAssetName -replace '\.zip$', '' } else { 'none' }
        $MarkerContent = "$Tag $script:Backend $CudaPair"
        Set-Content -Path $MarkerPath -Value $MarkerContent
    }
    
    # Cleanup temp dir
    Invoke-Action -Desc "Cleaning up temp directory" -Action {
        if (Test-Path $TempDlDir) {
            Remove-Item -Path $TempDlDir -Recurse -Force
        }
    }
    
    # Run version check
    Invoke-Action -Desc "Checking llama-server version" -Action {
        $Output = & $ServerPath --version
        Write-Info $Output
    }
}

function Step-Model {
    $LcHome = Get-LcHome
    $ModelsDir = Join-Path $LcHome 'models'
    $ModelConfigPath = Join-Path $LcHome 'config\models.json'
    $ModelConfig = Read-JsonFile $ModelConfigPath
    
    # Get model entry
    $ModelEntry = $null
    if ($ModelConfig) { $ModelEntry = $ModelConfig.PSObject.Properties[$script:ModelId].Value }
    if (-not $ModelEntry) {
        throw "Model $script:ModelId not found in config"
    }
    
    $ModelSizeBytes = $ModelEntry.sizeBytes
    $ModelUrl = $ModelEntry.url
    $ModelSha256 = $ModelEntry.sha256
    
    # Check disk space
    $ModelDest = Join-Path $ModelsDir $ModelEntry.file
    $Drive = New-Object System.IO.DriveInfo ([System.IO.Path]::GetPathRoot($ModelDest))
    
    $RequiredSpace = $ModelSizeBytes + 1GB
    $FreeSpace = $Drive.AvailableFreeSpace

    if (-not (Test-Path -LiteralPath $ModelDest) -and $FreeSpace -lt $RequiredSpace) {
        $NeedGB = [math]::Round($RequiredSpace / 1GB, 2)
        $HaveGB = [math]::Round($FreeSpace / 1GB, 2)
        throw "not enough free disk space on $($Drive.Name): need $NeedGB GB, have $HaveGB GB"
    }
    
    # Download model
    Invoke-Action -Desc "Downloading model $($ModelEntry.file)" -Action {
        Save-File -Url $ModelUrl -Dest $ModelDest -Sha256 $ModelSha256 -SizeBytes $ModelSizeBytes
    }
    
}

function Step-Browser {
    $LcHome = Get-LcHome
    $BrowserDir = Join-Path $LcHome 'runtime\browser'
    $PackageJson = Join-Path $BrowserDir 'package.json'
    $NodeModules = Join-Path $BrowserDir 'node_modules'
    $NodePath = Find-Node
    
    if (-not (Test-Path $PackageJson)) {
        Write-Info "no browser tools to install"
        return
    }
    
    # Derive npm from node path
    $NpmPath = Join-Path (Split-Path $NodePath -Parent) 'npm.cmd'
    
    if (-not (Test-Path $NodeModules)) {
        Invoke-Action -Desc "Installing browser tools (npm ci)" -Action {
            & $NpmPath ci --no-audit --no-fund --prefix $BrowserDir
        }
    } else {
        if (-not (Test-Path (Join-Path $BrowserDir 'package-lock.json'))) {
            Invoke-Action -Desc "Installing browser tools (npm install)" -Action {
                & $NpmPath install --prefix $BrowserDir
            }
        }
    }
    
    Write-Info "browser test downloads happen when VM browser testing is enabled"
}

function Step-Downloads {
    Write-Info "Starting downloads..."
    
    Step-Model
    Write-Info "Model downloaded"
    
    Step-LlamaCpp
    Write-Info "llama.cpp installed"
    
    Step-Browser
    Write-Info "Browser tools ready"
    
    Write-Info "All downloads complete"
}

# Main entry point
# No top-level side effects - Step-Downloads is called by setup.ps1
