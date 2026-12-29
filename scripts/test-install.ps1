param(
    [string]$Archive,
    [string]$PreviousArchive = (Join-Path (Split-Path -Parent $PSScriptRoot) "dist\light-harness-1.0.0-rc.4.zip")
)

$ErrorActionPreference = "Stop"
if (!$Archive) {
    $project = Split-Path -Parent $PSScriptRoot
    $version = (Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json).version
    $Archive = Join-Path $project "dist\light-harness-$version.zip"
}
$testRoot = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist'
$temp = Join-Path $testRoot ('.install-test-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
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

function Assert-ArchiveHash([string]$Path) {
    $manifest = (Get-Content -LiteralPath ($Path + '.sha256') -Raw).Trim() -split '\s+', 2
    Assert-Equal (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() $manifest[0] 'archive SHA-256'
    Assert-Equal (Split-Path -Leaf $Path) $manifest[1] 'archive name in manifest'
}

try {
    $cyrillic = -join (@(0x442, 0x435, 0x441, 0x442) | ForEach-Object { [char]$_ })
    $source = Join-Path $temp "Source $cyrillic"
    $previous = Join-Path $temp "Previous $cyrillic"
    $root = Join-Path $temp "App $cyrillic"
    $clean = Join-Path $temp "Clean $cyrillic"
    $collision = Join-Path $temp "Collision $cyrillic"
    $work = Join-Path $temp "Workspace $cyrillic"
    $data = Join-Path $temp "Data $cyrillic"
    New-Item -ItemType Directory -Path $work, (Join-Path $data 'sessions-v1'), (Join-Path $data 'legacy') | Out-Null
    Set-Content -LiteralPath (Join-Path $data 'preferences.json') -Value '{"mode":"minimal","model":"preserved-model"}' -Encoding ascii
    Set-Content -LiteralPath (Join-Path $data 'legacy\config.json') -Value '{"model":"legacy-model"}' -Encoding ascii
    $oldUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:HARNESS_CONFIG = Join-Path $data "preferences.json"
    $env:HARNESS_SESSIONS_DIR = Join-Path $data "sessions-v1"
    $env:HARNESS_PROVIDER = "mock"
    $env:HARNESS_MOCK_SCRIPT = '[{"content":"archive-fixture-ready"}]'

    Assert-ArchiveHash $Archive
    Assert-ArchiveHash $PreviousArchive
    Expand-Archive -LiteralPath $Archive -DestinationPath $source
    Expand-Archive -LiteralPath $PreviousArchive -DestinationPath $previous
    $previousVersion = (Get-Content -LiteralPath (Join-Path $previous 'package.json') -Raw | ConvertFrom-Json).version
    $currentVersion = (Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw | ConvertFrom-Json).version
    # RC.1 is still accepted as an explicit fixture. Its installer lacks a BOM.
    if ($previousVersion -eq '1.0.0-rc.1') {
        Copy-Item -LiteralPath (Join-Path $source 'scripts\install.ps1') -Destination (Join-Path $previous 'scripts\install.ps1') -Force
    }
    Invoke-Installer $source $clean
    Assert-Equal (& (Join-Path $clean 'bin\light-harness.cmd') --version) "light-harness $currentVersion" 'clean install'
    $shim = Join-Path $root 'bin\light-harness.cmd'
    Invoke-Installer $previous $root
    Invoke-Installer $previous $root
    Assert-Equal (& $shim --version) "light-harness $previousVersion" 'reinstall'

    $fixture = Join-Path $temp 'session-fixture.mjs'
    @'
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [versionDir, workspace, mode] = process.argv.slice(2);
const { SessionStore, newSession } = await import(pathToFileURL(path.join(versionDir, "src/ui/sessions.ts")));
const store = new SessionStore(process.env);
if (mode === "create") {
  const session = newSession();
  session.title = "Prior release test";
  session.turns.push({ prompt: "persisted prompt", state: "done", events: [{ type: "text_delta", text: "persisted answer" }] });
  session.context = [{ role: "user", content: "persisted prompt" }, { role: "assistant", content: "persisted answer" }];
  store.save(workspace, session, []);
} else {
  const session = store.load(workspace, store.list(workspace)[0].id);
  assert.equal(session.context[1].content, "persisted answer");
  assert.deepEqual(session.turns[0].events, [{ type: "text_delta", text: "persisted answer" }]);
}
'@ | Set-Content -LiteralPath $fixture -Encoding ascii
    & node $fixture (Join-Path $root "versions\$previousVersion") $work create
    if ($LASTEXITCODE -ne 0) { throw 'Could not create session with the previous release' }
    $dataFiles = @(Get-ChildItem -LiteralPath $data -Recurse -File | Select-Object -ExpandProperty FullName)
    $hashes = @($dataFiles | ForEach-Object { (Get-FileHash -LiteralPath $_).Hash })

    Invoke-Installer $source $root
    Invoke-Installer $source $root
    Assert-Equal (& $shim --version) "light-harness $currentVersion" 'upgrade'
    if (!(Test-Path -LiteralPath (Join-Path $root "versions\$previousVersion\.installed"))) {
        throw 'The previous version was removed'
    }
    & node $fixture (Join-Path $root "versions\$currentVersion") $work check
    if ($LASTEXITCODE -ne 0) { throw 'Upgraded application could not read the previous session' }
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

    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ($resolved -ne $root -or (Split-Path -Parent $resolved) -ne $temp) { throw "Invalid temporary install path: $resolved" }
    Remove-Item -LiteralPath $resolved -Recurse -Force
    for ($index = 0; $index -lt $dataFiles.Length; $index++) {
        Assert-Equal (Get-FileHash -LiteralPath $dataFiles[$index]).Hash $hashes[$index] $dataFiles[$index]
    }
    Assert-Equal ([Environment]::GetEnvironmentVariable("Path", "User")) $oldUserPath 'user PATH'
    Write-Host "Clean install, reinstall, $previousVersion -> $currentVersion, saved session, command collisions, runtime check, Unicode non-TTY launch and uninstall passed."
} finally {
    Get-ChildItem Env:HARNESS_* | ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, "Process") }
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $oldEnv[$name], "Process") }
    $resolved = (Resolve-Path -LiteralPath $temp).Path
    if ($resolved -eq $temp -and (Split-Path -Parent $resolved) -eq $testRoot) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
