# Сборка пользовательского архива Light Harness Legacy (B06).
# Содержимое: src/, scripts/, package.json, README.md, INSTALL.txt.
# Тесты в пользовательский архив НЕ входят — исходники с тестами это сама папка
# light-harness-legacy. Имя ZIP = релиз-тег (v1.0.0), не версия кода (0.3.0).
# Записи ZIP — через slash (исправление L12/B06: backslash ломает Linux/macOS).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$relTag = "v1.0.0"
$stage = Join-Path $env:TEMP "light-harness-legacy-dist-$relTag"
$dist = Join-Path $root "dist"

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage | Out-Null
New-Item -ItemType Directory -Path $dist -Force | Out-Null

Copy-Item "$root\src" "$stage\src" -Recurse
Copy-Item "$root\scripts" "$stage\scripts" -Recurse
Copy-Item "$root\package.json", "$root\README.md" $stage

@'
LIGHT HARNESS LEGACY — установка на другое устройство
=====================================================

Замороженная стабильная редакция Light Harness (код 0.3.0, релиз-тег
legacy-v1.0.0). Только сопровождение: багфиксы, безопасность, совместимость;
новые функции — в отдельной версии 1.0.

Требование: Node.js >= 23.6 (проверить: node --version).
Никаких npm install не нужно: у проекта ноль зависимостей.

Windows (PowerShell в папке архива):
    powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
        (или просто .\scripts\install.ps1, если политика это позволяет)
    light-harness-legacy         # запуск из любого каталога
    # алиас `harness` тоже работает (совместимость со старой командой)
    # без установки: powershell -ExecutionPolicy Bypass -File .\scripts\run.ps1 "ваш вопрос"

Linux/macOS (терминал в папке архива):
    chmod +x scripts/install.sh scripts/run.sh
    ./scripts/install.sh
    light-harness-legacy
    # без установки: ./scripts/run.sh "ваш вопрос"

Первый запуск откроет мастер: бэкенд (LM Studio / llama.cpp / любой
OpenAI-совместимый), URL, список моделей. Настройки хранятся в
~/.harness/config.json; менять можно командами /model и /set.

Интерактивный интерфейс (TUI) требует терминала; в пайпах и скриптах
автоматически включается plain-режим (или флаг --plain).
'@ | Set-Content "$stage\INSTALL.txt" -Encoding utf8

$staged = (Get-ChildItem $stage -Recurse -File | Measure-Object).Count
$zip = Join-Path $dist "light-harness-legacy-$relTag.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$fs = [System.IO.File]::Open($zip, [System.IO.FileMode]::Create)
$za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
Get-ChildItem $stage -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($stage.Length + 1).Replace('\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($za, $_.FullName, $rel) | Out-Null
}
$za.Dispose()
$fs.Dispose()
Remove-Item $stage -Recurse -Force
$size = (Get-Item $zip).Length
Write-Host "Архив собран: $zip"
Write-Host "Записей: $staged; размер: $size байт"