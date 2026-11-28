# Start from a trusted copy of this bootstrap and verify the fingerprint on the orchestrator.
[CmdletBinding()]
param([Parameter(Mandatory=$true,Position=0)][string]$Invitation)
$ErrorActionPreference = 'Stop'
$invitePath = (Resolve-Path -LiteralPath $Invitation).Path
$envelope = Get-Content -LiteralPath $invitePath -Raw -Encoding UTF8 | ConvertFrom-Json
$der = [Convert]::FromBase64String(($envelope.cert -replace '-----[^-]+-----','' -replace '\s',''))
$cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2(,$der)
$bytes = [Convert]::FromBase64String($envelope.signed)
$rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($cert)
if (-not $rsa.VerifyData($bytes,[Convert]::FromBase64String($envelope.signature),[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)) {
    throw 'Invalid invitation signature'
}
$pkg = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
$fingerprint = [BitConverter]::ToString(([Security.Cryptography.SHA256]::Create()).ComputeHash($der)).Replace('-',':')
if ($pkg.profile -ne 'worker' -or $pkg.version -ne 1 -or $pkg.fleetId -ne $fingerprint -or [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $pkg.expires) { throw 'Invalid or expired worker invitation' }
Write-Host "Orchestrator fingerprint $fingerprint"
if ((Read-Host 'Compare this on the orchestrator. Install and enroll this PC? [y/N]') -ne 'y') { return }
$script:LcHome = $PSScriptRoot
$cache = Join-Path $env:LOCALAPPDATA 'LocalCoder\bootstrap'
function Expand-Pinned($component) {
    if ($component.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or ([uri]$component.url).Scheme -ne 'https') { throw 'Invalid component manifest' }
    New-Item -Type Directory -Path $cache -Force | Out-Null
    $zip = Join-Path $cache ($component.sha256 + '.zip')
    if (-not (Test-Path $zip) -or (Get-FileHash $zip).Hash -ne $component.sha256) {
        $part = "$zip.$PID.part"
        Invoke-WebRequest -UseBasicParsing -Uri $component.url -OutFile $part
        if ((Get-FileHash $part).Hash -ne $component.sha256) { throw "Checksum failed for $($component.name)" }
        Move-Item -LiteralPath $part -Destination $zip -Force
    }
    $out = Join-Path $cache $component.sha256
    if (-not (Test-Path (Join-Path $out '.complete'))) {
        Expand-Archive -LiteralPath $zip -DestinationPath $out -Force
        New-Item -ItemType File -Path (Join-Path $out '.complete') -Force | Out-Null
    }
    return $out
}
if (-not (Test-Path (Join-Path $script:LcHome 'bin\join-cli.mjs'))) {
    if (-not $pkg.components.kit) { throw 'This invitation is for an installed kit. Choose Include verified downloads on the orchestrator to install on a new PC.' }
    $kit = Expand-Pinned $pkg.components.kit
    $script:LcHome = (Get-ChildItem -LiteralPath $kit -Directory | Select-Object -First 1).FullName
}
. (Join-Path $script:LcHome 'setup\lib.ps1')
$node = Find-Node
if (-not $node -and $pkg.components.node) {
    $dir = Expand-Pinned $pkg.components.node
    $node = (Get-ChildItem -LiteralPath $dir -Recurse -Filter node.exe | Select-Object -First 1).FullName
    $env:Path = (Split-Path $node) + ';' + $env:Path
    New-Item -Type Directory -Force (Join-Path $script:LcHome 'state') | Out-Null
    [IO.File]::WriteAllText((Join-Path $script:LcHome 'state\node-path.txt'),$node)
}
if (-not $node) { throw 'Node 20+ is required. Create a fresh-PC invitation or install Node.js LTS.' }
if (-not (Get-Command git -ErrorAction SilentlyContinue) -and $pkg.components.git) {
    $git = Expand-Pinned $pkg.components.git
    $gitCmd = Join-Path $git 'cmd'
    $env:Path = $gitCmd + ';' + (Join-Path $git 'usr\bin') + ';' + $env:Path
    $userPath = [Environment]::GetEnvironmentVariable('Path','User')
    if (($userPath -split ';') -notcontains $gitCmd) {
        [Environment]::SetEnvironmentVariable('Path',($gitCmd + ';' + $userPath).TrimEnd(';'),'User')
    }
}
& $node (Join-Path $script:LcHome 'bin\join-cli.mjs') $invitePath $fingerprint
exit $LASTEXITCODE
