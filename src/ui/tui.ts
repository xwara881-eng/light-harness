// TUI-сессия: тонкая оболочка над агентным ядром. Ядро (Agent, tools,
// resolve) не знает про интерфейс; интерфейс знает ядро только через
// AgentEvent, confirm-гейт и reset(). Нулевые зависимости.
//
// Принципы: append-only вывод (без мерцания); статистика — по данным API
// и настроенному окну контекста; подтверждения действий отключены (решение владельца
// 12.12.2026 — рабочая папка доверенная); Ctrl+C прерывает
// генерацию и НЕ закрывает приложение; в простое Ctrl+C / Ctrl+D — выход.

import { Agent, generationReserveFor } from "../agent/loop.ts";
import type { ChatMessage } from "../types.ts";
import type { AgentEvent } from "../agent/loop.ts";
import { AGENT_MODES, MODE_TOOL_NAMES, agentModeLabel, parseAgentMode, systemPromptForMode, type AgentMode } from "../agent/modes.ts";
import { ROLE_OVERHEAD_TOKENS, TEMPLATE_BASE_TOKENS, serializeMessage } from "../agent/context.ts";
import { estimateTokens } from "../agent/tokens.ts";
import { builtinTools, toolSpecs } from "../tools/registry.ts";
import { listDirTool } from "../tools/fs.ts";
import { searchFilesTool } from "../tools/search.ts";
import { globFilesTool } from "../tools/glob.ts";
import { resolveProviderFromEnv, isLocalBaseUrl, listModels, loadedContextTokens, loadedModelIds, type ResolvedProvider } from "../llm/resolve.ts";
import { sameServerOrigin } from "../llm/urls.ts";
import { normalizeProtocol, PROTOCOL_HINT } from "../llm/protocol.ts";
import { ChatView, type TranscriptView } from "./chatview.ts";
import { ScreenInput } from "./screen-input.ts";
import { folderGlyph, glyph, ICON_MODES, isIconMode, providerUi, resolveIconMode } from "./glyphs.ts";
import { loadConfig, saveConfig, resolveSettings, applySettingsToEnv, type HarnessConfig, type ProviderConfig, type ResolvedSettings } from "./config.ts";
import { importOpenCodeFromProject } from "./opencode.ts";
import path from "node:path";
import type { KeyLike } from "./editor.ts";
import { Menu, type MenuItem, type MenuResult } from "./menus.ts";
import {
  newSession, redactSessionText, SessionStore, SESSION_VIEW_PAGE, sessionTitle,
  type SavedSession, type SessionTurn, type TurnEvent,
} from "./sessions.ts";
import { truncateVisual } from "./style.ts";
import {
  addRecentWorkspace,
  isDir,
  listDirs,
  listRecentWorkspaces,
  listWindowsDrives,
  removeRecentWorkspace,
  resolveWorkspaceInput,
} from "./workspace.ts";

export interface TuiIo {
  stdin: NodeJS.ReadStream & { setRawMode?: (on: boolean) => void };
  stdout: NodeJS.WriteStream;
  env: Record<string, string | undefined>;
  /** Выход сессии: в продакшене process.exit, в тестах — запись кода. */
  onExit?: (code: number) => void;
}

function savedContext(messages: ChatMessage[]): ChatMessage[] {
  // Keep complete user turns so the context cannot start with orphaned tool results.
  let size = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    size += JSON.stringify(messages[i]).length;
    if (size > 128_000) {
      const start = messages.findIndex((message, index) => index > i && message.role === "user");
      if (start > 0) messages = messages.slice(start);
      break;
    }
  }
  return messages.map((message) => message.tool_calls
    ? {
        ...message,
        tool_calls: message.tool_calls.map((call) => ({
          ...call,
          arguments: typeof call.arguments === "string" ? call.arguments : (JSON.stringify(call.arguments) ?? ""),
        })),
      }
    : message);
}

// В окне 80×24 справка помещается между шапкой и полем ввода.
const HELP = [
  "  /help             — этот список",
  "  /clear            — очистить экран (контекст и история сессии сохраняются)",
  "  /reset            — сбросить контекст диалога",
  "  /workspace [path] — выбрать/сменить workspace",
  "  /sessions         — история сессий, /session help — управление",
  "  /model            — выбрать модель и провайдера (меню + список с сервера)",
  "  /mode [minimal|normal|high] — доступные инструменты агента",
  "  /settings         — настройки     /status — подключение и контекст",
  "  /reasoning        — раскрывать/сворачивать reasoning",
  "  /tools [N|list]   — результаты инструментов · Ctrl+O раскрыть группу",
  "  /set ключ значение — /set покажет список ключей",
  "  /providers, /provider <имя> — список и смена провайдера",
  "  /import-opencode  — импортировать провайдеры из opencode.json",
  "  /history          — запросы       /q, /exit, Ctrl+D — выход",
  "Alt+Enter: строка · ↑/↓: история · Ctrl+Z: Undo · PgUp/PgDn: прокрутка",
  "Ctrl+P: палитра · Ctrl+W: папка · Alt+M: модели · Tab: режим или команда",
].join("\n");

