[CmdletBinding()]
param(
  [string]$Archive,
  [switch]$CliOnly,
  [switch]$SkipKotlinCache
)
$ErrorActionPreference = 'Stop'
$node = Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$npm = Get-Command npm.cmd -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$version = [Version]((& $node -p 'process.versions.node').Trim())
if ($version.Major -lt 24) { throw 'Node.js 24 or newer is required.' }
if (-not $Archive) {
  $package = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '..\package.json') -Encoding utf8 | ConvertFrom-Json
  $Archive = Join-Path $PSScriptRoot ("..\dist\local-code-graph-" + $package.version + ".tgz")
}
$Archive = (Resolve-Path -LiteralPath $Archive).Path
# npm's separate update notifier can contact the registry even in offline
# mode. Disable it explicitly for both invocations, without changing npmrc.
$root = (& $npm root -g --offline --no-update-notifier).Trim()
if ($LASTEXITCODE -ne 0 -or -not $root) { throw 'Cannot resolve the user npm directory.' }
$target = Join-Path $root 'local-code-graph'
$existing = Get-Command lcg -ErrorAction SilentlyContinue | Select-Object -First 1
if ($existing -and ((Split-Path -Parent $existing.Source) -ne (Split-Path -Parent $root))) {
  throw "lcg is already defined elsewhere: $($existing.Source)"
}
if (Test-Path -LiteralPath $target) {
  $manifest = Get-Content -Raw -LiteralPath (Join-Path $target 'package.json') -Encoding utf8 | ConvertFrom-Json
  if ($manifest.name -ne 'local-code-graph' -or $manifest.description -notlike 'Offline, incremental code navigation*') {
    throw "Another package is installed at $target"
  }
}
& $npm install --global --offline --no-update-notifier --ignore-scripts --no-fund --no-audit $Archive
if ($LASTEXITCODE -ne 0) { throw 'Offline package installation failed.' }
$cli = Join-Path $target 'bin\lcg.mjs'
if (-not $SkipKotlinCache) {
  $pin = Join-Path $target 'scripts\pin-kotlin.mjs'
  if (Test-Path -LiteralPath $pin -PathType Leaf) {
    & $node $pin --if-available
    if ($LASTEXITCODE -ne 0) { throw 'Could not verify the pinned Kotlin compiler. Check the local JARs.' }
  }
  $prepare = Join-Path $target 'scripts\prepare-kotlin.mjs'
  if (Test-Path -LiteralPath $prepare -PathType Leaf) {
    & $node $prepare --if-available
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not prepare shared classes. The ordinary compiler remains available.' }
  }
}
& $node (Join-Path $target 'scripts\smoke.mjs') $cli
if ($LASTEXITCODE -ne 0) { throw 'The installed binary failed the local preflight. Codex settings were not changed.' }
if (-not $CliOnly) {
  $python = Get-Command python.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
  & $python (Join-Path $target 'scripts\codex_config.py') apply --cli $cli --node $node
  if ($LASTEXITCODE -ne 0) { throw 'Codex registration failed.' }
  & $python (Join-Path $target 'scripts\codex_config.py') check
  if ($LASTEXITCODE -ne 0) { throw 'Codex registration verification failed.' }
}
Write-Output "Local Code Graph installed: $cli"
