# Использование CLI

Актуальная версия исходников — `1.0.0-rc.6.2` (`package.json`). Требуется Node.js **23.6 или новее**. Внешние npm-зависимости не нужны.

## Запуск и флаги

```sh
light-harness                 # TUI в интерактивном терминале
light-harness --plain         # readline/plain
light-harness --cli           # тот же plain-режим
light-harness --version       # напечатать версию и выйти
node src/cli.ts               # запуск из дерева исходников
```

Если stdin или stdout не подключены к TTY, приложение автоматически выбирает plain-режим. `HARNESS_PLAIN=1` также принудительно включает его. Отдельного CLI-флага `--help` код не реализует: в TUI используйте `/help`.

Установка из распакованного дистрибутива:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

```sh
bash scripts/install.sh
```

## Команды TUI

Команды вводятся в чате. Команды, меняющие сессию или настройки, во время генерации недоступны.

| Команда | Действие |
|---|---|
| `/help` | Показать справку. |
| `/clear` | Очистить экран, не сбрасывая контекст. |
| `/reset` | Сбросить контекст текущего диалога. |
| `/resume` | Продолжить последнюю прерванную задачу. Перед повтором действий проверяется состояние. |
| `/workspace [путь]` | Выбрать рабочую папку или перейти в указанный каталог. |
| `/model` | Выбрать провайдера и модель из меню/списка сервера. |
| `/providers` | Открыть меню провайдеров. |
| `/providers list` | Показать именованные провайдеры. |
| `/provider [имя]` | Выбрать провайдера либо открыть меню. |
| `/import-opencode` | Импортировать найденные в проекте настройки провайдера из `opencode.json`. |
| `/mode [minimal\|normal\|high\|chat-plus]` | Выбрать режим агента или открыть меню. |
| `/confirm` | Открыть настройки подтверждений. |
| `/confirm status` | Показать действующие правила. |
| `/confirm shell\|edits\|manual\|read-only\|auto\|custom` | Выбрать политику. Начальный режим — `shell`. |
| `/confirm <инструмент> ask\|allow\|deny` | Настроить правило отдельного инструмента. |
| `/confirm reset` | Вернуть политику `shell`. |
| `/search [auto\|exa\|brave\|builtin]` | Выбрать источник веб-поиска. |
| `/search status` | Показать выбранный источник. |
| `/jobs` | Список фоновых команд. |
| `/jobs start <команда>` | Запустить команду в рабочей папке. |
| `/jobs log [номер]` | Показать вывод задачи (без номера — меню в TUI). |
| `/jobs stop [номер]` | Остановить задачу (без номера — меню в TUI). |
| `/image` | Открыть меню вложений. |
| `/image <путь> [вопрос]` | Добавить изображение; при наличии вопроса отправить его сразу. Несколько путей можно перечислить через пробел. |
| `/image paste` | Вставить изображение из буфера обмена. |
| `/image pick` | Выбрать файлы в системном диалоге (Windows). |
| `/image list` / `/image clear` | Показать или очистить ожидающие вложения. |
| `/session` / `/sessions` | Меню сессий. |
| `/session new [имя]` | Создать сессию. |
| `/session rename [имя]` | Переименовать текущую сессию. |
| `/session older` | Показать более раннюю часть истории. |
| `/session list` | Вывести ID и имена сессий рабочего каталога. |
| `/session open [id]` / `/session delete [id]` | Открыть или удалить сессию; без ID откроется меню. |
| `/session on` / `/session off` / `/session save` | Включить, выключить или открыть настройку сохранения сессий. |
| `/settings` | Открыть меню настроек. |
| `/set` | Открыть меню настроек. |
| `/set <ключ> [значение]` | Выбрать или изменить настройку; список ключей ниже. |
| `/status` | Показать подключение, модель и сведения о контексте. |
| `/reasoning [номер\|expand\|collapse]` | Открыть меню, показать сегмент или изменить отображение reasoning. Также принимает `display`. |
| `/effort [none\|minimal\|low\|medium\|high]` | Задать уровень reasoning; без аргумента — меню, `list` — текущее значение. |
| `/tools [номер\|last\|list]` | Меню вызовов, полный последний результат или список вызовов. |
| `/history` / `/history list` | Выбрать прошлый запрос или вывести список последних запросов. |
| `/q`, `/quit`, `/exit` | Завершить работу. |

Настройки `/set`:

- `baseUrl`, `model`, `apiKey`, `userAgent` — сервер, модель и параметры подключения;
- `protocol` — `auto`, `chat-completions` или `responses` (`chat` принимается как старое имя Chat Completions);
- `reasoningEffort` — `minimal`, `low`, `medium`, `high` или `none`;
- `store` — `auto`, `true` или `false`;
- `contextTokens`, `maxOutputTokens` — автоматический режим или числовое значение;
- `maxSteps` — `auto` или целое от 1 до 1024. По умолчанию 64 шага в minimal, 128 в normal и Chat Plus, 256 в high. Предел веб-вызовов в исследовательских режимах — 24;
- `icons` — `auto`, `nerd` или `ascii`.

Примеры:

```text
/mode high
/set protocol responses
/set contextTokens 32768
/confirm run_shell ask
/search exa
/jobs start npm test
```

## Команды plain-режима

Plain-режим — readline-оболочка, а не полный TUI. Кроме обычного текста, в обработчике реализованы `/exit` и `/quit`, `/reset`, `/tools`, `/mode [режим]`, `/confirm [status|режим|инструмент правило]`, `/search [источник]`, `/jobs [start|log|stop ...]`, `/image [paste|пути...]` и `/resume`. Команды TUI вроде `/settings`, `/workspace`, `/session` и `/model` в plain-обработчике не реализованы; перед запуском задайте подключение через переменные окружения или конфигурацию.

