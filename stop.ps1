# Stops the local model server and everything lc started (same as: lc stop).
$lc = Join-Path $PSScriptRoot 'bin\lc.cmd'
& $lc stop @args
