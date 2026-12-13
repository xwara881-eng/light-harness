# Install the legacy command and its compatibility alias with npm link.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$node) { throw 'Light Harness Legacy requires Node.js 23.6 or newer.' }
$nodeVersion = (& $node.Source --version) -replace '^v', ''
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^\d+\.\d+\.\d+$' -or [version]$nodeVersion -lt [version]'23.6.0') {
    throw "Light Harness Legacy requires Node.js 23.6 or newer. Detected: $nodeVersion."
}
$npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$npm) { throw 'npm is required for npm link.' }

Push-Location -LiteralPath $root
try {
    & $npm.Source link
    if ($LASTEXITCODE -ne 0) { throw "npm link failed with exit code $LASTEXITCODE." }
} finally {
    Pop-Location
}

if (Get-Command light-harness-legacy -ErrorAction SilentlyContinue) {
    Write-Host 'Run light-harness-legacy to start. Configuration: ~/.harness/config.json.' -ForegroundColor Green
} else {
    Write-Host 'npm link succeeded. Open a new terminal to use light-harness-legacy.' -ForegroundColor Yellow
}
