# Builds the read-only base image for lc test VMs from a Windows ISO, fully unattended and offline:
# Gen 2 VM without network, Secure Boot off, unattended install with a generated local admin ($GuestUser), test signing
# on, kernel memory dumps, no sleep/hibernation, Windows Update off by policy, C:\lc created. When the guest shuts
# itself down, the builder VM is removed, the VHDX is made read-only and the login is stored encrypted for THIS
# Windows user (Export-Clixml, DPAPI). Run as the user that runs lc (member of Hyper-V Administrators).
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File vm-base.ps1 -Iso <win.iso> -OutVhdx <path> -CredPath <path> [-DryRun]
param(
  [Parameter(Mandatory)] [string]$Iso,
  [Parameter(Mandatory)] [string]$OutVhdx,
  [Parameter(Mandatory)] [string]$CredPath,
  [int]$TimeoutMin = 150,
  [switch]$DryRun,
  [string]$GuestUser = 'lcadmin'
)
$ErrorActionPreference = 'Stop'
$Name = 'lc-base-build'
$work = Join-Path (Split-Path $OutVhdx) 'build'
New-Item -ItemType Directory -Force $work | Out-Null
if (-not (Test-Path $Iso)) { throw "ISO not found: $Iso" }
if ((Test-Path $OutVhdx) -and -not $DryRun) { throw "$OutVhdx exists; delete it (clear its read-only flag first) to rebuild" }

# Generated password: letters + digits (no XML/escaping issues), complexity satisfied by the fixed suffix.
$chars = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = New-Object byte[] 20; $rng.GetBytes($bytes)
$pw = (-join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })) + 'Aa9'

$xml = @"
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
  <settings pass="windowsPE">
    <component name="Microsoft-Windows-International-Core-WinPE" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <SetupUILanguage><UILanguage>en-US</UILanguage></SetupUILanguage>
      <InputLocale>en-US</InputLocale><SystemLocale>en-US</SystemLocale><UILanguage>en-US</UILanguage><UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Setup" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add"><Order>1</Order><Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add"><Order>2</Order><Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassSecureBootCheck /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add"><Order>3</Order><Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassRAMCheck /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
      </RunSynchronous>
      <DiskConfiguration>
        <Disk wcm:action="add">
          <DiskID>0</DiskID><WillWipeDisk>true</WillWipeDisk>
          <CreatePartitions>
            <CreatePartition wcm:action="add"><Order>1</Order><Type>EFI</Type><Size>260</Size></CreatePartition>
            <CreatePartition wcm:action="add"><Order>2</Order><Type>MSR</Type><Size>16</Size></CreatePartition>
            <CreatePartition wcm:action="add"><Order>3</Order><Type>Primary</Type><Extend>true</Extend></CreatePartition>
          </CreatePartitions>
          <ModifyPartitions>
            <ModifyPartition wcm:action="add"><Order>1</Order><PartitionID>1</PartitionID><Format>FAT32</Format><Label>System</Label></ModifyPartition>
            <ModifyPartition wcm:action="add"><Order>2</Order><PartitionID>3</PartitionID><Format>NTFS</Format><Label>Windows</Label><Letter>C</Letter></ModifyPartition>
          </ModifyPartitions>
        </Disk>
      </DiskConfiguration>
      <ImageInstall><OSImage>
        <InstallFrom><MetaData wcm:action="add"><Key>/IMAGE/INDEX</Key><Value>1</Value></MetaData></InstallFrom>
        <InstallTo><DiskID>0</DiskID><PartitionID>3</PartitionID></InstallTo>
      </OSImage></ImageInstall>
      <UserData><AcceptEula>true</AcceptEula></UserData>
    </component>
  </settings>
  <settings pass="specialize">
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <ComputerName>LC-TEST</ComputerName><TimeZone>UTC</TimeZone>
    </component>
  </settings>
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <InputLocale>en-US</InputLocale><SystemLocale>en-US</SystemLocale><UILanguage>en-US</UILanguage><UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <OOBE>
        <HideEULAPage>true</HideEULAPage><HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens><HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <UserAccounts><LocalAccounts><LocalAccount wcm:action="add">
        <Name>$GuestUser</Name><Group>Administrators</Group><Password><Value>$pw</Value><PlainText>true</PlainText></Password>
      </LocalAccount></LocalAccounts></UserAccounts>
      <AutoLogon><Enabled>true</Enabled><Username>$GuestUser</Username><LogonCount>1</LogonCount><Password><Value>$pw</Value><PlainText>true</PlainText></Password></AutoLogon>
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add"><Order>1</Order><CommandLine>bcdedit /set testsigning on</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>2</Order><CommandLine>reg add HKLM\SYSTEM\CurrentControlSet\Control\CrashControl /v CrashDumpEnabled /t REG_DWORD /d 2 /f</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>3</Order><CommandLine>reg add HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU /v NoAutoUpdate /t REG_DWORD /d 1 /f</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>4</Order><CommandLine>powercfg /hibernate off</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>5</Order><CommandLine>powercfg /change standby-timeout-ac 0</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>6</Order><CommandLine>net accounts /maxpwage:unlimited</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>7</Order><CommandLine>cmd /c mkdir C:\lc</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>8</Order><CommandLine>powershell -NoProfile -Command "Set-ExecutionPolicy RemoteSigned -Scope LocalMachine -Force"</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>9</Order><CommandLine>reg delete "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultPassword /f</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>10</Order><CommandLine>reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon /t REG_SZ /d 0 /f</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>11</Order><CommandLine>cmd /c del /q C:\Windows\Panther\unattend*.xml C:\Windows\Panther\Unattend\*.xml</CommandLine></SynchronousCommand>
        <SynchronousCommand wcm:action="add"><Order>12</Order><CommandLine>shutdown /s /t 15</CommandLine></SynchronousCommand>
      </FirstLogonCommands>
    </component>
  </settings>
