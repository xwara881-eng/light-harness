# Запуск харнесса из любого каталога без установки: передаёт аргументы CLI.
# Пример: .\scripts\run.ps1 "что такое квантовая запутанность?"
$root = Split-Path -Parent $PSScriptRoot
node "$root\src\cli.ts" @args
exit $LASTEXITCODE