export async function startTui(io: TuiIo): Promise<void> {
  const { stdin, stdout, env } = io;
  const cols = (): number => stdout.columns ?? 80;
  const rows = (): number => stdout.rows ?? 24;
  const chat = new ChatView({ write: (s) => stdout.write(s) }, { cols, rows, iconMode: "auto" });
  const renderer = chat;

  let cfg = loadConfig(env);
  let settings = resolveSettings(cfg, env);
  // U13: режим глифов из env/конфига; auto = ascii (детекция шрифта не универсальна).
  chat.setIconMode(resolveIconMode(env, settings.icons));
  // L05: фиксируем исходное состояние env ДО applySettingsToEnv — она
  // заполняет HARNESS_* значениями по умолчанию, и проверка «чистого
  // первого запуска» после заполнения срабатывать уже не могла.
  const providerEnvOrigin = env["HARNESS_PROVIDER"];
  const persist = (): void => {
    cfg = { ...cfg, ...settingsToCfg(settings) };
    saveConfig(cfg, env);
  };

  /**
   * Сбросить сохранённый API-ключ из настроек и из окружения (баги 2 и 3).
   * applySettingsToEnv сам не стирает HARNESS_API_KEY (пишет ключ, только если
   * он задан), поэтому при сбросе удаляем переменную явно.
   */
  function clearApiKey(): void {
    settings.apiKey = undefined;
    delete env["HARNESS_API_KEY"];
  }

  // Ядро видит те же настройки, что и интерфейс (env — общий источник).
  applySettingsToEnv(settings, env);
  let resolved: ResolvedProvider = await resolveProviderFromEnv(env as NodeJS.ProcessEnv);

  const allTools = [...builtinTools(), globFilesTool, searchFilesTool, listDirTool];
  const toolsForMode = (agentMode: AgentMode) =>
    allTools.filter((tool) => MODE_TOOL_NAMES[agentMode].includes(tool.spec.name));
  const history: string[] = [];
  /**
   * Этап 5 (N03): корень workspace. Инструменты получают его через ToolContext
   * (cwd не меняется глобально — чужие процессы не затрагиваются); смена
   * workspace создаёт нового агента (сессии привязаны к workspace).
   */
  let workspaceRoot = process.cwd();
  const sessionStore = new SessionStore(env);
  const sessionsEnabled = (): boolean => env.HARNESS_SAVE_SESSIONS !== "0" && cfg.saveSessions !== false;
  let savedSession: SavedSession = newSession();
  let recordingTurn: SessionTurn | undefined;
  let renderedFrom = 0;
  let storageError = "";
  const recentViews = new Map<string, TranscriptView>();
  let controller: AbortController | null = null;
  let mode: "wizard" | "chat" = "chat";
  /**
   * Явные состояния сессии (L07): активен ровно один agent.send();
   * команды, меняющие провайдера/агента, во время генерации запрещены.
   */
  type SessionState = "idle" | "generating" | "confirming" | "wizard";
  let sessionState: SessionState = "idle";

  // Статистика текущей задачи: только реальные значения.
  let taskStart = 0;
  let taskToolCalls = 0;
  let lastUsage: { promptTokens?: number; completionTokens?: number; elapsedMs?: number } = {};
  const detectedWindows = new WeakMap<ResolvedProvider, number | undefined>();

  function contextWindow(): number | undefined {
    return settings.contextTokens ?? resolved.contextTokens ?? detectedWindows.get(resolved);
  }

  function usageMetrics() {
    const { promptTokens, completionTokens, elapsedMs } = lastUsage;
    return {
      contextUsed: promptTokens,
      contextTotal: contextWindow(),
      speed: completionTokens !== undefined && elapsedMs ? completionTokens * 1000 / elapsedMs : undefined,
    };
  }

  async function refreshContextWindow(): Promise<void> {
    const current = resolved;
    if (current.kind !== "lmstudio" || !isLocalBaseUrl(settings.baseUrl) || !current.model
      || contextWindow() !== undefined || detectedWindows.has(current)) return;
    // LM Studio может загрузить модель только при первом запросе.
    // Повторяем чтение конфигурации экземпляра после ответа, не задерживая чат.
    detectedWindows.set(current, undefined);
    const total = await loadedContextTokens(settings.baseUrl, settings.apiKey, current.model);
    if (total === undefined) return;
    detectedWindows.set(current, total);
    if (resolved === current && !reconfiguring) renderer.updateMetrics(usageMetrics());
  }
  // Текст уже прозвучавшего стриминга текущего сегмента: финальный ответ
  // повторно не печатаем (иначе дублирование).
  let streamedSegment = "";

  let sessionAgent: Agent;

  function makeAgent(): Agent {
    const agent = new Agent(resolved.provider, toolsForMode(settings.mode), {
      mode: settings.mode,
      cwd: workspaceRoot,
      contextTokens: settings.contextTokens ?? resolved.contextTokens,
      generationReserve: resolved.generationReserve,
      tokenCounter: resolved.counter,
      maxSteps: settings.maxSteps,
      onEvent,
      // Подтверждение действий отключено по решению владельца (12.12.2026):
      // рабочая папка — доверенная зона, инструменты выполняются сразу.
      // Гейт confirm в ядре остаётся (опциональный opts.confirm).
    });
    agent.history.push(...savedSession.context);
    return agent;
  }

  function sessionSecrets(): string[] {
    return [settings.apiKey, cfg.apiKey, env.HARNESS_API_KEY, ...Object.values(cfg.providers ?? {}).map((p) => p?.apiKey)]
      .filter((key): key is string => !!key);
  }

  function hideSecrets(text: string): string {
    return redactSessionText(text, sessionSecrets());
  }

  function persistSession(): void {
    if (!sessionsEnabled()) return;
    try {
      sessionStore.save(workspaceRoot, savedSession, sessionSecrets());
      storageError = "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (storageError !== message) {
        storageError = message;
        renderer.system(`(сессия не сохранена: ${message})`, "yellow");
      }
    }
  }

  const onEvent = (e: AgentEvent): void => {
    if (recordingTurn && e.type !== "step" && e.type !== "usage") {
      const previous = recordingTurn.events.at(-1);
      if (e.type === "text_delta" && previous?.type === "text_delta") previous.text += e.text;
      else recordingTurn.events.push({ ...e } as TurnEvent);
    }
    switch (e.type) {
      case "text_delta":
        streamedSegment += e.text;
        renderer.streamDelta(hideSecrets(e.text));
        break;
      case "tool_call":
        taskToolCalls += 1;
        streamedSegment = "";
        renderer.toolCall(e.name, hideSecrets(e.arguments), e.id);
        break;
      case "tool_result":
        streamedSegment = "";
        renderer.toolResult(e.name, e.ok, hideSecrets(e.result), e.id);
        break;
      case "tool_parse_error":
        renderer.toolParseError(e.name, hideSecrets(e.error));
        break;
      case "reasoning":
        renderer.reasoningDelta(hideSecrets(e.text));
        break;
      case "usage":
        lastUsage = {
          promptTokens: e.promptTokens ?? lastUsage.promptTokens,
          completionTokens: e.completionTokens ?? lastUsage.completionTokens,
          elapsedMs: e.elapsedMs ?? lastUsage.elapsedMs,
        };
        renderer.updateMetrics(usageMetrics());
        break;
    }
    if (recordingTurn && (e.type === "tool_call" || e.type === "tool_result" || e.type === "tool_parse_error")) persistSession();
  };

  sessionAgent = makeAgent();

  const editor = new ScreenInput(chat.screen, stdin, stdout, {
    onResize: () => renderer.onResize(),
    history,
    onSubmit: (text) => {
      if (pendingConfirm) {
        // Решение принимает сам гейт: неизвестный ответ — повтор вопроса,
        // pendingConfirm остаётся установленным.
        pendingConfirm(text);
        return;
      }
      void handleLine(text);
    },
    onCancel: () => {
      // Esc/Ctrl+C: мастер отменяется возвратом в чат (терминал не ломается);
      // во время генерации/подтверждения — прерывание запроса; иначе — выход.
      if (sessionState === "wizard") {
        wiz?.lookup?.abort();
        wiz = null;
        mode = "chat";
        sessionState = "idle";
        renderer.clear();
        editor.setValue("");
        editor.exitWizardMode();
        editor.exitMaskMode(); // баг 1: если отменили на шаге ключа — снять маску
        renderer.system("(мастер отменён — выбрать бэкенд/модель можно через /model)", "gray");
        return;
      }
      if (pendingInput) {
        // Esc/Ctrl+C при вводе значения: действие отменяется, старая
        // конфигурация не теряется (этап 5, N07).
        pendingInput = null;
        addProv = null;
        editor.setValue("");
        renderer.clearHomeNotice();
        renderer.showCommandInput(null);
        editor.exitMaskMode();
        return;
      }
      if ((sessionState === "generating" || sessionState === "confirming") && controller) {
        controller.abort();
        return;
      }
      shutdown(0);
    },
    onEof: () => {
      // EOF во время подтверждения: гейт должен освободиться ровно один раз.
      confirmFinish?.(false);
      shutdown(0);
    },
    onClear: () => renderer.clear(),
    // Этап 5 (N08): меню и палитра команд.
    onMenuConfirm: (value) => void handleMenuConfirm(value),
    onMenuCancel: () => handleMenuCancel(),
    onPalette: () => togglePalette(),
    onAgentMode: () => openModeMenu(),
    onWorkspace: () => { if (!pendingInput) openWorkspaceMenu(); },
    onModels: () => { if (!pendingInput) void openModelMenu(); },
  });

  let pendingConfirm: ((answer: string) => void) | null = null;
  let confirmFinish: ((allowed: boolean) => void) | null = null;

  function shutdown(code: number): void {
    editor.stop();
    chat.stop();
    if (io.onExit) io.onExit(code);
    else process.exit(code);
  }

  /**
   * Гонка переключения провайдера (этап 5 final п.3): reconfigure/applySet
   * асинхронны (могут ждать сеть); пока они идут, новый ход и команды
   * отклоняются — старый провайдер не смешается с новым состоянием.
   */
  let reconfiguring = false;

  async function handleLine(raw: string): Promise<void> {
    const text = raw.trim();
    if (reconfiguring) {
      renderer.system("(провайдер перенастраивается — подождите)", "gray");
      editor.setValue("");
      return;
    }
    // Ввод значения для действия меню (этап 5: путь workspace, ID модели,
    // настройки): в историю команд/запросов не попадает; «retry» — ошибка
    // показана, ввод продолжается.
    if (pendingInput) {
      const pi = pendingInput;
      const res = pi.onText(text);
      if (res === "retry") return;
      // Обработчик зацепил следующий ввод — его состояние/маску не трогаем.
      if (pendingInput !== pi) return;
      pendingInput = null;
      renderer.showCommandInput(null);
      editor.exitMaskMode();
      return;
    }
    // Мастер раньше проверки на пустоту: пустой Enter в шагах URL/модели —
    // подтверждение значения по умолчанию. Ввод мастера (включая ключ) в
    // историю не попадает.
    if (mode === "wizard") {
      await wizardStep(text);
      return;
    }
    if (!text) {
      editor.setValue("");
      return;
    }
    if (text.startsWith("/")) {
      // Команды и /set (который может нести apiKey) в историю не пишем.
      await runCommand(text);
      return;
    }
    // Новый агент-ход во время генерации не запускаем: сохраняем текст в
    // редакторе, чтобы его можно было править и отправить после текущего хода.
    if (sessionState !== "idle") {
      renderer.system("(запрос сохранён в поле ввода — отправить можно после завершения ответа)", "gray");
      editor.setValue(raw);
      return;
    }
    editor.addHistory(hideSecrets(raw));
    await runAgentTurn(text);
  }

  async function runAgentTurn(text: string): Promise<void> {
    const turn: SessionTurn = { prompt: hideSecrets(text), events: [], state: "running" };
    if (!savedSession.title) savedSession.title = sessionTitle(turn.prompt);
    savedSession.turns.push(turn);
    recordingTurn = turn;
    persistSession();
    renderer.user(turn.prompt);
    // ScreenInput и ChatView используют общий кадровый рендер; поле ввода
    // остаётся доступным, пока ответ стримится.
    sessionState = "generating";
    controller = new AbortController();
    taskStart = Date.now();
    taskToolCalls = 0;
    lastUsage = {};
    streamedSegment = "";
    renderer.waiting(true);
    const agent = sessionAgent;
    agent.opts.signal = controller.signal;
    try {
      const answer = await agent.send(text);
      renderer.waiting(false);
      renderer.endStream();
      // Печатать только то, что НЕ прозвучало стримингом (служебные ответы).
      if (answer && answer !== streamedSegment) {
        if (streamedSegment && !streamedSegment.endsWith("\n")) renderer.blank();
        const displayed = hideSecrets(answer);
        renderer.streamDelta(displayed.endsWith("\n") ? displayed.slice(0, -1) : displayed);
        renderer.endStream();
        turn.note = answer;
      }
      turn.state = answer.startsWith("[harness]") ? "error" : "done";
      if (turn.state === "done") savedSession.context = savedContext(agent.history.slice(1));
      else sessionAgent = makeAgent();
    } catch (err) {
      renderer.waiting(false);
      renderer.endStream();
      const msg = err instanceof Error ? err.message : String(err);
      turn.state = err instanceof Error && err.name === "AbortError" ? "interrupted" : "error";
      turn.note = turn.state === "interrupted" ? "[прервано]" : `[ошибка] ${hideSecrets(msg)}`;
      renderer.system(turn.note, "yellow");
      sessionAgent = makeAgent();
    } finally {
      recordingTurn = undefined;
      persistSession();
      agent.opts.signal = undefined;
      sessionState = "idle";
      controller = null;
      renderer.stats({
        model: settings.model ?? resolved.model ?? resolved.provider.name,
        ...usageMetrics(),
        toolCalls: taskToolCalls,
        elapsedMs: Date.now() - taskStart,
      });
      if (turn.state === "done") void refreshContextWindow();
    }
  }

  // ---- гейт подтверждения отключён (решение владельца, 12.12.2026) ----
  // Инструменты в рабочей папке выполняются без вопросов. Механика
  // confirm-режима редактора (enterConfirmMode и др.) сохранена в
  // screen-input.ts на случай future-опций; agent.opts.confirm больше
  // не передаётся.

  // ---- команды ----
  async function runCommand(text: string): Promise<void> {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    // L07: команды, меняющие провайдера/агента/историю, во время хода
    // запрещены — иначе активный send() смешался бы с новым состоянием.
    // Просмотр команд (/help /status /tools /history /reasoning /exit) — можно.
    if (sessionState === "generating" || sessionState === "confirming") {
      const mutating =
        cmd === "reset" ||
        cmd === "model" ||
        cmd === "mode" ||
        cmd === "set" ||
        cmd === "effort" ||
        cmd === "clear" ||
        cmd === "session" ||
        cmd === "sessions" ||
        cmd === "provider" ||
        cmd === "import-opencode" ||
        cmd === "workspace";
      if (mutating) {
        renderer.system("(генерация идёт — дождитесь окончания или прервите Ctrl+C)", "gray");
        return;
      }
    }
    switch (cmd) {
      case "help":
        renderer.showHelp(HELP);
        break;
      case "clear":
        renderer.clear();
        renderer.system("(экран очищен; контекст и история сессии сохранены — /reset сбрасывает контекст)", "gray");
        break;
      case "reset":
        sessionAgent.reset();
        savedSession.context = [];
        if (savedSession.revision || savedSession.turns.length) persistSession();
        streamedSegment = "";
        renderer.system("(контекст сброшен)", "gray");
        break;
      case "sessions":
        openSessionsMenu();
        break;
      case "session":
        sessionCommand(rest);
        break;
      case "exit":
      case "quit":
      case "q":
        shutdown(0);
        break;
      case "reasoning": {
        // /reasoning — переключить все сегменты; /reasoning <n> — раскрыть
        // или свернуть КОНКРЕТНЫЙ завершённый сегмент (этап 5 final п.8).
        const arg = rest[0];
        if (arg) {
          const n = Number(arg);
          if (!Number.isInteger(n) || n < 1) {
            renderer.system("/reasoning <n> — номер сегмента (1-based); без числа — все", "yellow");
            break;
          }
          const r = renderer.toggleSegment(n);
          if (r === "empty") renderer.system("(скрытого reasoning нет)", "gray");
          else if (r === "range") renderer.system(`сегмент #${n} не найден`, "yellow");
          break;
        }
        settings.reasoningExpanded = !settings.reasoningExpanded;
        renderer.setReasoningExpanded(settings.reasoningExpanded);
        persist();
        renderer.system(settings.reasoningExpanded ? "(reasoning раскрывается)" : "(reasoning сворачивается)", "gray");
        break;
      }
      case "tools": {
        // /tools — последний результат; /tools <n> — вызов №n (включая
        // предыдущие, этап 5 final п.7); /tools list — журнал вызовов.
        const arg = rest[0];
        if (arg === "list") {
          const calls = renderer.listToolCalls();
          renderer.system(calls.length ? calls.join("\n") : "(вызовов инструментов ещё не было)", "gray");
          break;
        }
        if (arg) {
          const n = Number(arg);
          if (!Number.isInteger(n) || n < 1) {
            renderer.system("/tools <n> — номер вызова (/tools list — журнал)", "yellow");
            break;
          }
          const r = renderer.printToolResult(n);
          if (r === "empty") renderer.system("(результатов инструментов ещё не было)", "gray");
          else if (r === "range") renderer.system(`вызов #${n} не найден (/tools list — журнал)`, "yellow");
          break;
        }
        renderer.printLastFullResult();
        break;
      }
      case "effort": {
        // Уровень reasoning-effort: только реально поддерживаемые значения.
        const v = (rest[0] ?? "").trim().toLowerCase();
        if (!v || v === "list") {
          renderer.system(
            `текущий effort: ${settings.reasoningEffort ?? "—"}; /effort <none|minimal|low|medium|high> — установить`,
            "gray",
          );
          break;
        }
        if (v !== "none" && v !== "minimal" && v !== "low" && v !== "medium" && v !== "high") {
          renderer.system("effort: none | minimal | low | medium | high", "yellow");
          break;
        }
        await applySet("reasoningEffort", v === "none" ? "" : v);
        break;
      }
      case "history":
        renderer.system(history.slice(-20).map((h, i) => `${i + 1}. ${h}`).join("\n") || "(история пуста)", "gray");
        break;
      case "status":
        renderer.system(statusText());
        break;
      case "model":
        // Этап 5 (N05/N06): меню выбора модели/провайдера (мастер первого
        // запуска — отдельный сценарий, см. startWizard).
        void openModelMenu();
        break;
      case "mode":
        if (rest.length) changeAgentMode(rest.join(" "));
        else openModeMenu();
        break;
      case "workspace": {
        const p = rest.join(" ");
        if (!p) {
          openWorkspaceMenu();
          break;
        }
        // /workspace <path> — прямая смена (валидация, N02/N03).
        const r = resolveWorkspaceInput(p, workspaceRoot);
        if (!r.ok) {
          renderer.system(r.error, "yellow");
          break;
        }
        await switchWorkspace(r.path);
        break;
      }
      case "settings":
        // Этап 5 (N09): настройки в том же стиле меню.
        openSettingsMenu();
        break;
      case "set": {
        const [key, ...valRest] = rest;
        const value = valRest.join(" ");
        if (!key || !value) {
          renderer.system(
            "/set ключ значение: baseUrl | model | apiKey | contextTokens | protocol | userAgent | reasoningEffort | store | maxOutputTokens",
            "yellow",
          );
          break;
        }
        await applySet(key, value);
        break;
      }
      case "providers": {
        const names = Object.keys(cfg.providers ?? {});
        if (!names.length) {
          renderer.system("(именованных провайдеров нет — /import-opencode или плоский /set)", "gray");
          break;
        }
        const lines = names.map((n) => {
          const mark = n === settings.activeProvider ? "*" : " ";
          const p = cfg.providers![n];
          const model = p.model ? ` · ${p.model}` : "";
          // Протокол показываем, если он отличается от дефолтного chat-completions
          // (легаси «chat» — это он же, поэтому не выводим).
          const proto = p.protocol && normalizeProtocol(p.protocol) !== "chat-completions" ? ` · ${p.protocol}` : "";
          return `${mark} ${n}${model}${proto}`;
        });
        renderer.system(lines.join("\n"), "gray");
        break;
      }
      case "provider": {
        const name = rest[0];
        if (!name) {
          renderer.system("/provider <имя> — переключить активного провайдера (/providers — список)", "yellow");
          break;
        }
        if (!cfg.providers?.[name]) {
          renderer.system(`провайдер не найден: ${name} (/providers — список)`, "yellow");
          break;
        }
        cfg.activeProvider = name;
        await reconfigure();
        renderer.system(`(активный провайдер: ${name})`, "gray");
        break;
      }
      case "import-opencode": {
        const res = importOpenCodeFromProject(workspaceRoot, env);
        if (!res) {
          renderer.system("opencode.json не найден (в проекте или выше по дереву)", "yellow");
          break;
        }
        cfg.providers = { ...(cfg.providers ?? {}), ...res.providers };
        if (res.active) cfg.activeProvider = res.active;
        for (const w of res.warnings) renderer.system(`предупреждение: ${w}`, "yellow");
        await reconfigure();
        renderer.system(
          `(импортировано: ${Object.keys(res.providers).length}; активный: ${res.active ?? "—"}; ${res.configPath})`,
          "gray",
        );
        break;
      }
      default:
        renderer.system(`неизвестная команда: /${cmd} (/help — список)`, "yellow");
    }
  }

  async function applySet(key: string, value: string): Promise<void> {
    switch (key) {
      case "baseUrl": {
        const newUrl = value.trim();
        const oldUrl = settings.baseUrl;
        settings.baseUrl = newUrl;
        settings.baseUrlSource = "config";
        // Баг 3: смена сервера — сохранённый ключ не должен уйти другому серверу.
        if (!sameServerOrigin(oldUrl, newUrl)) {
          clearApiKey();
          renderer.system("(сервер сменился — сохранённый API-ключ сброшен)", "yellow");
        }
        break;
      }
      case "model":
        settings.model = value;
        break;
      case "apiKey":
        settings.apiKey = value;
        break;
      case "contextTokens":
        settings.contextTokens = Number(value) || undefined;
        break;
      // Протокол API и опции (пункты 4 и 5): chat-completions | responses | auto.
      // Легаси «chat» нормализуем в «chat-completions» (старые конфиги работают).
      case "protocol": {
        const v = value.trim().toLowerCase();
        if (v !== "chat" && v !== "chat-completions" && v !== "chat_completions" && v !== "responses" && v !== "auto") {
          renderer.system(PROTOCOL_HINT, "yellow");
          return;
        }
        settings.protocol = normalizeProtocol(v);
        break;
      }
      case "reasoningEffort":
        settings.reasoningEffort = value;
        break;
      case "store":
        settings.store = value === "true" || value === "1";
        break;
      case "maxOutputTokens":
        settings.maxOutputTokens = Number(value) || undefined;
        break;
      case "userAgent":
        settings.userAgent = value;
        break;
      case "icons": {
        // U13: режим глифов; валидируем до применения.
        const v = value.trim().toLowerCase();
        if (!isIconMode(v)) {
          renderer.system(`режим icons: ${ICON_MODES.join(" | ")}`, "yellow");
          return;
        }
        cfg.icons = v;
        settings.icons = v;
        chat.setIconMode(v);
        break;
      }
      default:
        renderer.system(`неизвестный ключ: ${key}`, "yellow");
        return;
    }
    // Multi-provider (пункт 4): синхронно обновляем запись активного провайдера
    // в cfg.providers, иначе resolveSettings (env > prov > flat) проигнорировал
    // бы плоское изменение.
    syncActiveProvider(key);
    // applySettingsToEnv пишет env только при непустых значениях — снятие
    // опции (effort=none) чистим вручную, иначе старое значение выжило бы.
    if (!settings.reasoningEffort) delete env["HARNESS_REASONING_EFFORT"];
    applySettingsToEnv(settings, env);
    persist();
    // L06: сменаbaseUrl/model/apiKey должна пересоздать провайдера, иначе
    // следующий ход продолжил бы старым сервером. Окно гонки (п.3) закрыто
    // флагом reconfiguring — новый ход в это время отклоняется.
    reconfiguring = true;
    try {
      resolved = await resolveProviderFromEnv(env as NodeJS.ProcessEnv);
      sessionAgent = makeAgent();
      // Этап 5 final п.12: метрики прошлого хода устарели после смены
      // модели/сервера; мета HomeScreen обновляется.
      renderer.resetMetrics();
      syncHomeMeta();
      warnModeBudget();
    } finally {
      reconfiguring = false;
    }
    renderer.system("(сохранено в конфиг; провайдер пересоздан)", "gray");
  }

  /** Обновляет запись активного провайдера в cfg.providers по изменённому ключу. */
  function syncActiveProvider(key: string): void {
    const name = settings.activeProvider;
    if (!name || !cfg.providers?.[name]) return;
    const prov = cfg.providers[name];
    switch (key) {
      case "baseUrl":
        prov.baseUrl = settings.baseUrl;
        break;
      case "model":
        prov.model = settings.model;
        break;
      case "apiKey":
        prov.apiKey = settings.apiKey;
        break;
      case "contextTokens":
        prov.contextTokens = settings.contextTokens;
        break;
      case "protocol":
        prov.protocol = settings.protocol;
        break;
      case "reasoningEffort":
        prov.reasoningEffort = settings.reasoningEffort;
        break;
      case "store":
        prov.store = settings.store;
        break;
      case "maxOutputTokens":
        prov.maxOutputTokens = settings.maxOutputTokens;
        break;
    }
  }

  /**
   * Пересобрать провайдера из cfg после смены активного провайдера или импорта:
   * сбрасываем управляемые env-переменные (иначе старые значения скрыли бы новый
   * провайдер), пересчитываем settings из cfg и пересоздаём агента.
   */
  async function reconfigure(): Promise<void> {
    if (reconfiguring) return;
    reconfiguring = true;
    try {
      for (const k of [
        "HARNESS_PROVIDER",
        "HARNESS_BASE_URL",
        "HARNESS_MODEL",
        "HARNESS_API_KEY",
        "HARNESS_CTX",
        "HARNESS_ACTIVE_PROVIDER",
        "HARNESS_PROTOCOL",
        "HARNESS_REASONING_EFFORT",
        "HARNESS_STORE",
        "HARNESS_MAX_OUTPUT_TOKENS",
      ]) {
        delete env[k];
      }
      settings = resolveSettings(cfg, env);
      applySettingsToEnv(settings, env);
      persist();
      resolved = await resolveProviderFromEnv(env as NodeJS.ProcessEnv);
      sessionAgent = makeAgent();
      renderer.resetMetrics();
      syncHomeMeta();
      warnModeBudget();
    } finally {
      reconfiguring = false;
    }
  }

  /** Читаемая подпись протокола (спецификация Responses API, пункт 1). */
  function endpointLabel(protocol: string): string {
    switch (normalizeProtocol(protocol)) {
      case "responses":
        return "responses (/v1/responses)";
      case "chat-completions":
        return "chat-completions (/v1/chat/completions)";
      default:
        return "auto (старт: chat-completions → переключение: responses)";
    }
  }

  function statusText(): string {
    const used = lastUsage.promptTokens;
    const total = contextWindow();
    const ctx =
      used === undefined ? "—" : total === undefined ? `${used} ток. (окно неизвестно)` : `${used}/${total} ток.`;
    return [
      `бэкенд: ${settings.backend}`,
      `сервер: ${settings.baseUrl} (${settings.baseUrlSource})`,
      // Активный эндпоинт: протокол + имя провайдера (после auto-переключения
      // openai-auto-responses:<model> отражает реально активный протокол).
      `эндпоинт: ${endpointLabel(settings.protocol)} · ${resolved.provider.name}`,
      `модель: ${settings.model ?? resolved.provider.name}`,
      `режим: ${agentModeLabel(settings.mode)}`,
      `cwd: ${workspaceRoot}`,
      `контекст: ${ctx}`,
      `соединение: ${resolved.note}`,
    ].join("\n");
  }

  // ---- мастер первого запуска и /model ----
  interface WizardState {
    stage: "backend" | "url" | "key" | "protocol" | "models" | "manual-id";
    url: string;
    ids: string[];
    /** Облачный OpenAI-compatible (бэкенд 3): API-ключ спрашиваем до списка моделей. */
    needsKey: boolean;
    apiKey?: string;
    protocol: ResolvedSettings["protocol"];
    lookup?: AbortController;
  }
  let wiz: WizardState | null = null;

  function startWizard(): void {
    wiz = { stage: "backend", url: "", ids: [], needsKey: false, apiKey: settings.apiKey, protocol: settings.protocol };
    mode = "wizard";
    sessionState = "wizard";
    renderer.banner({ name: "Light Harness", version: "1.0", model: "Настройка", cwd: workspaceRoot, connection: "" });
    // Пустой Enter в шагах мастера принимает значение по умолчанию (L05).
    editor.enterWizardMode();
    renderer.system("бэкенд: 1) LM Studio (:1234)  2) llama.cpp (:8080)  3) другой OpenAI-compatible");
  }

  /** Финализация: сохранить модель/бэкенд, пересоздать провайдера (история сохраняется). */
  async function finishWizard(id: string): Promise<void> {
    if (!wiz) return;
    settings.model = id;
    settings.baseUrl = wiz.url;
    settings.backend = wiz.url.includes(":1234") ? "lmstudio" : "openai";
    if (wiz.apiKey) settings.apiKey = wiz.apiKey;
    else clearApiKey();
    settings.protocol = wiz.protocol;
    applySettingsToEnv(settings, env);
    persist();
    renderer.clear();
    renderer.system(`(сохранено: ${settings.backend} @ ${settings.baseUrl}, модель ${id})`, "gray");
    wiz = null;
    mode = "chat";
    sessionState = "idle";
    editor.exitWizardMode();
    // Новый провайдер под выбранную модель; история сохраняется.
    resolved = await resolveProviderFromEnv(env as NodeJS.ProcessEnv);
    sessionAgent = makeAgent();
    syncHomeMeta();
  }

  /**
   * Список моделей с сервера. Если GET /v1/models недоступен или пуст —
   * разрешаем ручной ввод ID модели (пункт 2), а не обрываем мастер.
   */
  async function fetchModelsOrManual(): Promise<void> {
    const current = wiz;
    if (!current) return;
    renderer.system(`проверяю ${current.url} …`);
    const lookup = new AbortController();
    current.lookup = lookup;
    let ids: string[] | null;
    let httpError: string | null = null;
    try {
      // throwOnError: показываем пользователю настоящую HTTP-ошибку (пункт 6).
      ids = await listModels(current.url, current.apiKey, { throwOnError: true, signal: lookup.signal });
    } catch (err) {
      ids = null;
      httpError = err instanceof Error ? err.message : String(err);
    } finally {
      current.lookup = undefined;
    }
    if (wiz !== current) return;
    if (ids !== null && ids.length > 0) {
      wiz.ids = ids;
      wiz.stage = "models";
      renderer.system(
        `модели:\n${ids.map((id, i) => `  ${i + 1}. ${id}`).join("\n")}\nномер модели (или ID):`,
      );
      return;
    }
    // Список недоступен или пуст — ручной ввод ID (пункт 2).
    wiz.stage = "manual-id";
    if (httpError) {
      renderer.system(`сервер ответил ошибкой: ${httpError}`, "yellow");
    } else {
      renderer.system(
        ids === null
          ? "сервер не отдал список моделей (GET /v1/models недоступен или ключ не подошёл)."
          : "на сервере нет загруженных моделей.",
        "yellow",
      );
    }
    renderer.system("введите ID модели вручную (пустая строка не принимается):");
  }

  async function wizardStep(text: string): Promise<void> {
    if (!wiz || wiz.lookup) return;
    if (wiz.stage === "backend") {
      // Пустой Enter принимает значение по умолчанию (L05): бэкенд 1 — LM Studio.
      const n = text.trim() === "" ? 1 : Number(text);
      if (n === 1) wiz.url = "http://127.0.0.1:1234/v1";
      else if (n === 2) wiz.url = "http://127.0.0.1:8080/v1";
      else if (n === 3) wiz.needsKey = true;
      else {
        renderer.system("введите 1, 2 или 3 (пустой Enter — по умолчанию 1)", "yellow");
        return;
      }
      wiz.stage = "url";
      renderer.system(`URL сервера (Enter — оставить ${wiz.url || "пусто"}):`);
      return;
    }
    if (wiz.stage === "url") {
      wiz.url = text.trim() || wiz.url;
      if (!wiz.url) {
        renderer.system("URL пуст — повторите", "yellow");
        return;
      }
      // Баг 3: другой сервер — сохранённый ключ не тащим (иначе он уйдёт чужому серверу).
      if (!sameServerOrigin(settings.baseUrl, wiz.url)) wiz.apiKey = undefined;
      // Облачный провайдер: API-ключ спрашиваем ДО запроса списка моделей (пункт 1).
      if (wiz.needsKey) {
        wiz.stage = "key";
        editor.enterMaskMode(); // баг 1: ключ вводится замаскированно
        renderer.system("API-ключ (пустой Enter — без ключа):");
        return;
      }
      await fetchModelsOrManual();
      return;
    }
    if (wiz.stage === "key") {
      wiz.apiKey = text.trim() || undefined;
      editor.exitMaskMode(); // баг 1: ввод ключа завершён — обычный видимый ввод
      // Спецификация Responses API (пункт 1): для «другого OpenAI-compatible»
      // спрашиваем протокол API перед списком моделей (по умолчанию Auto).
      wiz.stage = "protocol";
      renderer.system("протокол API: 1) Auto  2) Chat Completions (/v1/chat/completions)  3) Responses API (/v1/responses)");
      renderer.system("номер протокола (пустой Enter — Auto):");
      return;
    }
    if (wiz.stage === "protocol") {
      // Пустой Enter принимает значение по умолчанию (L05): протокол Auto.
      const n = text.trim() === "" ? 1 : Number(text);
      if (n !== 1 && n !== 2 && n !== 3) {
        renderer.system("введите 1, 2 или 3 (пустой Enter — Auto по умолчанию)", "yellow");
        return;
      }
      wiz.protocol = n === 2 ? "chat-completions" : n === 3 ? "responses" : "auto";
      await fetchModelsOrManual();
      return;
    }
    if (wiz.stage === "models") {
      // Пустая строка на выборе модели не принимается: значения по умолчанию
      // здесь нет (модель должна быть выбрана явно).
      if (!text.trim()) {
        renderer.system("введите номер модели или её ID (пустая строка не принимается)", "yellow");
        return;
      }
      const n = Number(text);
      const id = Number.isFinite(n) && n >= 1 && n <= wiz.ids.length ? wiz.ids[n - 1] : text;
      await finishWizard(id);
      return;
    }
    // stage === "manual-id": ручной ввод ID, когда список моделей недоступен (пункт 2).
    if (!text.trim()) {
      renderer.system("пустая строка не принимается — введите ID модели", "yellow");
      return;
    }
    await finishWizard(text.trim());
  }

  // ---- Меню (этап 5: N02/N05/N08/N09) ----

  /** Открытое меню; null — меню нет. */
  let activeMenu: Menu | null = null;
  /**
   * Ожидаемый текстовый ввод для действия меню (путь workspace, ID модели,
   * значение настройки). onText: "done" — ввод завершён; "retry" — ошибка
   * показана, ввод продолжается.
   */
  let pendingInput: { prompt: string; masked?: boolean; onText: (text: string) => "done" | "retry" } | null = null;
  /** Текущая папка просмотра дерева (N02). */
  let browseDir: string | null = null;

  function openMenu(menu: Menu): void {
    renderer.clearHomeNotice();
    activeMenu = menu;
    renderer.showMenu(menu);
    editor.enterMenuMode(onMenuKey);
    // Аппаратный курсор скрыт, пока открыто меню (у меню свой маркер).
    stdout.write("\x1b[?25l");
  }

  /** Ожидание списка моделей: при закрытии меню запрос отменяется (п.3). */
  let menuListAbort: AbortController | null = null;

  function closeMenu(): void {
    if (!activeMenu) return;
    activeMenu = null;
    menuListAbort?.abort();
    menuListAbort = null;
    renderer.hideMenu();
    editor.exitMenuMode();
    stdout.write("\x1b[?25h");
  }

  function onMenuKey(key: KeyLike): MenuResult {
    if (!activeMenu) return { type: "cancel" };
    const res = activeMenu.key(key);
    if (res.type === "noop") renderer.updateMenu(activeMenu);
    return res;
  }

  /** Меню недоступно, когда занят мастер или генерация (N03). */
  function menuBlocked(): boolean {
    if (reconfiguring) {
      renderer.system("(провайдер перенастраивается — подождите)", "gray");
      return true;
    }
    if (sessionState === "idle") return false;
    if (sessionState === "wizard") renderer.system("(мастер открыт — завершите его или отмените Esc)", "gray");
    else renderer.system("(генерация идёт — дождитесь окончания или прервите Ctrl+C)", "gray");
    return true;
  }

  /**
   * Текстовый ввод для действия меню. Маска предыдущего шага снимается; если
   * onText зацепил следующий requestInput — его состояние сохраняется.
   */
  function requestInput(
    prompt: string,
    onText: (text: string) => "done" | "retry",
    masked = false,
  ): void {
    editor.exitMaskMode();
    pendingInput = { prompt, masked, onText };
    renderer.showCommandInput(prompt);
    if (masked) editor.enterMaskMode();
  }

  function handleMenuCancel(): void {
    if (!activeMenu) return;
    // Отмена на любом шаге сценария добавления провайдера: старая
    // конфигурация не теряется (N07).
    addProv = null;
    browseDir = null;
    closeMenu();
  }

  /** Ctrl+P — палитра команд (N08); повторный Ctrl+P — закрыть меню. */
  function togglePalette(): void {
    if (activeMenu) {
      handleMenuCancel();
      return;
    }
    if (pendingInput) {
      renderer.system("(вводится значение — Esc отменяет)", "gray");
      return;
    }
    if (menuBlocked()) return;
    const items: MenuItem[] = [
      { label: "/workspace — выбрать workspace", value: "cmd:/workspace" },
      { label: "/sessions — сессии проекта", value: "cmd:/sessions" },
      { label: "/model — модель и провайдер", value: "cmd:/model" },
      { label: "/mode — режим агента", value: "cmd:/mode" },
      { label: "/settings — настройки", value: "cmd:/settings" },
      { label: "/status — подключение и модель", value: "cmd:/status" },
      { label: "/reasoning — раскрыть/свернуть reasoning", value: "cmd:/reasoning" },
      { label: "/tools — последний результат инструмента", value: "cmd:/tools" },
      { label: "/history — запросы сессии", value: "cmd:/history" },
      { label: "/providers — список провайдеров", value: "cmd:/providers" },
      { label: "/import-opencode — импорт из opencode.json", value: "cmd:/import-opencode" },
      { label: "/clear — очистить экран · история сохраняется", value: "cmd:/clear" },
      { label: "/reset — сбросить контекст", value: "cmd:/reset" },
      { label: "/help — список команд", value: "cmd:/help" },
      { label: "/q — выход", value: "cmd:/q" },
    ];
    openMenu(new Menu("Команды", items, { search: true, searchPlaceholder: "Введите команду…" }));
  }

  /** Подтверждение пункта меню (Enter): диспетчер по префиксу значения. */
  async function handleMenuConfirm(value: string): Promise<void> {
    if (value.startsWith("session:")) {
      closeMenu();
      const [, action, id] = value.split(":");
      if (action === "new") sessionCommand(["new"]);
      if (action === "open" && id) sessionCommand(["open", id]);
      if (action === "deleted" && id) {
        try {
          sessionStore.remove(workspaceRoot, id);
          if (savedSession.id === id) loadSession(newSession());
          renderer.system("(сессия удалена)", "gray");
        } catch (error) {
          renderer.system(`(сессия не удалена: ${error instanceof Error ? error.message : String(error)})`, "yellow");
        }
      }
      return;
    }
    if (value.startsWith("mode:")) {
      closeMenu();
      changeAgentMode(value.slice("mode:".length));
      return;
    }
    if (value.startsWith("cmd:")) {
      closeMenu();
      void runCommand(value.slice(4));
      return;
    }
    if (value === "ws:cur") {
      closeMenu();
      return;
    }
    if (value.startsWith("ws:switch:")) {
      const p = value.slice("ws:switch:".length);
      closeMenu();
      await switchWorkspace(p);
      return;
    }
    if (value === "ws:manual") {
      closeMenu();
      requestInput("путь к workspace (абсолютный или относительный, ~ — домашняя; Esc — отмена):", (text) => {
        const r = resolveWorkspaceInput(text, workspaceRoot);
        if (!r.ok) {
          renderer.system(r.error, "yellow");
          return "retry";
        }
        void switchWorkspace(r.path);
        return "done";
      });
      return;
    }
    if (value === "ws:browse") {
      openBrowseMenu(workspaceRoot);
      return;
    }
    if (value === "ws:forget") {
      openForgetMenu();
      return;
    }
    if (value.startsWith("ws:forget:")) {
      const p = value.slice("ws:forget:".length);
      // N04: удаляется только запись; сама папка не тронута.
      removeRecentWorkspace(cfg, p);
      persist();
      openWorkspaceMenu("удалено из недавних · папка не удалена");
      return;
    }
    if (value.startsWith("browse:nav:")) {
      openBrowseMenu(value.slice("browse:nav:".length));
      return;
    }
    if (value === "browse:up") {
      const up = listDirs(browseDir ?? workspaceRoot).parent;
      if (up) openBrowseMenu(up);
      return;
    }
    if (value === "browse:pick") {
      const dir = browseDir;
      closeMenu();
      if (dir) await switchWorkspace(dir);
      return;
    }
    if (value.startsWith("model:")) {
      await handleModelAction(value);
      return;
    }
    if (value.startsWith("add:")) {
      await handleAddProvider(value);
      return;
    }
    if (value.startsWith("addproto:")) {
      if (addProv) addProv.protocol = value.slice("addproto:".length);
      closeMenu();
      void askAddModel();
      return;
    }
    if (value.startsWith("addmodel:")) {
      const rest = value.slice("addmodel:".length);
      if (rest === "manual") {
        closeMenu();
        requestInput("введите ID модели вручную (пустая строка не принимается):", (text) => {
          if (!text) {
            renderer.system("пустая строка не принимается — введите ID модели", "yellow");
            return "retry";
          }
          void finishAddProvider(text);
          return "done";
        });
        return;
      }
      closeMenu();
      await finishAddProvider(rest);
      return;
    }
    if (value.startsWith("set:")) {
      await handleSettingsAction(value);
      return;
    }
    if (value.startsWith("seticons:")) {
      const v = resolveIconMode({}, value.slice("seticons:".length));
      closeMenu();
      cfg.icons = v;
      settings.icons = v;
      env["LIGHT_HARNESS_ICONS"] = v;
      chat.setIconMode(v);
      persist();
      renderer.system(`(глифы: ${v})`, "gray");
      return;
    }
  }

  // ---- Workspace (N02–N04) ----

  function openWorkspaceMenu(notice?: string): void {
    if (menuBlocked()) return;
    const recents = listRecentWorkspaces(cfg);
    const icon = folderGlyph(resolveIconMode(env, settings.icons));
    const items: MenuItem[] = [{ label: workspaceRoot, value: "ws:cur", icon }];
    for (const p of recents) {
      if (p === workspaceRoot) continue;
      items.push({ label: p, value: `ws:switch:${p}`, icon });
    }
    items.push({ label: "Ввести путь…", value: "ws:manual", action: true });
    items.push({ label: "Просмотреть папки…", value: "ws:browse", action: true });
    if (recents.length > 0) items.push({ label: "Удалить недавнюю запись…", value: "ws:forget", action: true });
    openMenu(new Menu("Choose workspace", items, { searchPlaceholder: "Search path…", notice }));
  }

  /**
   * Смена workspace (N03): активная задача должна закончиться или быть
   * отменена; cwd глобально НЕ меняется — агент получает новый корень через
   * ToolContext; контекст сессии не наследуется (сессии привязаны к workspace).
   */
  async function switchWorkspace(p: string): Promise<void> {
    if (sessionState === "generating" || sessionState === "confirming") {
      renderer.system("(генерация идёт — дождитесь окончания или прервите Ctrl+C)", "gray");
      return;
    }
    if (p === workspaceRoot) {
      renderer.system(`(workspace: ${p} — уже текущий)`, "gray");
      return;
    }
    workspaceRoot = p;
    addRecentWorkspace(cfg, p);
    persist();
    chat.setContextHints(workspaceRoot, settings.backend);
    resumeWorkspace();
    renderer.system(`(workspace: ${p})\n${savedSession.revision ? "сессия возобновлена" : "сессия сброшена"}`, "gray");
  }

  function loadSession(session: SavedSession, from = Math.max(0, session.turns.length - SESSION_VIEW_PAGE)): void {
    savedSession = session;
    renderedFrom = from;
    storageError = "";
    sessionAgent = makeAgent();
    history.splice(0, history.length, ...session.turns.slice(from).map((turn) => turn.prompt));
    renderer.clear();
    renderer.resetMetrics();
    const key = `${workspaceRoot}|${session.id}|${session.revision}|${from}|${cols()}|${settings.reasoningExpanded}`;
    const cached = recentViews.get(key);
    if (cached) {
      recentViews.delete(key);
      recentViews.set(key, cached);
      renderer.restoreTranscript(cached);
    } else {
      for (const turn of session.turns.slice(from)) {
        streamedSegment = "";
        renderer.user(turn.prompt);
        for (const event of turn.events) onEvent(event);
        renderer.waiting(false);
        renderer.endStream();
        if (turn.note) renderer.system(turn.note, turn.state === "done" ? "gray" : "yellow");
        else if (turn.state === "interrupted" || turn.state === "running") renderer.system("[прервано]", "yellow");
      }
      if (session.revision && session.turns.length - from <= SESSION_VIEW_PAGE) {
        const view = renderer.snapshotTranscript();
        const characters = view.blocks.reduce((sum, block) =>
          sum + block.lines.reduce((length, line) => length + line.length, 0), 0);
        if (characters <= 128_000) {
          if (recentViews.size === 2) recentViews.delete(recentViews.keys().next().value!);
          recentViews.set(key, view);
        }
      }
    }
    lastUsage = {};
    streamedSegment = "";
  }

  function resumeWorkspace(): void {
    try {
      const first = sessionsEnabled() ? sessionStore.list(workspaceRoot)[0] : undefined;
      loadSession(first ? sessionStore.load(workspaceRoot, first.id) : newSession());
    } catch (error) {
      loadSession(newSession());
      renderer.system(`(сессия не восстановлена: ${error instanceof Error ? error.message : String(error)})`, "yellow");
    }
  }

  function openSessionsMenu(): void {
    if (menuBlocked()) return;
    try {
      const icon = glyph("session", resolveIconMode(env, settings.icons));
      const entries: MenuItem[] = !sessionsEnabled() ? [] : sessionStore.list(workspaceRoot).map((session) => ({
        label: session.title || "Новая сессия",
        value: `session:open:${session.id}`,
        icon,
        hint: session.id === savedSession.id ? "текущая" : undefined,
      }));
      openMenu(new Menu("Select session", [
        ...entries,
        { label: "Новая сессия", value: "session:new", action: true },
      ], { searchPlaceholder: "Search session…" }));
    } catch (error) {
      renderer.system(`(сессии недоступны: ${error instanceof Error ? error.message : String(error)})`, "yellow");
    }
  }

  function sessionCommand(args: string[]): void {
    if (menuBlocked()) return;
    const [action, ...rest] = args;
    const value = rest.join(" ").trim();
    try {
      switch (action) {
        case "new":
          loadSession(newSession());
          if (value) savedSession.title = [...hideSecrets(value)].slice(0, 64).join("");
          persistSession();
          return;
        case "rename":
          if (!value) {
            renderer.system("Введите имя: /session rename <имя>", "yellow");
            return;
          }
          savedSession.title = [...hideSecrets(value)].slice(0, 64).join("");
          persistSession();
          renderer.system("(имя сессии обновлено)", "gray");
          return;
        case "older":
          if (renderedFrom === 0) {
            renderer.system("(более ранних сообщений нет)", "gray");
            return;
          }
          loadSession(savedSession, Math.max(0, renderedFrom - SESSION_VIEW_PAGE));
          renderer.screen.follow = false;
          renderer.screen.scroll = 0;
          return;
        case "on":
        case "off":
          if (action === "on" && env.HARNESS_SAVE_SESSIONS === "0") {
            renderer.system("(сохранение отключено переменной HARNESS_SAVE_SESSIONS)", "yellow");
            return;
          }
          const wasEnabled = sessionsEnabled();
          cfg.saveSessions = action === "on";
          persist();
          if (!cfg.saveSessions) recentViews.clear();
          if (!wasEnabled && sessionsEnabled()) {
            savedSession = newSession();
            renderedFrom = 0;
            history.splice(0, history.length);
            sessionAgent = makeAgent();
            renderer.system("(сохранение включено для новой сессии)", "gray");
          } else {
            renderer.system(cfg.saveSessions ? "(сохранение сессий включено)" : "(сохранение сессий выключено)", "gray");
          }
          return;
        case "open":
        case "list":
        case "delete": {
          if (!sessionsEnabled()) {
            renderer.system("(история на диске отключена)", "gray");
            return;
          }
          const entries = sessionStore.list(workspaceRoot);
          if (action === "list") {
            renderer.system(entries.map((entry) => `${entry.id}  ${entry.title || "Новая сессия"}`).join("\n") || "(сессий пока нет)");
            return;
          }
          const id = value || savedSession.id;
          const entry = entries.find((candidate) => candidate.id === id);
          if (!entry) {
            renderer.system("(сессия не найдена в этом workspace)", "yellow");
            return;
          }
          if (action === "open") {
            loadSession(sessionStore.load(workspaceRoot, id));
          } else {
            openMenu(new Menu(`Удалить сессию «${entry.title || "Новая сессия"}»?`, [
              { label: "Отмена", value: "session:cancel" },
              { label: "Удалить", value: `session:deleted:${id}` },
            ], { search: false }));
          }
          return;
        }
        case undefined:
          openSessionsMenu();
          return;
        default:
          renderer.system("/sessions — список\n/session new [имя] | rename <имя> | older\n/session list | open <id> | delete [id] | on | off");
      }
    } catch (error) {
      renderer.system(`(сессия недоступна: ${error instanceof Error ? error.message : String(error)})`, "yellow");
    }
  }

  /** Просмотр дерева (N02): только каталоги, ".." — наверх, на корне Windows
   *  показывает и другие диски; symlink пропускаются (listDirs). */
  function openBrowseMenu(dir: string): void {
    if (!isDir(dir)) {
      renderer.system(`папка недоступна: ${dir}`, "yellow");
      return;
    }
    browseDir = dir;
    const listing = listDirs(dir);
    const icon = folderGlyph(resolveIconMode(env, settings.icons));
    const items: MenuItem[] = [];
    if (listing.parent) items.push({ label: "..", value: "browse:up", hint: "наверх" });
    if (!listing.parent && process.platform === "win32") {
      for (const d of listWindowsDrives()) {
        if (d.toLowerCase() === dir.toLowerCase()) continue;
        items.push({ label: d, value: `browse:nav:${d}`, icon });
      }
    }
    for (const name of listing.entries) {
      items.push({ label: name, value: `browse:nav:${path.join(dir, name)}`, icon });
    }
    if (listing.truncated) {
      items.unshift({ label: `(показаны первые ${listing.entries.length} — сузьте фильтром)`, value: "", section: true });
    }
    if (listing.error) {
      items.unshift({ label: `(каталог нечитаем: ${listing.error})`, value: "", section: true });
    }
    items.push({ label: "Использовать как workspace", value: "browse:pick", action: true });
    openMenu(new Menu(`Browse: ${dir}`, items, {
      searchPlaceholder: "Search folder...",
      hints: "↑↓ select · enter — войти/выбрать · esc",
    }));
  }

  /** Удаление недавней записи (N04): только запись, папка остаётся. */
  function openForgetMenu(): void {
    const recents = listRecentWorkspaces(cfg);
    if (recents.length === 0) {
      openWorkspaceMenu();
      return;
    }
    const items: MenuItem[] = recents.map((p) => ({ label: p, value: `ws:forget:${p}` }));
    openMenu(new Menu("Удалить из недавних (папки не удаляются)", items, { searchPlaceholder: "Search path…" }));
  }

  // ---- Модель и провайдер (N05/N06) ----

  async function openModelMenu(): Promise<void> {
    if (menuBlocked()) return;
    const menu = new Menu("Select model", buildModelItems(null), { searchPlaceholder: "Search..." });
    openMenu(menu);
    // N06: запрос списка асинхронный — меню открывается сразу с тем, что уже
    // известно; при неудаче показываем честную пометку, а не висим. Этап 5
    // final п.3: закрытие меню отменяет запрос (AbortController).
    const listAc = new AbortController();
    menuListAbort = listAc;
    let ids: string[] | null = null;
    let err: string | null = null;
    let loaded: Set<string> | undefined;
    try {
      ids = await listModels(settings.baseUrl, settings.apiKey, {
        throwOnError: true,
        signal: listAc.signal,
      });
      if (ids?.length && settings.backend === "lmstudio" && isLocalBaseUrl(settings.baseUrl)) {
        loaded = await loadedModelIds(settings.baseUrl, settings.apiKey, listAc.signal);
      }
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      if (menuListAbort === listAc) menuListAbort = null;
    }
    if (activeMenu !== menu || listAc.signal.aborted) return; // меню закрыли, пока ждали
    menu.items = buildModelItems(ids, err, loaded);
    menu.sel = 0;
    renderer.updateMenu(menu);
  }

  /** Пункты меню модели: текущая, список с сервера, провайдеры, ручные действия. */
  function buildModelItems(serverIds: string[] | null, serverError?: string | null, loaded?: Set<string>): MenuItem[] {
    const items: MenuItem[] = [];
    const mode = resolveIconMode(env, settings.icons);
    const backend = providerUi(settings.activeProvider ?? settings.backend, mode);
    const heading = serverError
      ? `(недоступно: ${truncateVisual(serverError, 58)})`
      : backend.label;
    items.push({ label: heading, value: "", section: true, icon: serverError ? "" : backend.icon });
    const currentModel = settings.model ?? resolved.model;
    items.push({ label: currentModel ?? "(модель не выбрана)", value: "model:keep" });
    if (serverIds && serverIds.length > 0) {
      for (const id of serverIds) {
        if (id !== currentModel) {
          items.push({ label: id, value: `model:set:${id}`, hint: loaded?.has(id) ? "загружена" : undefined });
        }
      }
    }
    for (const [name, profile] of Object.entries(cfg.providers ?? {})) {
      if (name === settings.activeProvider) continue;
      const { label, icon: providerIcon } = providerUi(name, mode);
      items.push({ label, value: "", section: true, icon: providerIcon });
      items.push({ label: profile.model ?? name, searchText: name, value: `model:prov:${name}` });
    }
    items.push({ label: "Ввести ID модели вручную…", value: "model:manual", action: true });
    items.push({ label: "Добавить провайдера…", value: "model:add", action: true });
    return items;
  }

  async function handleModelAction(value: string): Promise<void> {
    if (value === "model:keep") {
      closeMenu();
      return;
    }
    if (value.startsWith("model:set:")) {
      const id = value.slice("model:set:".length);
      closeMenu();
      // Валидация/сохранение/пересоздание провайдера — как /set model (L06).
      await applySet("model", id);
      return;
    }
    if (value === "model:manual") {
      closeMenu();
      requestInput("ID модели (пустая строка не принимается; Esc — отмена):", (text) => {
        if (!text) {
          renderer.system("пустая строка не принимается — введите ID модели", "yellow");
          return "retry";
        }
        void applySet("model", text);
        return "done";
      });
      return;
    }
    if (value.startsWith("model:prov:")) {
      const name = value.slice("model:prov:".length);
      closeMenu();
      if (name === settings.activeProvider) {
        renderer.system(`(провайдер ${name} уже активен)`, "gray");
        return;
      }
      cfg.activeProvider = name;
      await reconfigure();
      renderer.system(`(активный провайдер: ${name})`, "gray");
      return;
    }
    if (value === "model:add") {
      openAddProviderMenu();
      return;
    }
  }

  // ---- Добавление провайдера (N05): пошаговый ввод (меню + поля) ----

  interface AddProviderState {
    name: string;
    /** Kind провайдера (resolveSettings.backend): openai-совместимые делят адаптеры. */
    backend: string;
    baseUrl: string;
    /** Спрашивать ли API-ключ (облако/другой). */
    needsKey: boolean;
    /** Спрашивать ли протокол (только «другой OpenAI-compatible»). */
    askProtocol: boolean;
    protocol: string;
    apiKey?: string;
  }
  let addProv: AddProviderState | null = null;

  function openAddProviderMenu(): void {
    const items: MenuItem[] = [
      { label: "LM Studio — http://127.0.0.1:1234/v1", value: "add:lmstudio" },
      { label: "llama.cpp — http://127.0.0.1:8080/v1", value: "add:llamacpp" },
      { label: "Ollama — http://127.0.0.1:11434/v1", value: "add:ollama" },
      { label: "Strata — serving (ключ из ~/.strata)", value: "add:strata" },
      { label: "Другой OpenAI-compatible…", value: "add:other" },
    ];
    const mode = resolveIconMode(env, settings.icons);
    openMenu(new Menu("Добавить провайдера", items.map((item) => ({
      ...item, icon: providerUi(item.value.slice("add:".length), mode).icon,
    }))));
  }

  /** Пресеты добавления провайдера (N05): name/backend — как в resolve.ts. */
  const PROVIDER_PRESETS: Record<
    string,
    { name: string; backend: string; baseUrl: string; needsKey: boolean; askUrl: boolean }
  > = {
    "add:lmstudio": { name: "lmstudio", backend: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1", needsKey: false, askUrl: false },
    "add:llamacpp": { name: "llama-cpp", backend: "openai", baseUrl: "http://127.0.0.1:8080/v1", needsKey: false, askUrl: false },
    "add:ollama": { name: "ollama", backend: "ollama", baseUrl: "http://127.0.0.1:11434/v1", needsKey: false, askUrl: false },
    // Strata: URL спрашиваем (дефолт как в resolve.ts), ключ — из ~/.strata.
    "add:strata": { name: "strata", backend: "strata", baseUrl: "http://127.0.0.1:1234/v1", needsKey: true, askUrl: true },
  };

  async function handleAddProvider(value: string): Promise<void> {
    const preset = PROVIDER_PRESETS[value];
    if (preset) {
      if (cfg.providers?.[preset.name]) {
        closeMenu();
        renderer.system(`(провайдер ${preset.name} уже существует — измените через /set или /provider)`, "yellow");
        return;
      }
      addProv = {
        name: preset.name,
        backend: preset.backend,
        baseUrl: preset.baseUrl,
        needsKey: preset.needsKey,
        askProtocol: false,
        protocol: "auto",
      };
      closeMenu();
      if (preset.askUrl) {
        // Цепочка: URL → ключ → модель (каждый шаг через requestInput;
        // handleLine не чистит pendingInput, если onText зацепил следующий).
        requestInput("URL сервера Strata (пустой Enter — http://127.0.0.1:1234/v1):", (url) => {
          if (url && !/^https?:\/\/\S+$/i.test(url)) {
            renderer.system("URL должен начинаться с http:// или https://", "yellow");
            return "retry";
          }
          if (url) addProv!.baseUrl = url; // пусто — дефолт пресета
          askAddKey();
          return "done";
        });
        return;
      }
      if (addProv.needsKey) askAddKey();
      else void askAddModel();
      return;
    }
    if (value === "add:other") {
      addProv = { name: "", backend: "openai", baseUrl: "", needsKey: true, askProtocol: true, protocol: "auto" };
      closeMenu();
      requestInput("имя провайдера (латиница, цифры, - и _):", (text) => {
        if (!/^[A-Za-z0-9_-]+$/.test(text)) {
          renderer.system("имя: латиница, цифры, дефис и подчёркивание", "yellow");
          return "retry";
        }
        if (cfg.providers?.[text]) {
          renderer.system(`(провайдер ${text} уже существует)`, "yellow");
          return "retry";
        }
        addProv!.name = text;
        requestInput("URL сервера (например http://127.0.0.1:8080/v1):", (url) => {
          if (!/^https?:\/\/\S+$/i.test(url)) {
            renderer.system("URL должен начинаться с http:// или https://", "yellow");
            return "retry";
          }
          addProv!.baseUrl = url;
          askAddKey();
          return "done";
        });
        return "done";
      });
      return;
    }
  }

  function askAddKey(): void {
    if (!addProv) return;
    const isStrata = addProv.name === "strata";
    requestInput(
      isStrata ? "API-ключ Strata (пустой Enter — взять из ~/.strata):" : "API-ключ (пустой Enter — без ключа):",
      (text) => {
        if (!addProv) return "done";
        addProv.apiKey = text || undefined;
        if (addProv.askProtocol) askAddProtocol();
        else void askAddModel();
        return "done";
      },
      true,
    );
  }

  function askAddProtocol(): void {
    const items: MenuItem[] = [
      { label: "Auto (старт chat-completions → переключение responses)", value: "addproto:auto" },
      { label: "Chat Completions (/v1/chat/completions)", value: "addproto:chat-completions" },
      { label: "Responses API (/v1/responses)", value: "addproto:responses" },
    ];
    openMenu(new Menu("Протокол API", items));
  }

  /** Выбор модели нового провайдера: список с сервера или ручной ID (N06). */
  async function askAddModel(): Promise<void> {
    if (!addProv) return;
    const st = addProv;
    const loading = new Menu("Список моделей", [], { search: false, emptyMessage: "Получаю список моделей…", hints: "Esc назад" });
    openMenu(loading);
    const listAc = new AbortController();
    menuListAbort = listAc;
    let ids: string[] | null = null;
    let err: string | null = null;
    try {
      ids = await listModels(st.baseUrl, st.apiKey, { throwOnError: true, signal: listAc.signal });
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      if (menuListAbort === listAc) menuListAbort = null;
    }
    if (activeMenu !== loading || addProv !== st || listAc.signal.aborted) return;
    if (sessionState !== "idle") {
      closeMenu();
      addProv = null;
      renderer.system("(генерация началась — добавление провайдера отменено)", "gray");
      return;
    }
    if (ids && ids.length > 0) {
      const items: MenuItem[] = ids.map((id) => ({ label: id, value: `addmodel:${id}` }));
      items.push({ label: "Ввести ID вручную…", value: "addmodel:manual", action: true });
      openMenu(new Menu(`Модель для ${st.name}`, items, { searchPlaceholder: "Search..." }));
      return;
    }
    closeMenu();
    if (err) renderer.system(`сервер ответил ошибкой: ${err}`, "yellow");
    else
      renderer.system(
        ids === null
          ? "сервер не отдал список моделей (GET /v1/models недоступен или ключ не подошёл)."
          : "на сервере нет загруженных моделей.",
        "yellow",
      );
    requestInput("введите ID модели вручную (пустая строка не принимается; Esc — отмена):", (text) => {
      if (!text) {
        renderer.system("пустая строка не принимается — введите ID модели", "yellow");
        return "retry";
      }
      void finishAddProvider(text);
      return "done";
    });
  }

  /** Сохранить нового провайдера и сделать активным (старая конфигурация
   *  не теряется: другие записи и плоские поля не трогаются — N07). */
  async function finishAddProvider(id: string): Promise<void> {
    if (!addProv) return;
    const st = addProv;
    addProv = null;
    const prov: ProviderConfig = { baseUrl: st.baseUrl, model: id };
    if (st.apiKey) prov.apiKey = st.apiKey;
    if (st.askProtocol && st.protocol) prov.protocol = st.protocol;
    cfg.providers = { ...(cfg.providers ?? {}), [st.name]: prov };
    cfg.activeProvider = st.name;
    // Kind провайдера (backend) — тоже из выбора: resolveSettings берёт его
    // из cfg.backend, иначе новый провайдер не включился бы.
    cfg.backend = st.backend;
    // persist() здесь НЕ вызываем: он снимает ТЕКУЩИЕ settings (старые) и
    // затёр бы backend/model. reconfigure() сам чистит управляемые env,
    // пересчитывает settings уже из нового cfg и сохраняет их.
    await reconfigure();
    renderer.system(`(провайдер добавлен: ${st.name}; модель ${id}; активен)`, "gray");
  }

  // ---- Настройки (N09) ----

  function openSettingsMenu(): void {
    if (menuBlocked()) return;
    const mode = resolveIconMode(env, settings.icons);
    const items: MenuItem[] = [
      { label: "Модель и провайдер…", value: "set:model", icon: glyph("model", mode), hint: settings.model ?? "(не выбрана)" },
      { label: "Reasoning", value: "set:reasoning", hint: settings.reasoningExpanded ? "раскрыт" : "свёрнут" },
      { label: "Глифы (icons)", value: "set:icons", icon: glyph("settings", mode), hint: settings.icons },
      { label: "Контекст (токены)", value: "set:ctx", hint: settings.contextTokens ? String(settings.contextTokens) : "авто" },
      { label: "Максимум шагов", value: "set:steps", hint: settings.maxSteps ? String(settings.maxSteps) : "по умолчанию" },
      { label: "Режим агента", value: "set:mode", hint: agentModeLabel(settings.mode) },
    ];
    openMenu(new Menu("Settings", items));
  }

  async function handleSettingsAction(value: string): Promise<void> {
    if (value === "set:model") {
      closeMenu();
      void openModelMenu();
      return;
    }
    if (value === "set:reasoning") {
      // Тот же смысл, что у /reasoning.
      settings.reasoningExpanded = !settings.reasoningExpanded;
      renderer.setReasoningExpanded(settings.reasoningExpanded);
      persist();
      renderer.system(settings.reasoningExpanded ? "(reasoning раскрывается)" : "(reasoning сворачивается)", "gray");
      closeMenu();
      return;
    }
    if (value === "set:icons") {
      openIconsMenu();
      return;
    }
    if (value === "set:ctx") {
      closeMenu();
      requestInput("контекст в токенах (целое >0; пустое/Esc — отмена):", (text) => {
        // N09: валидация до применения.
        const n = Number(text);
        if (!Number.isInteger(n) || n <= 0) {
          renderer.system("контекст: целое число >0 (например 32768)", "yellow");
          return "retry";
        }
        settings.contextTokens = n;
        syncActiveProvider("contextTokens");
        applySettingsToEnv(settings, env);
        persist();
        sessionAgent.opts.contextTokens = n;
        renderer.updateMetrics(usageMetrics());
        renderer.system(`(сохранено: контекст ${n} токенов)`, "gray");
        warnModeBudget();
        return "done";
      });
      return;
    }
    if (value === "set:steps") {
      closeMenu();
      requestInput("максимум шагов (целое 1–100; пустое/Esc — отмена):", (text) => {
        const n = Number(text);
        if (!Number.isInteger(n) || n < 1 || n > 100) {
          renderer.system("максимум шагов: целое 1–100", "yellow");
          return "retry";
        }
        settings.maxSteps = n;
        persist();
        sessionAgent.opts.maxSteps = n;
        renderer.system(`(сохранено: максимум шагов ${n})`, "gray");
        return "done";
      });
      return;
    }
    if (value === "set:mode") {
      openModeMenu();
    }
  }

  function estimateModeInput(mode: AgentMode): number {
    const messages = [
      serializeMessage({ role: "system", content: systemPromptForMode(mode) }),
      serializeMessage({ role: "user", content: "" }),
    ];
    return messages.reduce((total, message) => total + estimateTokens(message) + ROLE_OVERHEAD_TOKENS, 0)
      + estimateTokens(JSON.stringify(toolSpecs(toolsForMode(mode))))
      + (resolved.counter.templateTokens ?? TEMPLATE_BASE_TOKENS);
  }

  function warnModeBudget(): void {
    const window = sessionAgent.opts.contextTokens;
    if (!window || window <= 0) return;
    const reserve = generationReserveFor(window, sessionAgent.opts.generationReserve);
    const overhead = estimateModeInput(settings.mode);
    if (window - reserve - overhead < 256) {
      renderer.system(
        `Мало места для задачи: окно ${window}, резерв ответа ${reserve}, старт ≈${overhead}. Выберите другой /mode или увеличьте окно.`,
        "yellow",
      );
    }
  }

  function openModeMenu(): void {
    if (pendingInput || menuBlocked()) return;
    const menu = new Menu("Select mode", AGENT_MODES.map((mode) => ({
      label: agentModeLabel(mode),
      value: `mode:${mode}`,
      hint: `~${estimateModeInput(mode)}`,
    })), { search: false, accent: "mode", hintColumn: 36 });
    menu.sel = AGENT_MODES.indexOf(settings.mode);
    openMenu(menu);
  }

  function changeAgentMode(value: string): void {
    if (menuBlocked()) return;
    const selected = parseAgentMode(value);
    if (!selected) {
      renderer.system("режим: minimal | normal | high", "yellow");
      return;
    }
    if (selected === settings.mode) return;
    try {
      saveConfig({ ...cfg, mode: selected }, env);
    } catch (error) {
      renderer.system(`не удалось сохранить режим: ${error instanceof Error ? error.message : String(error)}`, "yellow");
      return;
    }
    cfg.mode = selected;
    settings.mode = selected;
    if (env["HARNESS_MODE"] !== undefined) env["HARNESS_MODE"] = selected;
    sessionAgent.setMode(selected);
    sessionAgent.tools = toolsForMode(selected);
    renderer.resetMetrics();
    lastUsage = {};
    syncHomeMeta();
    warnModeBudget();
  }

  function openIconsMenu(): void {
    const items: MenuItem[] = ICON_MODES.map((v) => ({
      label: v,
      value: `seticons:${v}`,
      hint: v === settings.icons ? "сейчас" : undefined,
    }));
    openMenu(new Menu("Глифы (icons)", items));
  }

  renderer.setReasoningExpanded(settings.reasoningExpanded);
  /**
   * Обновить общие поля редактора и строки статуса.
   */
  function syncHomeMeta(): void {
    const label = agentModeLabel(settings.mode);
    renderer.setAgentMode(label);
    renderer.setDisplayModel(settings.model ?? resolved.model ?? "", settings.backend);
  }
  // Стартовый экран (wireframe 02 / N01): простой title, закреплённый ввод,
  // режим/модель в футере, рабочая папка и провайдер в строке статуса; баннер в историю
  // не пишем — история начинается с первого запроса пользователя.
  const providerLabel = settings.backend;
  chat.start(settings.model ?? "(не выбрана)", workspaceRoot, providerLabel);
  chat.setContextHints(workspaceRoot, providerLabel);
  resumeWorkspace();
  syncHomeMeta();
  warnModeBudget();

  // Недавние workspace (N04) заполняются ТОЛЬКО явными переключениями
  // (switchWorkspace): папка запуска показывается в меню как «текущая» и
  // в недавних не дублируется — иначе меню «удалить запись» предлагало бы
  // удалить текущий workspace.

  // Первый запуск без конфига и без env: мастер выбора бэкенда/модели.
  // L05: проверка — по исходному HARNESS_PROVIDER (запечатлённому до
  // applySettingsToEnv), иначе она срабатывала бы никогда.
  if (!settings.model && settings.baseUrlSource === "default" && providerEnvOrigin === undefined) {
    startWizard();
    renderer.system("первый запуск: выберите бэкенд и модель (конфиг 1.0: ~/.light-harness/preferences.json)");
  }

  editor.start();
}

function settingsToCfg(s: ResolvedSettings): HarnessConfig {
  return {
    mode: s.mode,
    backend: s.backend,
    baseUrl: s.baseUrl,
    model: s.model,
    apiKey: s.apiKey,
    contextTokens: s.contextTokens,
    reasoningExpanded: s.reasoningExpanded,
    maxSteps: s.maxSteps,
    // Новые опции (пункты 4 и 5) — плоские поля одиночного провайдера.
    protocol: s.protocol,
    reasoningEffort: s.reasoningEffort,
    store: s.store,
    maxOutputTokens: s.maxOutputTokens,
    userAgent: s.userAgent,
    icons: s.icons,
  };
}