</unattend>
"@

# Answer-file ISO via IMAPI2 (built into Windows; no ADK needed). Windows Setup reads autounattend.xml from CD roots.
$src = Join-Path $work 'answer'
New-Item -ItemType Directory -Force $src | Out-Null
[IO.File]::WriteAllText((Join-Path $src 'autounattend.xml'), $xml, (New-Object Text.UTF8Encoding $false))
$answerIso = Join-Path $work 'answer.iso'
if (-not ('LcIsoWriter' -as [type])) {
  Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices; using System.Runtime.InteropServices.ComTypes;
public static class LcIsoWriter {
  public static void Write(object stream, string path) {
    IStream s = (IStream)stream; byte[] buf = new byte[65536]; IntPtr pRead = Marshal.AllocHGlobal(4);
    try { using (FileStream fs = File.Create(path)) { while (true) { s.Read(buf, buf.Length, pRead); int n = Marshal.ReadInt32(pRead); if (n <= 0) break; fs.Write(buf, 0, n); } } }
    finally { Marshal.FreeHGlobal(pRead); }
  }
}
'@
}
$fsi = New-Object -ComObject IMAPI2FS.MsftFileSystemImage
$fsi.FileSystemsToCreate = 3  # ISO9660 + Joliet
$fsi.VolumeName = 'LCANSWER'
$fsi.Root.AddTree($src, $false)
[LcIsoWriter]::Write($fsi.CreateResultImage().ImageStream, $answerIso)
Remove-Item -Recurse -Force $src
"answer ISO: $answerIso"

if ($DryRun) {
  "dry run: would create Gen 2 VM $Name (4 vCPU capped at 80%, 4096 MB fixed, no network, Secure Boot off), new 64 GB VHDX $OutVhdx,"
  "boot $Iso + answer ISO, press a key for the DVD boot prompt, wait for the guest to shut down (max $TimeoutMin min),"
  "then remove the VM, mark the VHDX read-only and store the $GuestUser login at $CredPath"
  Remove-Item -Force $answerIso
  return
}

