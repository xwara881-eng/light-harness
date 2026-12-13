#!/usr/bin/env bash
# Установка Light Harness Legacy в систему (Linux/macOS): глобальная команда
# `light-harness-legacy` (алиас `harness` сохранён для совместимости).
# Требования: Node.js >= 23.6 (нативная поддержка TS без сборки).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

NODE_VERSION="$(node --version | sed 's/^v//')"
if [[ ! "$NODE_VERSION" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || \
    (( 10#${BASH_REMATCH[1]:-0} < 23 || (10#${BASH_REMATCH[1]:-0} == 23 && 10#${BASH_REMATCH[2]:-0} < 6) )); then
    echo "Требуется Node.js >= 23.6, сейчас $NODE_VERSION. Обновите Node и повторите." >&2
    exit 1
fi

command -v npm >/dev/null 2>&1 || { echo "npm не найден — установите Node.js с npm." >&2; exit 1; }
echo "npm link из $ROOT …"
(cd "$ROOT" && npm link)

if command -v light-harness-legacy >/dev/null 2>&1; then
    echo "Готово: команда \`light-harness-legacy\` доступна из любого каталога (алиас \`harness\` тоже работает)."
    echo "Первый запуск: light-harness-legacy  (мастер выберет бэкенд и модель, конфиг в ~/.harness/config.json)"
else
    echo "npm link выполнен, но \`light-harness-legacy\` не найден в PATH — переоткройте терминал." >&2
    exit 1
fi
