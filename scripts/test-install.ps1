param(
    [string]$Archive,
    [string]$PreviousArchive = (Join-Path (Split-Path -Parent $PSScriptRoot) "dist\light-harness-1.0.0-rc.1.zip")
)

$ErrorActionPreference = "Stop"
if (!$Archive) {
    $project = Split-Path -Parent $PSScriptRoot
    $version = (Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json).version
    $Archive = Join-Path $project "dist\light-harness-$version.zip"
}
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("lh-install-test-" + [guid]::NewGuid().ToString("N"))
$null = New-Item -ItemType Directory -Path $temp
$names = @(Get-ChildItem Env:HARNESS_* | Select-Object -ExpandProperty Name)
$oldEnv = @{}
foreach ($name in $names) {
    $oldEnv[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
    [Environment]::SetEnvironmentVariable($name, $null, "Process")
}

function Assert-Equal($Actual, $Expected, [string]$Context) {
    if ($Actual -cne $Expected) { throw "$Context expected '$Expected', got '$Actual'" }
}

function Invoke-Installer([string]$Source, [string]$Root) {
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Source "scripts\install.ps1") -InstallRoot $Root -NoPath
    if ($LASTEXITCODE -ne 0) { throw "Installer exited with $LASTEXITCODE" }
}

try {
    $cyrillic = -join (@(0x442, 0x435, 0x441, 0x442) | ForEach-Object { [char]$_ })
    $source = Join-Path $temp "Source $cyrillic"
    $previous = Join-Path $temp "Previous $cyrillic"
    $root = Join-Path $temp "App $cyrillic"
    $collision = Join-Path $temp "Collision $cyrillic"
    $work = Join-Path $temp "Workspace $cyrillic"
    $data = Join-Path $temp "Data $cyrillic"
    $dataPaths = @("preferences.json", "sessions-v1\record.json", "legacy\config.json")
    New-Item -ItemType Directory -Path $work, (Join-Path $data 'sessions-v1'), (Join-Path $data 'legacy') | Out-Null
    foreach ($relative in $dataPaths) { Set-Content -LiteralPath (Join-Path $data $relative) -Value '{}' -Encoding ascii }
    $hashes = @($dataPaths | ForEach-Object { (Get-FileHash -LiteralPath (Join-Path $data $_)).Hash })
    $oldUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:HARNESS_CONFIG = Join-Path $data "preferences.json"
    $env:HARNESS_SESSIONS_DIR = Join-Path $data "sessions-v1"
    $env:HARNESS_PROVIDER = "mock"
    $env:HARNESS_MOCK_SCRIPT = '[{"content":"archive-fixture-ready"}]'

    Expand-Archive -LiteralPath $Archive -DestinationPath $source
    Expand-Archive -LiteralPath $PreviousArchive -DestinationPath $previous
    $previousVersion = (Get-Content -LiteralPath (Join-Path $previous 'package.json') -Raw | ConvertFrom-Json).version
    $currentVersion = (Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw | ConvertFrom-Json).version
    # Reproduce an installed rc.1 from its archived files. Use the current
    # installer with that payload because rc.1's script lacks a UTF-8 BOM.
    Copy-Item -LiteralPath (Join-Path $source 'scripts\install.ps1') -Destination (Join-Path $previous 'scripts\install.ps1') -Force
    $shim = Join-Path $root 'bin\light-harness.cmd'
    Invoke-Installer $previous $root
    Invoke-Installer $previous $root
    Assert-Equal (& $shim --version) "light-harness $previousVersion" 'reinstall'
    Invoke-Installer $source $root
    Invoke-Installer $source $root
    Assert-Equal (& $shim --version) "light-harness $currentVersion" 'upgrade'
    if (!(Test-Path -LiteralPath (Join-Path $root "versions\$previousVersion\.installed"))) {
        throw 'The previous version was removed'
    }
    Push-Location -LiteralPath $work
    try {
        $plain = 'test archive' | & $shim | Out-String
        if ($LASTEXITCODE -ne 0 -or $plain -notmatch 'archive-fixture-ready' -or $plain.Contains([char]27)) {
            throw "Unexpected non-TTY output: $plain"
        }
    } finally { Pop-Location }

    $foreign = Join-Path $collision 'bin\light-harness.cmd'
    New-Item -ItemType Directory -Path (Split-Path -Parent $foreign) | Out-Null
    Set-Content -LiteralPath $foreign -Value '@echo foreign-command' -Encoding ascii
    $before = (Get-FileHash -LiteralPath $foreign).Hash
    $rejected = $false
    try { & (Join-Path $source 'scripts\install.ps1') -InstallRoot $collision -NoPath }
    catch {
        if ($_.Exception.Message -notmatch 'existing command') { throw }
        $rejected = $true
    }
    if (!$rejected) { throw 'Installer accepted a foreign command shim' }
    Assert-Equal (Get-FileHash -LiteralPath $foreign).Hash $before 'foreign shim'

    $previousPath = $env:Path
    try {
        $env:Path = (Split-Path -Parent $foreign) + ';' + $previousPath
        $rejected = $false
        try { & (Join-Path $source 'scripts\install.ps1') -InstallRoot $root }
        catch {
            if ($_.Exception.Message -notmatch 'already resolves to') { throw }
            $rejected = $true
        }
        if (!$rejected) { throw 'Installer shadowed an existing PATH command' }

        $oldRuntime = Join-Path $temp 'old-runtime'
        New-Item -ItemType Directory -Path $oldRuntime | Out-Null
        Set-Content -LiteralPath (Join-Path $oldRuntime 'node.cmd') -Value '@echo v22.16.0' -Encoding ascii
        $env:Path = $oldRuntime + ';' + $previousPath
        $rejected = $false
        try { & (Join-Path $source 'scripts\install.ps1') -InstallRoot $root -NoPath }
        catch {
            if ($_.Exception.Message -notmatch 'requires Node.js 23.6 or newer') { throw }
            $rejected = $true
        }
        if (!$rejected) { throw 'Installer accepted an unsupported Node.js version' }
    } finally { $env:Path = $previousPath }

    Remove-Item -LiteralPath $root -Recurse -Force
    for ($index = 0; $index -lt $dataPaths.Length; $index++) {
        Assert-Equal (Get-FileHash -LiteralPath (Join-Path $data $dataPaths[$index])).Hash $hashes[$index] $dataPaths[$index]
    }
    Assert-Equal ([Environment]::GetEnvironmentVariable("Path", "User")) $oldUserPath 'user PATH'
    Write-Host 'Clean install, reinstall, upgrade, command collisions, runtime check, Unicode non-TTY launch and uninstall passed.'
} finally {
    Get-ChildItem Env:HARNESS_* | ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, "Process") }
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $oldEnv[$name], "Process") }
    Remove-Item -LiteralPath $temp -Recurse -Force
}