Пример:

```sh
HARNESS_PROVIDER=openai HARNESS_BASE_URL=http://127.0.0.1:8080/v1 HARNESS_MODEL=my-model light-harness --plain
```

## Клавиши TUI

- `Alt+Enter` — новая строка; `↑`/`↓` — история ввода; `Ctrl+Z` — отмена редактирования.
- `Tab` — меню режима; в slash-команде — автодополнение, `Shift+Tab` — меню режима.
- `Ctrl+P` — палитра, `Ctrl+W` — папки, `Alt+M` — модели, `Alt+C` — подтверждения, `Alt+I` — вложения, `Alt+S` — веб-поиск.
- `PgUp`/`PgDn` и колесо мыши — прокрутка истории.
- `Ctrl+C` во время генерации прерывает её; в простое завершает работу.

## Переменные окружения

Обычно переменные подключения и агента перекрывают соответствующие значения конфигурации.

| Переменная | Значение |
|---|---|
| `HARNESS_CONFIG` | Путь к файлу конфигурации. |
| `HARNESS_CONFIG_DIR` | Каталог конфигурации; файл называется `config.json`. Игнорируется, если задан `HARNESS_CONFIG`. |
| `HARNESS_PROVIDER` | `lmstudio`, `openai`, `ollama`, `strata` или `mock`. Для Strata по умолчанию используется `http://127.0.0.1:8080/v1`. |
| `HARNESS_BASE_URL` | Базовый URL API, например `http://127.0.0.1:1234/v1`. |
| `HARNESS_MODEL` | ID модели; если не задан, используется первая модель из `GET /v1/models`. |
| `HARNESS_API_KEY` | Bearer-ключ API. Для локального сервера Strata перекрывает ключ из `state.json`. |
| `HARNESS_PROTOCOL` | `auto` (значение по умолчанию), `chat-completions` или `responses`; также принимается старое значение `chat`. В `auto` переход на Responses API происходит только при соответствующем отказе Chat Completions. |
| `HARNESS_REASONING_EFFORT` | Уровень reasoning, передаваемый Responses API. |
| `HARNESS_STORE` | `1` включает, `0` выключает параметр `store` для Responses API. |
| `HARNESS_USER_AGENT` | Дополнительный HTTP User-Agent. |
| `HARNESS_CTX` | Размер окна контекста в токенах; `0` отключает ограничение. Если не задан, локальный сервер может сообщить размер окна. |
| `HARNESS_MAX_OUTPUT_TOKENS` | Положительный лимит выходных токенов. Старый алиас в резолвере — `HARNESS_MAX_TOKENS`. |
| `HARNESS_MAX_STEPS` | Общий предел шагов агента: целое от 1 до 1024. Перекрывает лимит режима. |
| `HARNESS_MODE` | `minimal`, `normal`, `high` или `chat-plus`. По умолчанию `normal`. |
| `HARNESS_STREAM` | Значение `0` отключает потоковую выдачу модели. |
| `HARNESS_PLAIN` | Значение `1` принудительно включает plain-режим. |
| `HARNESS_CONFIRM` | Политика подтверждений: `shell`, `edits`, `manual`, `read-only`, `auto`, `custom`; `ask` — псевдоним `manual`. |
| `HARNESS_SEARCH_PROVIDER` | Начальный источник поиска: `auto`, `exa`, `brave`, `builtin`. |
| `BRAVE_SEARCH_API_KEY` | Ключ Brave Search API. |
| `LIGHT_HARNESS_ICONS` | Глифы TUI: `auto`, `nerd`, `ascii`; приоритетнее `HARNESS_ICONS`. |
| `HARNESS_ICONS` | Старое имя переменной для режима глифов. |
| `HARNESS_SAVE_SESSIONS` | Значение `0` отключает чтение и запись сохранённых сессий. |
| `HARNESS_SESSIONS_DIR` | Каталог для сохранённых сессий. По умолчанию рядом с файлом конфигурации используется `sessions-v1`. |

Начальная конфигурация хранится в `~/.light-harness/preferences.json` (на Windows — внутри домашнего каталога пользователя). При отсутствии нового файла настройки переносятся из `~/.harness/config.json`; старый файл сохраняется, API-ключи при переносе не копируются. Настройки сессий хранятся отдельно. В Strata ключ также может читаться из `~/.strata/data/state.json`.

Для тестовой инфраструктуры `HARNESS_MOCK_SCRIPT` задаёт JSON-массив ответов mock-провайдера, а `HARNESS_MOCK_DELAY` — задержку ответа в миллисекундах. Внутренний Windows-скрипт запуска задач также использует `LIGHT_HARNESS_JOB_COMMAND`; вручную задавать его не требуется.

## Команды проекта

```sh
npm start                  # node src/cli.ts
npm test                   # node --test
npm run demo               # демо восстановления вызовов инструментов
npm run test:live          # живые сценарии scripts/live.ts
npm run test:rc6:live      # живые сценарии RC.6
npm run visual             # диагностика TUI через VT-эмулятор
npm run poke -- --mock     # тур интерфейса
npm run measure:leaks      # диагностика удержания ресурсов
```

Живые сценарии требуют доступный модельный сервер и настройки подключения. Сборка архива выполняется скриптом `scripts/package.ps1` в Windows.
