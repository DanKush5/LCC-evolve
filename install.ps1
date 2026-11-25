# Compatibility wrapper: the installer is now setup.ps1 (all arguments are passed through).
& (Join-Path $PSScriptRoot 'setup.ps1') @args