if (Get-VM -Name $Name -ErrorAction SilentlyContinue) { throw "VM $Name exists (an earlier build?); remove it first: Remove-VM $Name -Force" }
New-VHD -Path $OutVhdx -SizeBytes 64GB -Dynamic | Out-Null
New-VM -Name $Name -Generation 2 -MemoryStartupBytes 4096MB -VHDPath $OutVhdx -Path $work | Out-Null
Set-VM -Name $Name -Notes 'lc-base-builder' -AutomaticCheckpointsEnabled $false -CheckpointType Disabled
Set-VMMemory -VMName $Name -DynamicMemoryEnabled $false
Set-VMProcessor -VMName $Name -Count 4 -Maximum 80
Get-VMNetworkAdapter -VMName $Name | Remove-VMNetworkAdapter
Set-VMFirmware -VMName $Name -EnableSecureBoot Off
$dvd = Add-VMDvdDrive -VMName $Name -Path $Iso -Passthru
Add-VMDvdDrive -VMName $Name -Path $answerIso
Set-VMFirmware -VMName $Name -FirstBootDevice $dvd
Start-VM -Name $Name
# The Windows DVD asks "Press any key to boot from CD or DVD": type Enter for ~25 s through the Hyper-V keyboard.
$cs = Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_ComputerSystem -Filter "ElementName='$Name'"
$kb = Get-CimAssociatedInstance -InputObject $cs -ResultClassName Msvm_Keyboard
for ($i = 0; $i -lt 25; $i++) { Start-Sleep -Milliseconds 1000; try { Invoke-CimMethod -InputObject $kb -MethodName TypeKey -Arguments @{ keyCode = [uint32]13 } | Out-Null } catch {} }
"installing (unattended; typically 15-40 min)..."
$deadline = (Get-Date).AddMinutes($TimeoutMin)
while ((Get-VM -Name $Name).State -ne 'Off') {
  if ((Get-Date) -gt $deadline) { throw "timeout: $Name still running after $TimeoutMin min; open it in Hyper-V Manager to see where setup stopped" }
  Start-Sleep -Seconds 30
}
Get-VMDvdDrive -VMName $Name | Remove-VMDvdDrive
Remove-Item -Force $answerIso
# Setup keeps copies of the answer file (Panther\unattend-original.xml holds the password in plain text). Boot once
# more over PowerShell Direct: delete them and replace the password with a second one that never touches a file
# except the DPAPI-encrypted credential store on the host.
$bytes2 = New-Object byte[] 24; $rng.GetBytes($bytes2)
$pw2 = (-join ($bytes2 | ForEach-Object { $chars[$_ % $chars.Length] })) + 'Bb7'
$cred1 = New-Object System.Management.Automation.PSCredential($GuestUser, (ConvertTo-SecureString $pw -AsPlainText -Force))
$sec2 = ConvertTo-SecureString $pw2 -AsPlainText -Force
Start-VM -Name $Name
$ready = $false
for ($i = 0; $i -lt 60 -and -not $ready; $i++) { Start-Sleep -Seconds 10; try { Invoke-Command -VMName $Name -Credential $cred1 -ScriptBlock { 1 } -ErrorAction Stop | Out-Null; $ready = $true } catch {} }
if (-not $ready) { throw "$Name did not accept PowerShell Direct after setup; the base image is incomplete" }
$left = Invoke-Command -VMName $Name -Credential $cred1 -ArgumentList $sec2 -ScriptBlock {
  param($s)
  Remove-Item -Force -ErrorAction SilentlyContinue C:\Windows\Panther\unattend*.xml, C:\Windows\Panther\Unattend\*.xml, C:\Windows\System32\Sysprep\Panther\unattend*.xml
  Set-LocalUser -Name $GuestUser -Password $s
  @(Get-ChildItem C:\Windows\Panther -Recurse -Filter *.xml -ErrorAction SilentlyContinue | Where-Object { Select-String -Path $_.FullName -Pattern 'PlainText>true' -Quiet }).Count
}
if ($left -ne 0) { throw "answer-file copies with a password remain in the guest ($left)" }
try { Invoke-Command -VMName $Name -Credential (New-Object System.Management.Automation.PSCredential($GuestUser, $sec2)) -ScriptBlock { Stop-Computer -Force } -ErrorAction Stop } catch {}
for ($i = 0; $i -lt 60 -and (Get-VM -Name $Name).State -ne 'Off'; $i++) { Start-Sleep -Seconds 5 }
if ((Get-VM -Name $Name).State -ne 'Off') { Stop-VM -Name $Name -Force }
Remove-VM -Name $Name -Force
Remove-Item -Recurse -Force (Join-Path $work $Name) -ErrorAction SilentlyContinue
Set-ItemProperty -Path $OutVhdx -Name IsReadOnly -Value $true
New-Item -ItemType Directory -Force (Split-Path $CredPath) | Out-Null
New-Object System.Management.Automation.PSCredential($GuestUser, $sec2) | Export-Clixml $CredPath
"BASE_VHDX=$OutVhdx"
"done: base image ready, login stored for $env:USERNAME at $CredPath"
