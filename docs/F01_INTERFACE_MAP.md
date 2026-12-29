# F01. Карта интерфейсов Light Harness 1.0

**Дата:** 2026-12-12  
**Версия:** v1-копия `C:\3.8flashnext\light-harness\` (231/231 тестов)  
**Legacy:** не изменён (`C:\3.8flashnext\light-harness-legacy\`)

---

## 1. Архитектура: слои и зависимости

```
┌─────────────────────────────────────────────────────────────┐
│                          CLI (cli.ts)                        │
│  TUI (tui.ts) ←→ Plain (--plain, не-TTY)                    │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│                      UI-слой (ui/)                           │
│  • config.ts — загрузка/сохранение ~/.harness/config.json   │
│  • editor.ts — построчный редактор (LineEditor)             │
│  • render.ts — ANSI-рендерер (Renderer)                     │
│  • style.ts — цвета, подсветка, Unicode                     │
│  • opencode.ts — импорт провайдеров из opencode.json        │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│                    Агентное ядро (agent/)                    │
│  • loop.ts — Agent.send(), цикл шагов, tool-calls           │
│  • context.ts — компактизация истории под бюджет            │
│  • tokens.ts — подсчёт токенов (серверный/эвристический)   │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│                    Инструменты (tools/)                      │
│  • registry.ts — builtinTools(): 5 инструментов             │
│  • fs.ts — read_file, write_file, edit_file (safePath)     │
│  • shell.ts — run_shell (spawn, tree-kill)                 │
│  • web.ts — web_search (DuckDuckGo, SSRF-защита)           │
│  • parser.ts — толерантный разбор tool-calls               │
│  • search.ts — list_dir/search_files (не в реестре)        │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│                    Провайдеры (llm/)                         │
│  • resolve.ts — resolveProviderFromEnv()                   │
│  • openai.ts — Chat Completions (SSE + не-стрим)           │
│  • responses.ts — Responses API (OpenAI)                   │
│  • auto.ts — авто-переключение chat→responses              │
│  • mock.ts — скриптованный mock для тестов                 │
│  • sse.ts — парсер Server-Sent Events                      │
│  • urls.ts — нормализация URL                              │
│  • protocol.ts — normalizeProtocol, isChatCompletionsDisabled │
│  • strata.ts — загрузка ключа Strata                       │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│                    Типы (types.ts)                           │
│  • Provider, Tool, ChatMessage, ToolCall                   │
│  • AgentEvent, TokenUsage, ToolContext                     │
└─────────────────────────────────────────────────────────────┘
```

**Зависимости:** строгая иерархия сверху вниз. UI знает ядро, ядро знает инструменты и провайдеры, но **ядро не знает UI**. Это ключевой принцип для F03–F04.

---

## 2. Ключевые интерфейсы

### 2.1 Provider (llm/)

```typescript
interface Provider {
  name: string;
  chat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOptions, // { signal?, onText? }
  ): Promise<ProviderResponse>;
}
```

**Реализации:**
- `createOpenAICompatProvider` — Chat Completions (`/v1/chat/completions`)
- `createResponsesProvider` — Responses API (`/v1/responses`)
- `createAutoProvider` — авто-переключение (chat → responses при 400/404)
- `createMockProvider` — для тестов (очередь ответов, задержки)

**Контракт:** провайдер возвращает `ProviderResponse { content, tool_calls, finishReason?, usage?, reasoning? }`. Ошибки бросаются как `Error` (включая `AbortError`).

### 2.2 Tool (tools/)

```typescript
interface Tool {
  spec: ToolSpec; // { name, description, parameters }
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

interface ToolContext {
  cwd: string; // корень workspace
  signal?: AbortSignal; // отмена (run_shell убивает процесс)
}
```

**Реестр:** `builtinTools()` → `[read_file, write_file, edit_file, run_shell, web_search]`. Ровно 5 инструментов (минимализм).

### 2.3 Agent (agent/loop.ts)

```typescript
class Agent {
  provider: Provider;
  tools: Tool[];
  opts: AgentOptions; // { maxSteps?, contextTokens?, confirm?, onEvent?, signal? }
  history: ChatMessage[];
  
  constructor(provider, tools, opts?);
  reset(): void;
  async send(userText: string): Promise<string>;
}
```

**События (`AgentEvent`):**
- `text_delta` — дельта текста модели (стриминг)
- `tool_call` — вызов инструмента `{ id, name, arguments }`
- `tool_result` — результат `{ id, name, ok, result }`
- `tool_parse_error` — ошибка разбора аргументов
- `step` — номер шага цикла
- `reasoning` — текст рассуждений (если сервер отдаёт отдельно)
- `usage` — расход токенов `{ promptTokens?, completionTokens?, elapsedMs, contextFill? }`

**Гейт подтверждения:** `opts.confirm?: (name, argsText) => Promise<boolean>`. Для `run_shell` — y/N; для остальных — авто-разрешение.

### 2.4 UI-интерфейсы

#### Renderer (ui/render.ts)
```typescript
class Renderer {
  constructor(sink: RenderSink, cols: () => number);
  
