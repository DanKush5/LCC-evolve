# lc launcher: starts the local model server (if not running), then your harness (Claude Code or Codex) here.
#   start.ps1                 start server + harness CLI in the current folder
#   start.ps1 -NoHarness      only start the server
#   start.ps1 <args>          extra args go to the harness CLI
param([switch]$NoHarness, [Parameter(ValueFromRemainingArguments = $true)] $HarnessArgs)
$ErrorActionPreference = 'Stop'
$lc = Join-Path $PSScriptRoot 'bin\lc.cmd'      # finds node by itself (PATH, Program Files, state\node-path.txt)
# node and the harness CLI (claude/codex) often live in the same prefix (a conda env, an nvm folder): make that prefix reachable
# from a plain terminal when the CLI is not on PATH yet. node-path.txt holds the full path of node (written by setup.ps1).
$np = Join-Path $PSScriptRoot 'state\node-path.txt'
if (-not (Get-Command claude -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $np)) {
  $nodeDir = Split-Path -Parent ((Get-Content -Raw $np).Trim())
  if ($nodeDir -and (Test-Path -LiteralPath $nodeDir)) { $env:Path = "$nodeDir;$nodeDir\Scripts;$env:Path" }
}

& $lc start
if ($LASTEXITCODE -ne 0) { throw 'local model server failed to start (see logs\server.log; run: lc health)' }
if ($NoHarness) { return }

# harness comes from the chosen profile (user.json "profile" -> config\profiles\<name>.json)
$profile = 'anthropic'
$uj = Join-Path $PSScriptRoot 'user.json'
if (Test-Path -LiteralPath $uj) { try { $p = (Get-Content -Raw $uj | ConvertFrom-Json).profile; if ($p) { $profile = $p } } catch {} }
$harness = 'claude-code'
$pj = Join-Path $PSScriptRoot "config\profiles\$profile.json"
if (Test-Path -LiteralPath $pj) { try { $h = (Get-Content -Raw $pj | ConvertFrom-Json).harness; if ($h) { $harness = $h } } catch {} }

$hint = 'A local coding model is running (check with: lc health). For any request that writes or changes code, use the local-coder skill: plan and verify yourself, delegate the code writing, tests and first-pass reviews to the local model through the lc CLI.'
if ($harness -eq 'codex') {
  if (-not (Get-Command codex -ErrorAction SilentlyContinue)) { throw 'codex CLI not found: npm install -g @openai/codex' }
  & codex $hint @HarnessArgs
} else {
  if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { throw 'claude CLI not found: npm install -g @anthropic-ai/claude-code' }
  & claude --append-system-prompt $hint @HarnessArgs
}
