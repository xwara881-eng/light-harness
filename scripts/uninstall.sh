#!/usr/bin/env bash
set -euo pipefail
command -v npm >/dev/null 2>&1 || { echo "npm не найден." >&2; exit 1; }
npm unlink -g light-harness-legacy
echo "Команды удалены. Пользовательский конфиг оставлен без изменений."
