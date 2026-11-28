# lc VM broker: Hyper-V operations. Runs ONLY as the broker account (the one non-administrator member of
# "Hyper-V Administrators"), started by broker.mjs from the admin-protected install folder.
# Input: one JSON object on stdin, built by broker.mjs: { op, name, command, timeoutSec, hostPath, guestPath, cfg }.
# Client-supplied values (name, command, guest paths) are only used as parameter VALUES, never as script text.
# There is deliberately no code path here that adds a network adapter, GPU, assigned device, disk, DVD, COM pipe
# or virtual switch to an lc VM; Test-Isolation removes any that appear and turns the VM off.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$p = [Console]::In.ReadToEnd() | ConvertFrom-Json
$c = $p.cfg
$TAG = 'lc-managed'

function Get-LcVm([string]$n) {
  $vm = Get-VM -Name $n -ErrorAction Stop
  if ($vm.Notes -ne $TAG) { throw "refusing: $n was not created by lc" }
  $vm
}
function Get-Cred {
  if (-not (Test-Path -LiteralPath $c.credPath)) { throw 'no VM login yet: build the base image first (lc vm base)' }
  Import-Clixml -LiteralPath $c.credPath
}
function VmDir([string]$n) { [IO.Path]::GetFullPath((Join-Path $c.vmRoot $n)) }

# Host-wide: no enhanced session (it can redirect host drives and clipboard into a VM console).
function Set-HostSafe {
  if ((Get-VMHost).EnableEnhancedSessionMode) { Set-VMHost -EnableEnhancedSessionMode $false; 'host: enhanced session mode turned off' }
}

