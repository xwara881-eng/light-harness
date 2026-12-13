#!/usr/bin/env bash
# Запуск харнесса из любого каталога без установки: передаёт аргументы CLI.
# Пример: ./scripts/run.sh "что такое квантовая запутанность?"
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$ROOT/src/cli.ts" "$@"