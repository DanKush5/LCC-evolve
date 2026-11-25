# Parser-check PowerShell files: exit 1 and print errors if any has a syntax error.
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Files)
$bad = 0
foreach ($f in $Files) {
  $t = $null; $e = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $f).Path, [ref]$t, [ref]$e)
  if ($e.Count) { $bad++; $e | ForEach-Object { "$f`:$($_.Extent.StartLineNumber): $($_.Message)" } } else { "ok $f" }
}
exit $(if ($bad) { 1 } else { 0 })