# The isolation invariants for one lc VM. Returns the violations; with -Fix removes offending devices and turns the
# VM off when anything was wrong.
function Test-Isolation([string]$n, [switch]$Fix) {
  $bad = @()
  $nics = @(Get-VMNetworkAdapter -VMName $n)
  if ($nics.Count) { $bad += "network adapter x$($nics.Count)" }
  $gpu = @(Get-VMGpuPartitionAdapter -VMName $n -ErrorAction SilentlyContinue)
  if ($gpu.Count) { $bad += 'GPU partition adapter' }
  $dda = @(Get-VMAssignableDevice -VMName $n -ErrorAction SilentlyContinue)
  if ($dda.Count) { $bad += 'assigned PCI device' }
  $fc = @(Get-VMFibreChannelHba -VMName $n -ErrorAction SilentlyContinue)
  if ($fc.Count) { $bad += 'fibre channel adapter' }
  $dvd = @(Get-VMDvdDrive -VMName $n)
  if ($dvd.Count) { $bad += 'DVD drive' }
  $com = @(Get-VMComPort -VMName $n -ErrorAction SilentlyContinue | Where-Object { $_.Path })
  if ($com.Count) { $bad += 'COM port connected to a pipe' }
  $dir = VmDir $n
  $disks = @(Get-VMHardDiskDrive -VMName $n)
  $foreign = @($disks | Where-Object { $null -ne $_.DiskNumber -or -not $_.Path -or -not ([IO.Path]::GetFullPath($_.Path)).StartsWith($dir + '\', [StringComparison]::OrdinalIgnoreCase) })
  if ($foreign.Count) { $bad += "disk outside the VM folder x$($foreign.Count)" }
  if ($disks.Count -gt 1) { $bad += "more than one disk ($($disks.Count))" }
  $proc = Get-VMProcessor -VMName $n
  if ($proc.ExposeVirtualizationExtensions) { $bad += 'nested virtualisation' }
  # measured admission: the limit moves with the number of running VMs (Op-Rebalance), so the per-VM cap is the 100% ceiling; the SUM is what is enforced
  $limitCap = if ($c.admission -eq 'measured') { 100 } else { [int]$c.cpuLimit }
  if ($proc.Count -gt [int]$c.cpuCount -or $proc.Maximum -gt $limitCap) { $bad += "CPU $($proc.Count) vCPU at $($proc.Maximum)% exceeds the cap" }
  $mem = Get-VMMemory -VMName $n
  $cap = [int64]$c.memoryMB * 1MB
  if ($mem.Startup -gt $cap -or ($mem.DynamicMemoryEnabled -and $mem.Maximum -gt $cap)) { $bad += 'memory above the cap' }
  if ($bad.Count -and $Fix) {
    Stop-VM -Name $n -TurnOff -Force -ErrorAction SilentlyContinue
    $nics | Remove-VMNetworkAdapter -ErrorAction SilentlyContinue
    $gpu | Remove-VMGpuPartitionAdapter -ErrorAction SilentlyContinue
    $dda | Remove-VMAssignableDevice -ErrorAction SilentlyContinue
    $fc | Remove-VMFibreChannelHba -ErrorAction SilentlyContinue
    $dvd | Remove-VMDvdDrive -ErrorAction SilentlyContinue
    $com | ForEach-Object { Set-VMComPort -VMName $n -Number $_.Number -Path '' -ErrorAction SilentlyContinue }
    $foreign | Remove-VMHardDiskDrive -ErrorAction SilentlyContinue
    Set-VMProcessor -VMName $n -ExposeVirtualizationExtensions $false -Count ([int]$c.cpuCount) -Maximum ([int]$c.cpuLimit) -ErrorAction SilentlyContinue
    Set-MemoryPlan $n
  }
  $bad
}
# Memory: dynamic (idle VMs shrink to memoryMinMB, start at memoryStartupMB, grow to the cap memoryMB under load),
# or fixed at the cap when memoryDynamic is false. Only possible while the VM is off.
function Set-MemoryPlan([string]$n) {
  if ((Get-VM -Name $n).State -ne 'Off') { return }
  $cap = [int64]$c.memoryMB * 1MB
  if ($c.memoryDynamic) {
    $min = [int64]$c.memoryMinMB * 1MB; $st = [int64]$c.memoryStartupMB * 1MB
    Set-VMMemory -VMName $n -DynamicMemoryEnabled $true -MinimumBytes $min -StartupBytes $st -MaximumBytes $cap -Buffer 20 -ErrorAction SilentlyContinue
  } else {
    Set-VMMemory -VMName $n -DynamicMemoryEnabled $false -StartupBytes $cap -ErrorAction SilentlyContinue
  }
}
function Assert-Isolated([string]$n) {
  $v = @(Test-Isolation $n -Fix)
  if ($v.Count) { throw "isolation violated on ${n}: $($v -join '; '). Offending devices removed and the VM turned off." }
}

function Op-Status {
  $cpu = Get-CimInstance Win32_Processor; $os = Get-CimInstance Win32_OperatingSystem
  $hv = [bool](Get-Command Get-VM -ErrorAction SilentlyContinue)
  $vms = @(); $err = ''; $ess = $null
  if ($hv) {
    try {
      $ess = (Get-VMHost).EnableEnhancedSessionMode
      $vms = @(Get-VM | Where-Object { $_.Notes -eq $TAG } | ForEach-Object {
        $pr = Get-VMProcessor -VMName $_.Name
        [pscustomobject]@{ name = $_.Name; state = "$($_.State)"; cpuUsage = $_.CPUUsage; memoryMB = [int]($_.MemoryAssigned / 1MB); count = $pr.Count; limit = $pr.Maximum; violations = @(Test-Isolation $_.Name) }
      })
    } catch { $err = $_.Exception.Message }
  }
  [pscustomobject]@{
    logicalCpus = ($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum
    cpuLoadPct = [int](($cpu | Measure-Object LoadPercentage -Average).Average)
    freeMB = [int]($os.FreePhysicalMemory / 1KB); totalMB = [int]($os.TotalVisibleMemorySize / 1KB)
    hyperv = $hv; err = $err; enhancedSession = $ess; vms = $vms
    baseExists = (Test-Path -LiteralPath $c.baseVhdx); credExists = (Test-Path -LiteralPath $c.credPath)
    switches = @(if ($hv) { Get-VMSwitch -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) ($($_.SwitchType))" } })
  } | ConvertTo-Json -Depth 5 -Compress
}

# Measured admission: every running lc VM (plus the one about to start, -Include) gets maxTotalShare / N of the host as its CPU
# limit, floored at minVmShare. Host share of one VM = vCPUs x limit% / logical CPUs. -Dry prints the plan and changes nothing.
function Op-Rebalance([string]$include, [bool]$dry) {
  $L = (Get-CimInstance Win32_Processor | Measure-Object NumberOfLogicalProcessors -Sum).Sum
  $names = @(Get-VM | Where-Object { $_.Notes -eq $TAG -and "$($_.State)" -ne 'Off' } | ForEach-Object { $_.Name })
  if ($include -and ($names -notcontains $include) -and (Get-VM -Name $include -ErrorAction SilentlyContinue)) { $names += $include }
  if (-not $names.Count) { 'rebalance: no running lc VMs'; return }
  $min = if ($null -ne $c.minVmShare) { [double]$c.minVmShare } else { 0.1 }
  $share = [Math]::Max($min, [double]$c.maxTotalShare / $names.Count)
  foreach ($n in $names) {
    $pr = Get-VMProcessor -VMName $n
    $limit = [int][Math]::Max(1, [Math]::Min(100, [Math]::Floor($share * $L / [Math]::Max(1, $pr.Count) * 100)))
    $hostShare = [Math]::Round($pr.Count * $limit / 100 / $L, 3)
    if ($dry) { "WOULD SET $n : $($pr.Count) vCPU at $limit% (= $hostShare of host; budget $($c.maxTotalShare) over $($names.Count) VMs)" }
    else { Set-VMProcessor -VMName $n -Maximum $limit; "set $n : $($pr.Count) vCPU at $limit% (= $hostShare of host)" }
  }
}

function Op-Create([string]$n) {
  if (Get-VM -Name $n -ErrorAction SilentlyContinue) { throw "VM exists: $n" }
  if (-not (Test-Path -LiteralPath $c.baseVhdx)) { throw 'no base image yet: build it first (lc vm base --iso <file in C:\lc-vms\iso>)' }
  Set-HostSafe | Out-Null
  $dir = VmDir $n
  New-Item -ItemType Directory -Force $dir | Out-Null
  $disk = Join-Path $dir 'disk.vhdx'
  New-VHD -Path $disk -ParentPath $c.baseVhdx -Differencing | Out-Null
  New-VM -Name $n -Generation 2 -MemoryStartupBytes ([int64]$c.memoryMB * 1MB) -VHDPath $disk -Path $dir | Out-Null
  Set-VM -Name $n -Notes $TAG -AutomaticCheckpointsEnabled $false -AutomaticStartAction Nothing -AutomaticStopAction TurnOff
  Get-VMNetworkAdapter -VMName $n | Remove-VMNetworkAdapter
  Set-MemoryPlan $n
  Set-VMFirmware -VMName $n -EnableSecureBoot $(if ($c.secureBoot) { 'On' } else { 'Off' })
  $startLimit = if ($null -ne $c.startLimit) { [int]$c.startLimit } else { [int]$c.cpuLimit }
  Set-VMProcessor -VMName $n -Count ([int]$c.cpuCount) -Maximum $startLimit -Reserve 0 -RelativeWeight 50 -ExposeVirtualizationExtensions $false
  Enable-VMIntegrationService -VMName $n -Name 'Guest Service Interface'
  Assert-Isolated $n
  Start-VM -Name $n
  $t = (Get-Date).AddMinutes(5)
  while ((Get-VMIntegrationService -VMName $n -Name Heartbeat).PrimaryStatusDescription -ne 'OK') { if ((Get-Date) -gt $t) { throw 'guest did not boot within 5 minutes' }; Start-Sleep 3 }
  Checkpoint-VM -Name $n -SnapshotName $c.checkpoint
  Assert-Isolated $n
  "created $n (no network, no GPU, $($c.cpuCount) vCPU at $($c.cpuLimit)%, $($c.memoryMB) MB, checkpoint '$($c.checkpoint)')"
}

function Op-Exec([string]$n, [string]$cmd, [int]$timeout) {
  Get-LcVm $n | Out-Null
  $cred = Get-Cred
  $job = Invoke-Command -VMName $n -Credential $cred -AsJob -ArgumentList $cmd, $c.guestDir -ScriptBlock {
    param($cmdText, $dir)
    $ErrorActionPreference = 'Continue'
    Set-Location $dir -ErrorAction SilentlyContinue
    $out = & ([scriptblock]::Create($cmdText)) 2>&1 | Out-String -Width 220
    "$out`n__EXIT__=$LASTEXITCODE"
  }
  if (-not (Wait-Job $job -Timeout ([Math]::Max(5, [Math]::Min(3600, $timeout))))) { Stop-Job $job; "TIMEOUT after ${timeout}s" } else { Receive-Job $job }
  Remove-Job $job -Force
}

function Op-CopyIn([string]$n, [string]$hostPath, [string]$guestPath) {
  Get-LcVm $n | Out-Null
  $s = New-PSSession -VMName $n -Credential (Get-Cred)
  try {
    Invoke-Command -Session $s -ArgumentList $guestPath -ScriptBlock { param($d) New-Item -ItemType Directory -Force (Split-Path $d) | Out-Null }
    Copy-Item -ToSession $s -LiteralPath $hostPath -Destination $guestPath -Force
  } finally { Remove-PSSession $s }
  "copied to $guestPath"
}

# Copies one guest file (or a folder, zipped inside the guest first) to the broker's private work file.
function Op-CopyOut([string]$n, [string]$guestPath, [string]$hostPath) {
  Get-LcVm $n | Out-Null
  $s = New-PSSession -VMName $n -Credential (Get-Cred)
  try {
    $info = Invoke-Command -Session $s -ArgumentList $guestPath -ScriptBlock {
      param($g)
      if (-not (Test-Path -LiteralPath $g)) { throw "not found in the VM: $g" }
      if ((Get-Item -LiteralPath $g).PSIsContainer) {
        $z = Join-Path $env:TEMP ("lc-out-" + [guid]::NewGuid().ToString('N') + '.zip')
        Compress-Archive -LiteralPath $g -DestinationPath $z -Force
        @{ path = $z; zip = $true }
      } else { @{ path = $g; zip = $false } }
    }
    Copy-Item -FromSession $s -LiteralPath $info.path -Destination $hostPath -Force
    if ($info.zip) { Invoke-Command -Session $s -ArgumentList $info.path -ScriptBlock { param($z) Remove-Item -LiteralPath $z -Force } }
  } finally { Remove-PSSession $s }
  if ($info.zip) { 'ZIP' } else { 'FILE' }
}

try {
  $n = [string]$p.name
  switch ($p.op) {
    'status' { Op-Status }
    'rebalance' { Op-Rebalance ([string]$p.include) ([bool]$p.dry) }
    'hostfix' { if (Get-Command Get-VM -ErrorAction SilentlyContinue) { Set-HostSafe } }
    'create' { Op-Create $n }
    'start' {
      Get-LcVm $n | Out-Null; Set-MemoryPlan $n; Assert-Isolated $n; Start-VM -Name $n
      $t = (Get-Date).AddMinutes(5)
      while ((Get-VMIntegrationService -VMName $n -Name Heartbeat).PrimaryStatusDescription -ne 'OK') { if ((Get-Date) -gt $t) { throw "started $n but the guest did not boot within 5 minutes" }; Start-Sleep 3 }
      "started $n"
    }
    'stop' { Get-LcVm $n | Out-Null; Stop-VM -Name $n -TurnOff -Force; "stopped $n" }
    'reset' {
      Get-LcVm $n | Out-Null
      Restore-VMCheckpoint -VMName $n -Name $c.checkpoint -Confirm:$false
      Set-MemoryPlan $n   # no-op when the checkpoint holds a saved running state (it carries its own memory settings)
      Assert-Isolated $n
      if ((Get-VM -Name $n).State -ne 'Running') { Start-VM -Name $n }
      "reset $n to '$($c.checkpoint)'"
    }
    'snapshot' {
      Get-LcVm $n | Out-Null; Assert-Isolated $n
      Get-VMCheckpoint -VMName $n -Name $c.checkpoint -ErrorAction SilentlyContinue | Remove-VMCheckpoint -Confirm:$false
      Checkpoint-VM -Name $n -SnapshotName $c.checkpoint
      "checkpoint '$($c.checkpoint)' of $n now holds the current state"
    }
    'destroy' {
      Get-LcVm $n | Out-Null
      Stop-VM -Name $n -TurnOff -Force -ErrorAction SilentlyContinue
      Remove-VM -Name $n -Force
      Remove-Item -Recurse -Force -LiteralPath (VmDir $n) -ErrorAction SilentlyContinue
      "destroyed $n"
    }
    'exec' { Op-Exec $n ([string]$p.command) ([int]$p.timeoutSec) }
    'copyin' { Op-CopyIn $n ([string]$p.hostPath) ([string]$p.guestPath) }
    'copyout' { Op-CopyOut $n ([string]$p.guestPath) ([string]$p.hostPath) }
    'running' { if (Get-Command Get-VM -ErrorAction SilentlyContinue) { Get-VM | Where-Object { $_.Notes -eq $TAG -and "$($_.State)" -ne 'Off' } | ForEach-Object { $_.Name } } }
    'watch' {
      # Long-lived watchdog (one process, Hyper-V module loaded once): every few seconds check every running lc
      # VM, remove anything that breaks isolation and turn the VM off. One output line per finding.
      $interval = [Math]::Max(2, [int]$p.intervalSec)
      while ($true) {
        try {
          Set-HostSafe | ForEach-Object { "HOST $_" }
          Get-VM | Where-Object { $_.Notes -eq $TAG -and "$($_.State)" -ne 'Off' } | ForEach-Object {
            $v = @(Test-Isolation $_.Name -Fix)
            if ($v.Count) { "VIOLATION $($_.Name): $($v -join '; ') (fixed, VM turned off)" }
          }
        } catch { "WATCH-ERROR $($_.Exception.Message)" }
        [Console]::Out.Flush()
        Start-Sleep -Seconds $interval
      }
    }
    'verify' {
      # Watchdog: every lc VM, fix and report violations.
      Set-HostSafe
      Get-VM | Where-Object { $_.Notes -eq $TAG } | ForEach-Object { $v = @(Test-Isolation $_.Name -Fix); if ($v.Count) { "VIOLATION $($_.Name): $($v -join '; ') (fixed, VM turned off)" } }
    }
    default { throw "unknown op: $($p.op)" }
  }
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