  banner(info): void;
  user(text): void;
  streamDelta(text): void; // дельта ответа модели
  reasoningDelta(text): void;
  toolCall(name, args): void;
  toolResult(name, ok, result): void;
  toolParseError(name, error): void;
  stats(snapshot: StatsSnapshot): void;
  
  waiting(on: boolean): void; // индикатор «модель думает»
  clear(): void;
  system(text, color?): void;
  blank(): void;
  endStream(): void;
}
```

**Принцип:** append-only вывод (без мерцания). Единственное исключение — строка ожидания (`\r + \x1b[K`).

#### LineEditor (ui/editor.ts)
```typescript
class LineEditor {
  constructor(stdin, stdout, opts: { history, onSubmit, onCancel, onEof, onClear });
  
  start(): void;
  stop(): void;
  freeze(): void; // во время генерации
  unfreeze(): void;
  setValue(text): void;
  addHistory(text): void;
  enterWizardMode(): void;
  exitWizardMode(): void;
  enterMaskMode(): void; // для API-ключа
  exitMaskMode(clear?: boolean): void;
  enterConfirmMode(): void;
  exitConfirmMode(clear?: boolean): void;
}
```

**Ядро — чистая функция `applyKey(state, key)`:** покрыта юнит-тестами без TTY.

#### Config (ui/config.ts)
```typescript
interface HarnessConfig {
  backend?: string; // llama.cpp | lmstudio | openai
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  contextTokens?: number;
  maxSteps?: number;
  protocol?: string; // chat-completions | responses | auto
  providers?: Record<string, ProviderConfig>; // multi-provider
  activeProvider?: string;
  userAgent?: string;
  // ... другие опции
}

function loadConfig(env?): HarnessConfig;
function saveConfig(cfg, env?): void;
function resolveSettings(cfg, env?): ResolvedSettings;
function applySettingsToEnv(settings, env): void;
```

**Приоритет:** env > providers[activeProvider] > плоские поля.

---

## 3. Потоки данных

### 3.1 Пользовательский запрос → ответ модели

```
1. LineEditor.onSubmit(text)
   ↓
2. tui.ts: handleLine(text)
   ↓ (проверка sessionState, история, команды)
3. runAgentTurn(text):
   - renderer.user(text)
   - editor.freeze()
   - sessionState = "generating"
   - controller = new AbortController()
   - agent.send(text)
   ↓
4. Agent.send():
   - history.push({ role: "user", content })
   - цикл шагов (maxSteps):
     a. compactHistory() — если contextTokens задан
     b. provider.chat(history, tools, { signal, onText })
        ↓
        Provider → HTTP → SSE/JSON → ProviderResponse
        ↓
        onText(delta) → AgentEvent { type: "text_delta" }
        ↓
        tui.ts: renderer.streamDelta(delta)
     c. Обработка tool_calls:
        - parseToolArgs() — толерантный разбор
        - confirm(name, args) — гейт для run_shell
        - tool.execute(args, { cwd, signal })
        - AgentEvent { type: "tool_result" }
        ↓
        tui.ts: renderer.toolResult(...)
     d. history.push({ role: "assistant", tool_calls })
        history.push({ role: "tool", ... })
   ↓
5. Финальный текст → return text
   ↓
6. tui.ts: renderer.endStream(), stats()
   - editor.unfreeze()
   - sessionState = "idle"
```

### 3.2 Конфигурация и провайдеры

```
1. loadConfig(env) → HarnessConfig
   ↓
2. resolveSettings(cfg, env) → ResolvedSettings
   ↓
3. applySettingsToEnv(settings, env)
   ↓ (заполняет HARNESS_* переменные)
4. resolveProviderFromEnv(env) → ResolvedProvider
   - kind: mock | openai | strata | ollama | lmstudio
   - provider: Provider (openai.ts | responses.ts | auto.ts | mock.ts)
   - counter: TokenCounter
   - contextTokens?: number
   ↓
5. new Agent(provider, tools, opts)
```

**Смена провайдера:** `/set baseUrl ...` → `applySettingsToEnv` → `resolveProviderFromEnv` → `sessionAgent = makeAgent()`.

---

## 4. Состояния сессии (tui.ts)

```typescript
type SessionState = "idle" | "generating" | "confirming" | "wizard";
```

**Переходы:**
- `idle` → `generating`: пользователь отправил запрос
- `generating` → `confirming`: агент вызвал `run_shell` (гейт)
- `confirming` → `generating`: пользователь ответил y/n
- `generating` → `idle`: агент завершил ответ
- `idle` → `wizard`: команда `/model` или первый запуск
- `wizard` → `idle`: мастер завершён или отменён

**Инварианты:**
- Во время `generating`/`confirming` — ввод отклоняется (кроме гейта)
- Команды, меняющие провайдера (`/set`, `/model`, `/provider`), запрещены во время генерации
- `Ctrl+C` во время генерации → `controller.abort()` → отмена запроса

---

## 5. Точки расширения для F03–F04

### 5.1 Единое состояние приложения (F03)

**Сейчас:** состояние разрозненно в `tui.ts`:
- `sessionState` — локальная переменная
- `settings`, `cfg` — конфигурация
- `resolved` — провайдер
- `controller` — AbortController
- `streamedSegment` — текст для предотвращения дублирования

**Предложение:** выделить в класс `AppState`:
```typescript
class AppState {
  workspace: string; // cwd
  session: SessionInfo; // id, история, контекст
  provider: ProviderConfig; // активный провайдер
  model: string;
  mode: "chat" | "wizard";
  generation: GenerationState; // idle | generating | confirming
  editor: EditorState;
  scroll: ScrollState;
  
  // События (для UI)
  on(event: AppStateEvent, handler): void;
}
```

**Ядро отдаёт события:** `AgentEvent` уже существует. UI **не меняет** внутреннюю историю напрямую — только через `agent.send()` и `agent.reset()`.

### 5.2 Контроллер ввода/отрисовки (F04)

**Сейчас:** `LineEditor` + `Renderer` координируются вручную в `tui.ts`:
- `editor.freeze()` / `editor.unfreeze()` — во время генерации
- `renderer.waiting(true/false)` — индикатор
- `pendingConfirm` — гейт подтверждения

**Проблемы:**
- Утечки слушателей (если не вызвать `cleanup()` в гейте)
- Двойные обработчики клавиатуры (editor + renderer)
- Dangling raw-mode (если `editor.stop()` не вызван при ошибке)

**Предложение:** класс `InputController`:
```typescript
class InputController {
  constructor(stdin, stdout, appState: AppState);
  
  start(): void;
  stop(): void;
  
  // Единая точка входа для клавиш
  handleKey(key: KeyLike): void;
  
  // Lifecycle
  onGenerationStart(): void; // freeze editor, show waiting
  onGenerationEnd(): void;   // unfreeze, hide waiting
  onConfirmRequest(name, args): Promise<boolean>;
  onCancel(): void;
  onExit(code: number): void;
}
```

**Инварианты:**
- Ровно один активный `agent.send()` (проверка в `AppState`)
- Все таймеры/слушатели освобождаются в `stop()`
- Raw-mode снимается при любом исходе (ошибка, Ctrl+C, EOF)

---

## 6. Обратная совместимость (F06)

**Plain CLI (`--plain`, не-TTY):**
- Читает `~/.harness/config.json` через `resolveSettings(loadConfig())`
- Те же 5 инструментов, тот же `Agent`
- Вывод: `createPrinter()` — буферизация по строкам, подавление `TOOL:`-строк

**Команды TUI:** `/help`, `/clear`, `/reset`, `/model`, `/status`, `/reasoning`, `/tools`, `/set`, `/providers`, `/provider`, `/import-opencode`, `/history`, `/exit`

**Переименования (этап 3):**
- `harness` → `light-harness` (команда)
- `~/.harness/config.json` → отдельный каталог для 1.0 (решение владельца)

---

## 7. Тесты и регрессии (F07)

**Текущее покрытие:** 231/231 тестов
- `test/loop.test.ts` — агентный цикл, отмена, лимит шагов
- `test/context.test.ts` — компактизация, целостность tool-calls
- `test/tools.test.ts` — fs/shell/web, safePath, tree-kill
- `test/openai.test.ts` — SSE, фрагментированные tool-calls, abort
- `test/responses.test.ts` — Responses API, auto-переключение
- `test/tui.test.ts` — состояния сессии, ввод во время генерации
- `test/ui.test.ts` — редактор, рендерер, Unicode, resize
- `test/confirm.test.ts` — семантика y/n, отмена, два гейта

**Для F07:** добавить тесты переходов состояний `AppState` и `InputController`.

---

## 8. Выводы для этапа 3

1. **Ядро стабильно:** `Agent`, `Provider`, `Tool` — чистые интерфейсы, не зависят от UI.
2. **UI-слой разрознен:** состояние в `tui.ts` требует выделения в `AppState` (F03).
3. **Lifecycle требует контроля:** `LineEditor` + `Renderer` координируются вручную → нужен `InputController` (F04).
4. **Конфигурация:** текущая схема (`HarnessConfig` + env) работает, но требует версионирования и миграции (F05).
5. **Legacy не трогать:** все изменения — в v1-копии `light-harness\`.

**Следующий шаг:** F02 — замер памяти/startup/idle CPU, решение по TUI-подходу.