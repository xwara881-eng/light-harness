$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$ver = (Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
if ($ver -notmatch '^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$') { throw "Некорректная версия." }
$dist = Join-Path $root "dist"
New-Item -ItemType Directory -Path $dist -Force | Out-Null
$zip = Join-Path $dist "light-harness-$ver.zip"
$temp = Join-Path $dist (".archive-" + [guid]::NewGuid().ToString("N") + ".tmp")

$publicFiles = @(
    "package.json", "README.md", "INSTALL.txt", "LICENSE", "CHANGELOG.md", "KNOWN_ISSUES.md",
    "docs/WT_PROFILE.example.json", "docs/RELEASES.md",
    "scripts/install.ps1", "scripts/install.sh", "scripts/run.ps1", "scripts/run.sh"
)
$sources = Get-ChildItem -LiteralPath (Join-Path $root "src") -Recurse -File -Filter "*.ts" |
    ForEach-Object { $_.FullName.Substring($root.Length + 1).Replace('\', '/') }
$files = @($publicFiles) + @($sources)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    $stream = [System.IO.File]::Open($temp, [System.IO.FileMode]::CreateNew)
    try {
        $archive = [System.IO.Compression.ZipArchive]::new($stream, [System.IO.Compression.ZipArchiveMode]::Create, $true)
        try {
            foreach ($file in ($files | Sort-Object)) {
                $local = Join-Path $root $file
                $item = Get-Item -LiteralPath $local
                if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                    throw "Ссылка не входит в релизный архив: $file"
                }
                [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $local, $file) | Out-Null
            }
        } finally {
            $archive.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
    Move-Item -LiteralPath $temp -Destination $zip -Force
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
}
$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  light-harness-$ver.zip" | Set-Content -LiteralPath ($zip + ".sha256") -Encoding ascii
Write-Host "Архив: $zip"
Write-Host "SHA-256: $hash"
