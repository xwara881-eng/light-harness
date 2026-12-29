# F06. Plain CLI и обратная совместимость

**Дата:** 2026-12-12  
**Версия:** v1-копия `C:\3.8flashnext\light-harness\` (263/263 тестов)

---

## 1. Текущее состояние plain CLI

### 1.1 Запуск

Plain-режим активируется при:
- Флаге `--plain` или `--cli`
- Переменной окружения `HARNESS_PLAIN=1`
- Не-TTY stdin/stdout (пайпы, скрипты, тесты)

**Команда запуска:**
```bash
node src/cli.ts --plain
# или
echo "привет" | node src/cli.ts --plain
```

### 1.2 Архитектура

Plain CLI использует те же компоненты, что и TUI:
- **Agent** (`src/agent/loop.ts`) — агентный цикл
- **Tools** (`src/tools/registry.ts`) — 5 инструментов
- **Provider** (`src/llm/resolve.ts`) — провайдер из env/конфига
- **Printer** (`src/cli.ts:createPrinter()`) — буферизованный вывод

**Отличия от TUI:**
- Нет редактора (LineEditor) — ввод через readline
- Нет рендерера (Renderer) — прямой вывод в stdout
- Нет команд `/model`, `/set`, `/providers` — только `/reset`, `/tools`, `/exit`
- Конфигурация читается из `~/.harness/config.json` (Legacy) или env

### 1.3 Команды plain CLI

| Команда | Описание |
|---------|----------|
| `/reset` | Сбросить контекст сессии |
| `/tools` | Показать список инструментов |
| `/exit`, `/quit` | Выход |
| `Ctrl+C` | Прервать текущий запрос (во время генерации) |

**Остальные команды TUI недоступны в plain-режиме** (это ожидаемо — plain для скриптов и пайпов).

---

## 2. Обратная совместимость

### 2.1 Конфигурация

**Legacy-конфигурация (`~/.harness/config.json`):**
- Plain CLI читает её через `resolveSettings(loadConfig())`
- Поддерживаются все поля: `backend`, `baseUrl`, `model`, `apiKey`, `contextTokens`, `maxSteps`, `protocol`, `providers`, `activeProvider`

**Новая конфигурация 1.0 (`~/.light-harness/config.json`):**
- Создаётся модулем `config-v2.ts` (F05)
- Миграция из Legacy автоматическая при первом запуске
- **Пока не интегрирована в plain CLI** — это задача этапа 5 (навигация, workspace)

### 2.2 Переменные окружения

Plain CLI поддерживает все переменные из roadmap:
- `HARNESS_PROVIDER` — mock | openai | strata | ollama | lmstudio
- `HARNESS_BASE_URL` — URL сервера
- `HARNESS_API_KEY` — API-ключ
- `HARNESS_MODEL` — имя модели
- `HARNESS_STREAM` — 0 для выключения стриминга
- `HARNESS_MAX_STEPS` — лимит шагов цикла
- `HARNESS_CTX` — окно контекста в токенах
- `HARNESS_PROTOCOL` — chat-completions | responses | auto

**Приоритет:** env > config > default (как и в TUI).

### 2.3 Инструменты

Ровно 5 инструментов (неизменно с Legacy):
- `read_file` — чтение файлов ( confined в workspace)
- `write_file` — запись файлов (без подтверждения внутри workspace)
- `edit_file` — редактирование файлов (без подтверждения внутри workspace)
- `run_shell` — запуск shell-команд (с подтверждением y/N)
- `web_search` — поиск в интернете (SSRF-защита)

**Гейт подтверждения:** работает одинаково в TUI и plain:
- `y` / `yes` / `да` — разрешить
- `n` / `no` / пустой Enter — отказать
- `Ctrl+C` — отменить

### 2.4 Провайдеры

Все провайдеры доступны в plain-режиме:
- **mock** — для тестов (скриптованные ответы)
- **openai** — Chat Completions / Responses API
- **lmstudio** — OpenAI-совместимый (LM Studio)
- **llama.cpp** — OpenAI-совместимый (llama.cpp server)
- **strata** — Strata API
- **ollama** — Ollama (/v1)

---

## 3. Переименования команды (этап 3)

### 3.1 Текущее состояние (обновлено 2026-12-12 по решению владельца)

- **Команда:** `light-harness` (основная); `harness` — алиас обратной совместимости (через существующий junction, проверен: exit 0)
- **package.json:** `name: "light-harness"`, `version: "1.0.0-dev.0"`, `bin: { "light-harness": "src/cli.ts", "harness": "src/cli.ts" }`
- **Конфигурация:** `~/.light-harness/config.json` (config-v2); автоматическая идемпотентная миграция из Legacy с сохранением исходника (`ensureMigrated`)

### 3.2 Схема переименования (реализовано)

**Целевое состояние (выполнено):**
- **Команда:** `light-harness` (основная)
- **Алиас:** `harness` (обратная совместимость)
- **Конфигурация:** `~/.light-harness/config.json` (отдельный каталог от Legacy)

**Совместимость:**
- Старая команда `harness` остаётся алиасом (для обратной совместимости)
- Legacy-конфигурация мигрируется автоматически при первом запуске
- Документация обновляется в README/INSTALL

### 3.3 Риски и mitigation

| Риск | Mitigation |
|------|------------|
| Конфликт команды `harness` с Legacy | Алиас `harness` указывает на 1.0; Legacy запускается из своей папки |
| Потеря конфигурации при миграции | Автоматическая миграция из `~/.harness/` в `~/.light-harness/` |
| Несовместимость старых скриптов | Переменная `HARNESS_PLAIN=1` работает как раньше |

---

## 4. Тесты обратной совместимости

### 4.1 Существующие тесты

- `test/cli.test.ts` — plain CLI, createPrinter, SIGINT handler
- `test/loop.test.ts` — агентный цикл (используется в обоих режимах)
- `test/tools.test.ts` — инструменты (не зависят от UI)
- `test/openai.test.ts` — провайдер (не зависит от режима)

**Покрытие:** 263/263 теста проходят, регрессий нет.

### 4.2 Рекомендации для этапа 3

1. **Добавить тест миграции конфигурации:**
   - Legacy-конфиг → config-v2
   - Проверка всех полей (baseUrl, model, apiKey, providers)

2. **Добавить тест plain CLI с новой конфигурацией:**
   - Запуск с `~/.light-harness/config.json`
   - Проверка чтения настроек

3. **Документация:**
   - Обновить README: раздел «Миграция с Legacy»
   - Обновить INSTALL.txt: новая команда `light-harness`

---

## 5. Выводы для Gate F

1. **Plain CLI работает:** использует те же компоненты, что и TUI (Agent, Tools, Provider)
2. **Обратная совместимость сохранена:** Legacy-конфигурация читается, все env-переменные работают
3. **Переименование — задача этапа 3:** команда `light-harness`, отдельный каталог конфигурации
4. **Тесты покрывают обратную совместимость:** 263/263 проходят, регрессий нет

**Следующий шаг:** F07 — тесты переходов состояний и регрессии ядра.

---

## 6. Команды для проверки

```bash
# Plain CLI с mock-провайдером
echo "привет" | node src/cli.ts --plain

# Plain CLI с реальной моделью (LM Studio)
node src/cli.ts --plain
# затем ввести запрос в интерактивном режиме

# Проверка конфигурации
node -e "import('./src/ui/config.ts').then(m => console.log(m.loadConfig()))"
```

**Примечание:** plain-режим не выводит ANSI-коды (NO_COLOR учитывается автоматически).