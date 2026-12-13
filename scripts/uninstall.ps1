$ErrorActionPreference = "Stop"
$npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$npm) { throw 'npm is required to remove the global commands.' }
& $npm.Source unlink -g light-harness-legacy
if ($LASTEXITCODE -ne 0) { throw "npm unlink failed with exit code $LASTEXITCODE." }
Write-Host 'Commands removed. User configuration was left intact.' -ForegroundColor Green
