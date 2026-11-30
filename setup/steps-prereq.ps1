# steps-prereq.ps1 - setup steps 1 and 2 (dot-sourced by setup.ps1 after lib.ps1). PowerShell 5.1, ASCII.
# Sets: $script:Gpu, $script:Backend, $script:Profile, $script:Harness, $script:ModelId

function Update-SessionPath {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Step-Prereqs {
  # a. Node >= 20
  $node = Find-Node
  if (-not $node) {
    $manual = 'install Node 20+ from https://nodejs.org (or: winget install OpenJS.NodeJS.LTS) then re-run setup.ps1'
    if ((Test-HasCommand winget) -and (Confirm-Choice -Prompt 'Node.js 20+ is missing. Install Node.js LTS with winget?' -Default $true)) {
      Invoke-Action -Desc 'winget install OpenJS.NodeJS.LTS' -Action {
        & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
        Update-SessionPath
      }
      $node = Find-Node
    }
    if (-not $node) {
      if ($script:WhatIf) { Write-Info 'Node would be installed here; continuing the dry run' } else { throw "Node.js 20+ not found: $manual" }
    }
  }
  if ($node) { Write-Info "node: $node (v$(Get-NodeMajor $node).x)" }

  # b. git (warn only)
  if (-not (Test-HasCommand git)) { Write-Warn2 'git not found (needed for most coding work): winget install --id Git.Git -e' } else { Write-Info 'git: found' }

  if ($script:InstallRole -eq 'orchestrator') { return }
  # c. NVIDIA GPU
  $script:Gpu = $null; $script:Backend = 'cpu'
  if (Test-HasCommand nvidia-smi) {
    $line = @(& nvidia-smi --query-gpu=name,memory.total,driver_version,compute_cap --format=csv,noheader,nounits 2>$null)[0]
    if ($line) {
      $p = @($line -split ',' | ForEach-Object { $_.Trim() })
      $cuda = $null
      $txt = (& nvidia-smi 2>$null) -join "`n"
      # older drivers print "CUDA Version: 12.9", newer ones "CUDA UMD Version: 13.3"
      if ($txt -match 'CUDA (?:UMD )?Version:\s*([0-9]+\.[0-9]+)') { $cuda = $Matches[1] }
      $cc = $null; if ($p.Count -ge 4 -and $p[3] -match '^[0-9]+\.[0-9]+$') { $cc = [version]$p[3] }
      $script:Gpu = [pscustomobject]@{ Name = $p[0]; VramMB = [int]$p[1]; Driver = $p[2]; CudaVersion = $cuda; ComputeCap = $cc }
      # Minimum driver CUDA: 12.4 in general; Blackwell (compute capability 12.x, RTX 50xx) has no kernels before CUDA
      # 12.8, so it needs a driver reporting 12.8+ (the 12.4 llama.cpp build cannot run it).
      $need = if ($cc -and $cc -ge [version]'12.0') { [version]'12.8' } else { [version]'12.4' }
      $cudaOk = $false
      if ($cuda) { $v = [version]$cuda; $cudaOk = ($v -ge $need) }
      if ($script:Gpu.VramMB -ge 3500 -and $cudaOk) { $script:Backend = 'cuda' }
      elseif ($script:Gpu.VramMB -lt 3500) { Write-Warn2 "GPU $($p[0]) has under 3.5 GB VRAM: using the CPU backend (slow)" }
      else { Write-Warn2 "GPU driver reports CUDA $cuda (this GPU needs $need+): update the NVIDIA driver to use the GPU; using the CPU backend for now" }
      Write-Info "gpu: $($p[0]), $($p[1]) MB, driver $($p[2]), CUDA $cuda -> backend $($script:Backend)"
    }
  } else { Write-Info 'no NVIDIA GPU/driver found: CPU backend (slow; small models only)' }
}

function Step-Profile {
  $home_ = Get-LcHome
  if ($script:InstallRole) {
    Invoke-Action -Desc "configure $script:InstallRole role" -Action {
      $n = Find-Node
      & $n (Join-Path $home_ 'bin\setup-role.mjs') $script:InstallRole
      if ($LASTEXITCODE -ne 0) { throw 'failed to save install role' }
    }
  }
  # a. profile
  $profiles = @()
  foreach ($f in @(Get-ChildItem -Path (Join-Path $home_ 'config\profiles') -Filter *.json -File -ErrorAction SilentlyContinue | Sort-Object Name)) {
    $j = Read-JsonFile $f.FullName
    if ($j -and $j.name) { $profiles += $j }
  }
  if (-not $profiles.Count) { throw "no provider profiles found in $home_\config\profiles" }
  $chosen = $null
  if ($script:ProfileArg) {
    $chosen = $profiles | Where-Object { $_.name -eq $script:ProfileArg } | Select-Object -First 1
    if (-not $chosen) { throw "unknown profile '$($script:ProfileArg)'. Available: $(($profiles | ForEach-Object { $_.name }) -join ', ')" }
  } elseif (-not $script:Unattended -and $script:InstallRole -ne 'worker') {
    for ($i = 0; $i -lt $profiles.Count; $i++) { Write-Host ("  {0}) {1}" -f ($i + 1), $profiles[$i].label) }
    $a = Read-Host "Provider profile [1-$($profiles.Count), default 1]"
    $n = 1; if ($a -match '^\d+$' -and [int]$a -ge 1 -and [int]$a -le $profiles.Count) { $n = [int]$a }
    $chosen = $profiles[$n - 1]
  }
  if (-not $chosen) { $chosen = $profiles | Where-Object { $_.name -eq 'anthropic' } | Select-Object -First 1; if (-not $chosen) { $chosen = $profiles[0] } }
  $script:Profile = $chosen.name; $script:Harness = $chosen.harness
  Write-Info "profile: $($script:Profile) (harness $($script:Harness))"

  # b. harness CLI
  $cli = 'claude'; $install = 'npm install -g @anthropic-ai/claude-code'
  if ($script:Harness -eq 'codex') { $cli = 'codex'; $install = 'npm install -g @openai/codex' }
  elseif ($script:Harness -eq 'agy') { $cli = 'agy'; $install = 'https://antigravity.google' }
  if ($script:InstallRole -eq 'worker') { Write-Info 'worker uses no provider CLI' }
  elseif (Test-HasCommand $cli) { Write-Info "$cli CLI: found" }
  elseif (Confirm-Choice -Prompt "The $cli CLI is missing. Install it now ($install)?" -Default $false) {
    Invoke-Action -Desc $install -Action { & cmd.exe /c $install }
  } else { Write-Warn2 "$cli CLI not installed. Install it later: $install" }

  if ($script:InstallRole -eq 'orchestrator') {
    Invoke-Action -Desc "use provider $script:Profile" -Action { $null = Invoke-LcNode @('config','profile',$script:Profile) }
    return
  }
  # c. model
  $cat = Read-JsonFile (Join-Path $home_ 'config\models.json')
  $vramGB = 0; if ($script:Gpu -and $script:Backend -eq 'cuda') { $vramGB = [math]::Floor($script:Gpu.VramMB / 1024) }
  $fit = @(); $all = @()
  foreach ($p in $cat.PSObject.Properties) {
    if ($p.Name -eq '$comment') { continue }
    $all += $p; $limit = if ($script:Backend -eq 'cuda') { $vramGB } else { 4 }
    if ([double]$p.Value.minVramGB -le $limit) { $fit += $p }
  }
  $pick = $null
  if ($script:ModelArg) {
    $pick = $all | Where-Object { $_.Name -eq $script:ModelArg } | Select-Object -First 1
    if (-not $pick) { throw "unknown model '$($script:ModelArg)'. Available: $(($all | ForEach-Object { $_.Name }) -join ', ')" }
  } else {
    if (-not $fit.Count) {
      $pick = $all | Sort-Object { [double]$_.Value.minVramGB } | Select-Object -First 1
      Write-Warn2 "no catalogue model fits this machine comfortably; using $($pick.Name), expect it to be slow"
      $fit = @($pick)
    }
    $default = $fit | Where-Object { $_.Name -eq 'ornith-1.5-9b' } | Select-Object -First 1
    if (-not $default) { $default = $fit | Sort-Object { [double]$_.Value.minVramGB } | Select-Object -Last 1 }
    $pick = $default
    if (-not $script:Unattended -and $fit.Count -gt 1) {
      for ($i = 0; $i -lt $fit.Count; $i++) { Write-Host ("  {0}) {1}  [{2} GB download]" -f ($i + 1), $fit[$i].Value.label, $fit[$i].Value.sizeGB) }
      $a = Read-Host "Local model [1-$($fit.Count), Enter = $($default.Name)]"
      if ($a -match '^\d+$' -and [int]$a -ge 1 -and [int]$a -le $fit.Count) { $pick = $fit[[int]$a - 1] }
    }
  }
  $script:ModelId = $pick.Name
  Write-Info "model: $($script:ModelId)"

  # d. persist through lc config (needs node; skipped in a dry run)
  foreach ($c in @(@('config', 'profile', $script:Profile), @('config', 'set', 'server.model', $script:ModelId), @('config', 'set', 'server.backend', $script:Backend))) {
    $cmd = $c
    Invoke-Action -Desc ("lc " + ($cmd -join ' ')) -Action {
      $r = Invoke-LcNode $cmd
      if ($r.ExitCode -ne 0) { Write-Warn2 ("lc " + ($cmd -join ' ') + " failed: " + ($r.Output -join ' ') + " (run it by hand later)") }
    }
  }
}
