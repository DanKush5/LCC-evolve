# steps-install.ps1 - setup steps: API key/PATH/skills, permissions, finish, uninstall (dot-sourced by setup.ps1).
# PowerShell 5.1, ASCII. Needs lib.ps1 and permissions.ps1.

function Test-PathEntry {
  param([string]$PathList, [string]$Entry)
  foreach ($e in ($PathList -split ';')) { if ($e.TrimEnd([char]92) -ieq $Entry.TrimEnd([char]92)) { return $true } }
  return $false
}

function Step-Install {
  $home_ = Get-LcHome
  # a. API key (keeps other local processes and web pages from using the server)
  $keyFile = Join-Path $home_ 'secrets\api-key.txt'
  if (Test-Path -LiteralPath $keyFile) { Write-Info 'api key: present' }
  else {
    Invoke-Action -Desc "create API key $keyFile (readable only by $env:USERNAME)" -Action {
      New-Item -ItemType Directory -Force (Split-Path $keyFile) | Out-Null
      $b = New-Object byte[] 24
      $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($b); $rng.Dispose()
      $k = [Convert]::ToBase64String($b).Replace('+', '-').Replace('/', '_')
      [IO.File]::WriteAllText($keyFile, $k, (New-Object Text.UTF8Encoding $false))
      & icacls.exe (Split-Path $keyFile) /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null
    }
  }
  # b. node path for the shims when node is not on PATH
  if (-not (Test-HasCommand node)) {
    $n = Find-Node
    if ($n) { Invoke-Action -Desc 'remember node path in state\node-path.txt' -Action { New-Item -ItemType Directory -Force (Join-Path $home_ 'state') | Out-Null; [IO.File]::WriteAllText((Join-Path $home_ 'state\node-path.txt'), $n) } }
  }
  # c. PATH
  $bin = Join-Path $home_ 'bin'
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not $userPath) { $userPath = '' }
  if (Test-PathEntry $userPath $bin) { Write-Info 'PATH: bin already on the user PATH' }
  else {
    Invoke-Action -Desc "add $bin to the user PATH (open a new terminal afterwards)" -Action {
      [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $bin).TrimStart(';'), 'User')
      $env:Path = "$bin;$env:Path"
    }
  }
  if ($script:InstallRole -eq 'worker') { return }
  # d. skills
  Invoke-Action -Desc 'lc setup skills (render skills for the chosen harness)' -Action {
    $r = Invoke-LcNode @('setup', 'skills')
    if ($r.ExitCode -ne 0) { Write-Warn2 ("skill rendering failed or not available: " + (($r.Output | Select-Object -First 2) -join ' ') + " -- run 'lc setup skills' later") }
    else { $r.Output | Select-Object -First 6 | ForEach-Object { Write-Info $_ } }
  }
}

function Step-Permissions {
  if ($script:Harness -eq 'codex') { [void](Install-CodexConfig -LcHome (Get-LcHome)) }
  else { [void](Merge-ClaudeSettings -LcHome (Get-LcHome)) }
}

function Step-Finish {
  if (-not $script:InstallRole) {
  Invoke-Action -Desc 'lc calibrate --quick (estimate server settings from your hardware)' -Action {
    $r = Invoke-LcNode @('calibrate', '--quick')
    if ($r.ExitCode -ne 0) { Write-Warn2 'calibration is not available yet (run: lc calibrate --quick later)' }
    else { $r.Output | Select-Object -First 25 | ForEach-Object { Write-Info $_ } }
  }
  Write-Info 'next: lc start        (open a NEW terminal so PATH is updated)'
  Write-Info 'for the best speed run the full calibration (10-20 min): lc calibrate, or in the GUI: lc gui'
  }
  if (-not $script:Unattended) {
    Invoke-Action -Desc 'open the settings GUI (lc gui)' -Action {
      $n = Find-Node
      if ($n) { Start-Process -FilePath $n -ArgumentList ('"' + (Join-Path (Get-LcHome) 'bin\lc.mjs') + '" gui') -WindowStyle Hidden }
    }
  }
}

function Invoke-Uninstall {
  param([switch]$Purge)
  $home_ = Get-LcHome
  # PATH
  $bin = Join-Path $home_ 'bin'
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($userPath -and (Test-PathEntry $userPath $bin)) {
    $keep = @(($userPath -split ';') | Where-Object { $_ -and ($_.TrimEnd([char]92) -ine $bin.TrimEnd([char]92)) })
    Invoke-Action -Desc "remove $bin from the user PATH" -Action { [Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'User') }
  }
  # rendered skills: only folders carrying our marker file
  foreach ($root in @((Join-Path $env:USERPROFILE '.claude\skills'), (Join-Path $env:USERPROFILE '.codex\skills'))) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    foreach ($d in @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
      if (Test-Path -LiteralPath (Join-Path $d.FullName '.lc-kit-rendered')) {
        $dir = $d.FullName
        Invoke-Action -Desc "remove rendered skill $dir" -Action { Remove-Item -LiteralPath $dir -Recurse -Force }
      }
    }
  }
  # permission settings we added
  [void](Remove-ClaudeSettings -LcHome $home_)
  Remove-CodexConfig -LcHome $home_ -ConfigPath (Join-Path $env:USERPROFILE '.codex\config.toml') | Out-Null
  foreach ($f in 'state\node-path.txt', 'state\permissions-added.json') {
    $p = Join-Path $home_ $f
    if (Test-Path -LiteralPath $p) { Invoke-Action -Desc "delete $p" -Action { Remove-Item -LiteralPath $p -Force } }
  }
  if ($Purge) {
    foreach ($f in 'user.json', 'secrets', 'models', 'runtime\llama.cpp') {
      $p = Join-Path $home_ $f
      if ((Test-Path -LiteralPath $p) -and (Confirm-Choice -Prompt "PURGE: delete $p ?" -Default $false)) {
        Invoke-Action -Desc "delete $p" -Action { Remove-Item -LiteralPath $p -Recurse -Force }
      }
    }
    Write-Info 'purge done'
  } else { Write-Info 'kept: user.json, secrets, models, runtime (use -Purge to delete them)' }
  Write-Info 'uninstall finished'
}
