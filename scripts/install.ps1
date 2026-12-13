param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA "Light Harness"),
    [switch]$NoPath
)

$ErrorActionPreference = "Stop"
$source = Split-Path -Parent $PSScriptRoot
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw "Light Harness requires Node.js 23.6 or newer." }
$runtime = (& $node.Source --version).TrimStart("v")
if ($LASTEXITCODE -ne 0 -or $runtime -notmatch '^\d+\.\d+\.\d+$' -or [version]$runtime -lt [version]"23.6.0") {
    throw "Light Harness requires Node.js 23.6 or newer. Detected: $runtime."
}

$version = (Get-Content -LiteralPath (Join-Path $source "package.json") -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$') { throw "Invalid version in package.json." }
$root = [System.IO.Path]::GetFullPath($InstallRoot)
$versions = Join-Path $root "versions"
$bin = Join-Path $root "bin"
$target = Join-Path $versions $version
$shim = Join-Path $bin "light-harness.cmd"
if (Test-Path -LiteralPath $shim) {
    $item = Get-Item -LiteralPath $shim
    if ($item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or
        (Get-Content -LiteralPath $shim -Raw) -notmatch '\A@echo off\r?\nnode "%~dp0\.\.\\versions\\[\dA-Za-z.-]+\\src\\cli\.ts" %\*\r?\n?\z') {
        throw "An existing command is using $shim. Choose a different -InstallRoot."
    }
}
if (-not $NoPath) {
    $existing = Get-Command light-harness -ErrorAction SilentlyContinue
    if ($existing -and $existing.Source -ne $shim) {
        throw "The 'light-harness' command already resolves to $($existing.Definition). Use -NoPath to keep it and launch this installation by its full path."
    }
}
New-Item -ItemType Directory -Force -Path $versions, $bin | Out-Null

if (Test-Path -LiteralPath $target) {
    if (-not (Test-Path -LiteralPath (Join-Path $target ".installed") -PathType Leaf)) {
        throw "Version directory exists without a completion marker: $target"
    }
} else {
    $stage = Join-Path $versions (".install-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $stage | Out-Null
    try {
        Copy-Item -LiteralPath (Join-Path $source "src") -Destination $stage -Recurse
        foreach ($name in @("package.json", "LICENSE")) {
            Copy-Item -LiteralPath (Join-Path $source $name) -Destination $stage
        }
        New-Item -ItemType File -Path (Join-Path $stage ".installed") | Out-Null
        [System.IO.Directory]::Move($stage, $target)
    } finally {
        if (Test-Path -LiteralPath $stage) {
            $resolved = (Resolve-Path -LiteralPath $stage).Path
            if ($resolved -eq $stage -and (Get-Item -LiteralPath $resolved).Parent.FullName -eq $versions) {
                Remove-Item -LiteralPath $resolved -Recurse -Force
            }
        }
    }
}

$shimText = "@echo off" + [Environment]::NewLine + ('node "%~dp0..\versions\{0}\src\cli.ts" %*' -f $version) + [Environment]::NewLine
[System.IO.File]::WriteAllText($shim, $shimText, [System.Text.Encoding]::ASCII)
if (-not $NoPath) {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @($userPath -split ";" | Where-Object { $_ -and $_.TrimEnd('\') -ne $bin.TrimEnd('\') })
    [Environment]::SetEnvironmentVariable("Path", (@($bin) + $entries -join ";"), "User")
}
Write-Host "Installed Light Harness $version at $shim"
