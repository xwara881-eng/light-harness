// TUI-сессия: тонкая оболочка над агентным ядром. Ядро (Agent, tools,
// resolve) не знает про интерфейс; интерфейс знает ядро только через
// AgentEvent, confirm-гейт и reset(). Нулевые зависимости.
//
// Принципы: append-only вывод (без мерцания); статистика — по данным API
// и настроенному окну контекста. Правила подтверждения задаются через /confirm. Ctrl+C прерывает
// генерацию и НЕ закрывает приложение; в простое Ctrl+C / Ctrl+D — выход.

import { Agent, generationReserveFor, isToolEvent } from "../agent/loop.ts";
import type { ChatMessage } from "../types.ts";
import { droppedImagePaths, imageFileArgs, imageLabel, pickImageFiles, readClipboard, readImages, withoutImages } from "../images.ts";
import type { AgentEvent } from "../agent/loop.ts";
import { AGENT_MODES, WEB_RESEARCH_CALL_LIMIT, MAX_AGENT_STEPS, MODE_MAX_STEPS, agentModeLabel, parseAgentMode, systemPromptForMode, usesWebResearch, type AgentMode } from "../agent/modes.ts";
import {
  activeRules, changeConfirmPolicy, confirmationGate, confirmStatus, describeCall, parseConfirmAnswer, resolveConfirmPolicy,
  CONFIRM_HELP, CONFIRM_LABELS, CONFIRM_MODES, CONFIRM_RULES, CONFIRM_TOOLS, RULE_LABELS,
  type ConfirmPolicy, type ConfirmTool, type ToolRules,
} from "../confirm.ts";
import { ROLE_OVERHEAD_TOKENS, TEMPLATE_BASE_TOKENS, serializeMessage } from "../agent/context.ts";
import { estimateTokens } from "../agent/tokens.ts";
import { modeTools, toolSpecs } from "../tools/registry.ts";
import { createWebSearchTool, parseSearchProvider, resolveWebSearchSettings, SEARCH_PROVIDERS, webSearchStatus, type SearchProvider } from "../tools/web.ts";
import { resolveProviderFromEnv, providerKey, isLocalBaseUrl, listModels, loadedContextTokens, loadedModelIds, type ResolvedProvider } from "../llm/resolve.ts";
import { sameServerOrigin } from "../llm/urls.ts";
import { normalizeProtocol, PROTOCOL_HINT } from "../llm/protocol.ts";
import { STRATA_URL } from "../llm/strata.ts";
import { ChatView, type TranscriptView } from "./chatview.ts";
import { Jobs } from "./jobs.ts";
import { ScreenInput, type ImagePrompt } from "./screen-input.ts";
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
import { sanitizeExternal, truncateVisual } from "./style.ts";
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
  readClipboardImage?: typeof readClipboard;
  pickImageFiles?: typeof pickImageFiles;
  /** Выход сессии: в продакшене process.exit, в тестах — запись кода. */
  onExit?: (code: number) => void;
}

function savedContext(messages: ChatMessage[]): ChatMessage[] {
  messages = messages.map(withoutImages);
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
  "  /sessions · /session — выбор сессии и управление",
  "  /model            — выбрать модель и провайдера (меню + список с сервера)",
  "  /mode [minimal|normal|high|chat-plus] — режим агента",
  "  /confirm          — подтверждения действий и правила инструментов",
  "  /resume           — продолжить последнюю прерванную задачу",
  '  /image ["файл" [вопрос]] — меню вложений · Ctrl+V / Alt+V — вставить',
  `  /search [${SEARCH_PROVIDERS.join("|")}] — провайдер веб-поиска`,
  "  /jobs            — фоновые команды и их вывод",
  "  /settings         — настройки     /status — подключение и контекст",
  "  /reasoning [N|expand|collapse] — отображение reasoning",
  "  /tools [N|last|list] — результаты инструментов · Ctrl+O раскрыть группу",
  "  /set [ключ [значение]] — выбрать или изменить настройку",
  "  /providers · /provider [имя] — выбрать провайдера модели",
  "  /import-opencode  — импортировать провайдеры из opencode.json",
  "  /history [list]   — выбрать прошлый запрос   /q, /exit — выход",
  "Alt+Enter: строка · ↑/↓: история · Ctrl+Z: Undo · PgUp/PgDn: прокрутка",
  "Ctrl+P: палитра · Ctrl+W: папка · Alt+M: модели · Alt+C: подтверждения",
  "Tab: режим или команда · Alt+I: вложения · Alt+S: веб-поиск",
].join("\n");

const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high"] as const;
const MANUAL_SETTINGS = {
  baseUrl: "Базовый URL провайдера",
  apiKey: "Ключ API",
  userAgent: "User-Agent",
  contextTokens: "Контекст в токенах",
  maxSteps: "Максимум шагов",
  maxOutputTokens: "Максимум токенов ответа",
} as const;
type ManualSetting = keyof typeof MANUAL_SETTINGS;

export async function startTui(io: TuiIo): Promise<void> {
  const { stdin, stdout, env } = io;
  const cols = (): number => stdout.columns ?? 80;
  const rows = (): number => stdout.rows ?? 24;
  const chat = new ChatView({ write: (s) => stdout.write(s) }, { cols, rows, iconMode: "auto" });
  const renderer = chat;

  let cfg = loadConfig(env);
  let settings = resolveSettings(cfg, env);
  let confirmations = resolveConfirmPolicy(cfg, env);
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

  let searchOverride: SearchProvider | undefined;
  const searchSettings = () => resolveWebSearchSettings(env, cfg.searchProvider, searchOverride);
  const webTool = createWebSearchTool({}, searchSettings);
  const toolsForMode = (agentMode: AgentMode) => modeTools(agentMode, webTool);
  const history: string[] = [];
  /**
   * Этап 5 (N03): корень workspace. Инструменты получают его через ToolContext
   * (cwd не меняется глобально — чужие процессы не затрагиваются); смена
   * workspace создаёт нового агента (сессии привязаны к workspace).
   */
  let workspaceRoot = process.cwd();
  let pastingImage = false;
  let restoreDraft: (() => void) | undefined;
  const jobs = new Jobs();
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
    if ((current.kind !== "lmstudio" && current.kind !== "openai") || !isLocalBaseUrl(settings.baseUrl) || !current.model
      || contextWindow() !== undefined || detectedWindows.has(current)) return;
    // LM Studio может загрузить модель только при первом запросе.
    // Повторяем чтение конфигурации экземпляра после ответа, не задерживая чат.
    detectedWindows.set(current, undefined);
    const total = await loadedContextTokens(settings.baseUrl, settings.apiKey, current.model);
    if (total === undefined) { detectedWindows.delete(current); return; }
    detectedWindows.set(current, total);
    if (resolved === current && !reconfiguring) {
      sessionAgent.opts.contextTokens = contextWindow();
      renderer.updateMetrics(usageMetrics());
    }
  }
  // Текст уже прозвучавшего стриминга текущего сегмента: финальный ответ
  // повторно не печатаем (иначе дублирование).
  let streamedSegment = "";

  let sessionAgent: Agent;

  function makeAgent(resetImages = true): Agent {
    if (resetImages) {
      restoreDraft = undefined;
      editor.clearImages();
    }
    const agent = new Agent(resolved.provider, toolsForMode(settings.mode), {
      mode: settings.mode,
      cwd: workspaceRoot,
      contextTokens: contextWindow(),
      generationReserve: resolved.generationReserve,
      tokenCounter: resolved.counter,
      maxSteps: settings.maxSteps,
      onEvent,
      confirm: confirmationGate(() => confirmations, askForTool),
    });
    agent.history.push(...savedSession.context);
    return agent;
  }

  function sessionSecrets(): string[] {
    return [settings.apiKey, cfg.apiKey, env.HARNESS_API_KEY, env.BRAVE_SEARCH_API_KEY, ...Object.values(cfg.providers ?? {}).map((p) => p?.apiKey)]
      .filter((key): key is string => !!key);
  }

  function hideSecrets(text: string): string {
    return redactSessionText(text, sessionSecrets());
  }

  function persistSession(): boolean {
    if (!sessionsEnabled()) return true;
    try {
      sessionStore.save(workspaceRoot, savedSession, sessionSecrets());
      storageError = "";
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (storageError !== message) {
        storageError = message;
        renderer.system(`(сессия не сохранена: ${message})`, "yellow");
      }
      return false;
    }
  }

  const onEvent = (e: AgentEvent): void => {
    if (recordingTurn && e.type !== "step" && e.type !== "usage") {
      const previous = recordingTurn.events.at(-1);
      if (e.type === "text_delta" && previous?.type === "text_delta") previous.text += e.text;
      else recordingTurn.events.push({ ...e } as TurnEvent);
    }
    switch (e.type) {
      case "step":
        if (recordingTurn && e.n > 1) {
          renderer.waiting(true);
          if (e.n === 2) void refreshContextWindow();
        }
        break;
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
        renderer.toolResult(e.name, e.ok, hideSecrets(e.result), e.id, e.webEvidence === undefined ? undefined : hideSecrets(e.webEvidence));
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
    if (recordingTurn && isToolEvent(e) && !persistSession() && e.type === "tool_started") {
      recordingTurn.events.pop();
      throw new Error("Не удалось записать действие в журнал сессии. Действие не запущено.");
    }
  };

  const editor = new ScreenInput(chat.screen, stdin, stdout, {
    onResize: () => renderer.onResize(),
    history,
    canSubmit: (text) => {
      if (pastingImage && !/^\/(?:q|quit|exit)$/.test(text.trim())) {
        chat.screen.attachmentHint = "Вставка ещё идёт. Нажмите Enter после появления метки.";
        chat.screen.render();
        return false;
      }
      if (sessionState !== "idle" && !text.trimStart().startsWith("/")) {
        renderer.system("(запрос сохранён в поле ввода — отправить можно после завершения ответа)", "gray");
        return false;
      }
      return true;
    },
    onSubmit: (text, prompt) => {
      if (pendingConfirm) {
        // Решение принимает сам гейт: неизвестный ответ — повтор вопроса,
        // pendingConfirm остаётся установленным.
        pendingConfirm(text);
        return;
      }
      void handleLine(text, prompt);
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
        resumeDraft();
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
    onConfirmModes: () => { if (!pendingInput) openConfirmMenu(); },
    onSearchProviders: () => openSearchMenu(),
    onPasteImage: (allowText) => { if (!menuBlocked()) void attachImage("paste", allowText); },
    onImageMenu: () => openImageMenu(),
    onPasteFiles: (text) => !pastingImage && !reconfiguring && attachDroppedFiles(text),
  });
  sessionAgent = makeAgent(false);

  let pendingConfirm: ((answer: string) => void) | null = null;
  let confirmFinish: ((allowed: boolean) => void) | null = null;

  let closing = false;
  let turnSettled: Promise<void> | undefined;
  const onTerminate = () => shutdown(143);
  const onInterrupt = () => shutdown(130);
  const onHangup = () => shutdown(129);
  function shutdown(code: number): void {
    if (closing) return;
    closing = true;
    controller?.abort();
    editor.stop();
    chat.stop();
    void Promise.all([jobs.close(), turnSettled]).then(() => {
      if (!io.onExit) {
        process.off("SIGTERM", onTerminate);
        process.off("SIGINT", onInterrupt);
        process.off("SIGHUP", onHangup);
      }
      if (io.onExit) io.onExit(code);
      else process.exit(code);
    });
  }

  /**
   * Гонка переключения провайдера (этап 5 final п.3): reconfigure/applySet
   * асинхронны (могут ждать сеть); пока они идут, новый ход и команды
   * отклоняются — старый провайдер не смешается с новым состоянием.
   */
  let reconfiguring = false;

  function attachDroppedFiles(text: string, prompt?: ImagePrompt): boolean {
    try {
      const paths = droppedImagePaths(text);
      if (!paths) return false;
      if (prompt) editor.insertImages(prompt.images);
      editor.insertImages(readImages(paths, workspaceRoot));
    } catch (error) {
      renderer.system(error instanceof Error ? error.message : String(error), "yellow");
    }
    return true;
  }

  async function attachImage(args: string, allowText = false): Promise<void> {
    try {
      if (args === "clear") {
        editor.clearImages();
      } else if (args === "list") {
        renderer.system(imageLabel(editor.attachments) || "Нет ожидающих изображений", "gray");
      } else if (args === "paste" || args === "pick") {
        if (pastingImage) return;
        pastingImage = true;
        chat.screen.attachmentHint = args === "pick" ? "Выберите изображения…" : "Вставка из буфера…";
        chat.screen.render();
        const agent = sessionAgent;
        const insert = editor.pasteTarget();
        try {
          const item = args === "pick" ? await (io.pickImageFiles ?? pickImageFiles)(workspaceRoot)
            : await (io.readClipboardImage ?? readClipboard)(allowText);
          if (closing || sessionAgent !== agent) return;
          insert(() => {
            if (typeof item === "string") {
              const text = sanitizeExternal(item.replace(/\r\n?/g, "\n"));
              if (!attachDroppedFiles(text)) editor.insertPaste(text);
            } else editor.insertImages(Array.isArray(item) ? readImages(item, workspaceRoot) : [item]);
          });
        } finally {
          pastingImage = false;
          chat.screen.attachmentHint = "";
          if (!closing) chat.screen.render();
        }
      } else {
        const { files, question } = imageFileArgs(args);
        editor.insertImages(readImages(files, workspaceRoot));
        if (question) {
          const images = editor.attachments;
          const display = images.map((_, index) => `[Image ${index + 1}]`).join(" ") + " " + question;
          editor.clearImages();
          editor.addHistory(hideSecrets(question));
          await runAgentTurn(question, { images, display });
        }
      }
    } catch (error) {
      if (!closing) renderer.system(error instanceof Error ? error.message : String(error), "yellow");
    }
  }

  async function handleLine(raw: string, prompt?: ImagePrompt): Promise<void> {
    const text = raw.trim() || (prompt ? "Опиши прикреплённые изображения." : "");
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
      resumeDraft();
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
    // Some terminals insert paths as ordinary keystrokes, without bracketed paste.
    if (sessionState === "idle" && attachDroppedFiles(text, prompt)) return;
    if (text.startsWith("/")) {
      if (prompt) editor.insertImages(prompt.images);
      // Команды и /set (который может нести apiKey) в историю не пишем.
      await runCommand(text);
      return;
    }
    editor.addHistory(hideSecrets(prompt ? text : raw));
    await runAgentTurn(text, prompt);
  }

  function resumableTurn(): SessionTurn | undefined {
    const last = savedSession.turns.at(-1);
    return last?.resumable && (last.state === "error" || last.state === "interrupted") ? last : undefined;
  }

  async function runAgentTurn(text: string, prompt?: ImagePrompt, previous?: SessionTurn): Promise<void> {
    const checkpoint = previous?.events.filter(isToolEvent) ?? [];
    const turn: SessionTurn = {
      prompt: previous?.prompt ?? hideSecrets(prompt?.display ?? text), events: checkpoint.slice(), state: "running", resumable: true,
      resumePrompt: previous?.resumePrompt ?? (prompt?.images.length ? hideSecrets(text) : undefined),
    };
    if (!savedSession.title) savedSession.title = sessionTitle(turn.prompt);
    if (previous) savedSession.turns[savedSession.turns.length - 1] = turn;
    else savedSession.turns.push(turn);
    recordingTurn = turn;
    persistSession();
    renderer.user(previous ? `/resume · ${turn.prompt}` : turn.prompt);
    // ScreenInput и ChatView используют общий кадровый рендер; поле ввода
    // остаётся доступным, пока ответ стримится.
    sessionState = "generating";
    controller = new AbortController();
    const settled = Promise.withResolvers<void>();
    turnSettled = settled.promise;
    taskStart = Date.now();
    taskToolCalls = 0;
    lastUsage = {};
    streamedSegment = "";
    renderer.waiting(true);
    const agent = sessionAgent;
    if (previous) agent.prepareResume();
    agent.opts.signal = controller.signal;
    try {
      const answer = await agent.send(text, prompt?.images, checkpoint, previous?.resumePrompt !== undefined);
      renderer.waiting(false);
      renderer.endStream();
      // Печатать только то, что НЕ прозвучало стримингом (служебные ответы).
      if (answer && answer !== streamedSegment) {
        if (streamedSegment && !streamedSegment.endsWith("\n")) renderer.blank();
        const displayed = hideSecrets(answer.startsWith(streamedSegment) ? answer.slice(streamedSegment.length) : answer);
        renderer.streamDelta(displayed.endsWith("\n") ? displayed.slice(0, -1) : displayed);
        renderer.endStream();
        turn.note = displayed;
      }
      turn.state = answer.startsWith("[harness]") ? "error" : "done";
      savedSession.context = savedContext(agent.history.slice(1));
    } catch (err) {
      renderer.waiting(false);
      renderer.endStream();
      const msg = err instanceof Error ? err.message : String(err);
      turn.state = err instanceof Error && err.name === "AbortError" ? "interrupted" : "error";
      turn.note = turn.state === "interrupted" ? "[прервано]" : `[ошибка] ${hideSecrets(msg)}`;
      renderer.system(turn.note, "yellow");
      sessionAgent = makeAgent(false);
    } finally {
      recordingTurn = undefined;
      if (resumableTurn()) renderer.system("Продолжить задачу · /resume", "gray");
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
      turnSettled = undefined;
      settled.resolve();
    }
  }

  // Ввод подтверждения живёт отдельно от запроса, его вложений и истории.
  function askForTool(name: string, argsText: string): Promise<boolean> {
    const signal = controller?.signal;
    if (closing || !signal || signal.aborted || stdin.readableEnded || stdin.destroyed) return Promise.resolve(false);
    sessionState = "confirming";
    const restore = editor.suspendDraft();
    const screen = chat.screen;
    const details = sanitizeExternal(hideSecrets(describeCall(name, argsText)));
    const block = screen.pushBlock("system", [sanitizeExternal(workspaceRoot), ...details.split("\n")]);
    const title = `выполнить? ${name}`;
    screen.confirmState = { text: title };
    editor.enterConfirmMode();
    screen.scrollToBlock(block);
    screen.render();
    return new Promise((resolve) => {
      const finish = (allowed: boolean): void => {
        if (confirmFinish !== finish) return;
        confirmFinish = null;
        pendingConfirm = null;
        signal.removeEventListener("abort", onAbort);
        stdin.off("end", onEnd);
        stdin.off("close", onEnd);
        screen.removeBlock(block);
        screen.confirmState = null;
        screen.scrollToBottom();
        editor.exitConfirmMode(false);
        restore();
        sessionState = "generating";
        resolve(allowed);
      };
      const onAbort = () => finish(false);
      const onEnd = () => shutdown(0);
      confirmFinish = finish;
      pendingConfirm = (answer) => {
        const decision = parseConfirmAnswer(answer);
        if (decision === "unknown") {
          screen.confirmState = { text: `${title} · введите да или нет` };
          screen.render();
          return;
        }
        finish(decision === "allow");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      stdin.once("end", onEnd);
      stdin.once("close", onEnd);
    });
  }

  // ---- команды ----
  async function runCommand(text: string): Promise<void> {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    // L07: команды, меняющие провайдера/агента/историю, во время хода
    // запрещены — иначе активный send() смешался бы с новым состоянием.
    // Просмотр команд (/help /status /tools /history /reasoning /exit) — можно.
    if (sessionState === "generating" || sessionState === "confirming") {
      const mutating =
        cmd === "reset" ||
        cmd === "resume" ||
        cmd === "image" ||
        cmd === "model" ||
        cmd === "mode" ||
        cmd === "confirm" ||
        (cmd === "search" && rest[0] !== "status") ||
        cmd === "set" ||
        cmd === "effort" ||
        cmd === "clear" ||
        cmd === "session" ||
        cmd === "sessions" ||
        cmd === "provider" ||
        (cmd === "providers" && rest[0] !== "list") ||
        cmd === "import-opencode" ||
        cmd === "workspace";
      if (mutating) {
        renderer.system("(генерация идёт — дождитесь окончания или прервите Ctrl+C)", "gray");
        return;
      }
    }
    switch (cmd) {
      case "resume": {
        const previous = resumableTurn();
        if (previous) await runAgentTurn(previous.resumePrompt ?? previous.prompt, undefined, previous);
        else renderer.system("Нет прерванной текстовой задачи для продолжения", "gray");
        break;
      }
      case "help":
        renderer.showHelp(HELP);
        break;
      case "confirm": {
        const tool = rest.length === 1 ? CONFIRM_TOOLS.find((name) => name === rest[0]?.toLowerCase()) : undefined;
        if (!rest.length) openConfirmMenu();
        else if (tool) openToolRuleMenu(tool);
        else if (rest[0] === "status") renderer.showReport(confirmStatus(confirmations));
        else if (rest.length === 1 && rest[0]?.toLowerCase() === "custom") openConfirmRules();
        else {
          const next = changeConfirmPolicy(confirmations, rest);
          if (next) saveConfirmPolicy(next);
          else renderer.showReport(CONFIRM_HELP);
        }
        break;
      }
      case "image": {
        const args = text.slice("/image".length).trim();
        if (args) await attachImage(args);
        else openImageMenu();
        break;
      }
      case "clear":
        renderer.clear();
        renderer.system("(экран очищен; контекст и история сессии сохранены — /reset сбрасывает контекст)", "gray");
        break;
      case "reset":
        editor.clearImages();
        sessionAgent.reset();
        savedSession.context = [];
        const previous = resumableTurn();
        if (previous) previous.resumable = false;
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
        const arg = rest[0];
        if (!arg || arg === "display") {
          openReasoningMenu(arg !== "display");
        } else if (arg === "expand" || arg === "collapse") {
          setReasoningExpanded(arg === "expand");
        } else {
          const n = Number(arg);
          if (!Number.isInteger(n) || n < 1) {
            renderer.system("/reasoning [номер сегмента | expand | collapse]", "yellow");
            break;
          }
          const r = renderer.toggleSegment(n);
          if (r === "empty") renderer.system("(скрытого reasoning нет)", "gray");
          else if (r === "range") renderer.system(`сегмент #${n} не найден`, "yellow");
        }
        break;
      }
      case "tools": {
        const arg = rest[0];
        if (!arg) {
          openToolResultsMenu();
          break;
        }
        if (arg === "last") {
          renderer.printLastFullResult();
          break;
        }
        if (arg === "list") {
          const calls = renderer.listToolCalls();
          renderer.system(calls.length ? calls.join("\n") : "(вызовов инструментов ещё не было)", "gray");
          break;
        }
        const n = Number(arg);
        if (!Number.isInteger(n) || n < 1) {
          renderer.system("/tools [номер вызова | last | list]", "yellow");
          break;
        }
        const r = renderer.printToolResult(n);
        if (r === "empty") renderer.system("(результатов инструментов ещё не было)", "gray");
        else if (r === "range") renderer.system(`вызов #${n} не найден (/tools list — журнал)`, "yellow");
        break;
      }
      case "effort": {
        const effort = rest[0]?.toLowerCase();
        if (!effort) {
          openEffortMenu();
          break;
        }
        if (effort === "list") {
          renderer.system(`текущий effort: ${settings.reasoningEffort || "none"} · ${REASONING_EFFORTS.join(" | ")}`, "gray");
          break;
        }
        if (!REASONING_EFFORTS.some((level) => level === effort)) {
          renderer.system(`effort: ${REASONING_EFFORTS.join(" | ")}`, "yellow");
          break;
        }
        await applySet("reasoningEffort", effort === "none" ? "" : effort);
        break;
      }
      case "history":
        if (rest[0] === "list") {
          renderer.system(history.slice(-20).map((h, i) => `${i + 1}. ${h}`).join("\n") || "(история пуста)", "gray");
        } else {
          openHistoryMenu();
        }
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
      case "search": {
        if (!rest.length) {
          openSearchMenu();
          break;
        }
        if (rest[0] === "status") {
          renderer.system(webSearchStatus(searchSettings()));
          break;
        }
        const provider = parseSearchProvider(rest.join(" "));
        if (!provider) {
          renderer.system(`Использование · /search ${SEARCH_PROVIDERS.join(" | ")} | status`, "yellow");
          break;
        }
        const next = { ...cfg, searchProvider: provider };
        try {
          saveConfig(next, env);
          cfg = next;
          searchOverride = provider;
          renderer.system(webSearchStatus(searchSettings()));
        } catch (error) {
          renderer.system(`Не удалось сохранить провайдер поиска: ${error instanceof Error ? error.message : String(error)}`, "yellow");
        }
        break;
      }
      case "jobs":
        if (!rest.length) openJobsMenu();
        else if (rest.length === 1 && rest[0] === "start") requestJobCommand();
        else if (rest.length === 1 && (rest[0] === "log" || rest[0] === "stop")) openJobsMenu(rest[0]);
        else runJobCommand(text.slice("/jobs".length).trimStart());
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
        if (!key) {
          openSettingsMenu();
          break;
        }
        const value = valRest.join(" ");
        if (!value) {
          openSetValueMenu(key);
          break;
        }
        await applySet(key, value);
        break;
      }
      case "providers": {
        if (rest[0] !== "list") {
          openProviderMenu();
          break;
        }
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
          openProviderMenu();
          break;
        }
        if (!cfg.providers?.[name]) {
          renderer.system(`провайдер не найден: ${name} (/providers — выбор)`, "yellow");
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
        if (!settings.contextTokens) delete env.HARNESS_CTX;
        break;
      case "maxSteps": {
        const limit = value.toLowerCase() === "auto" ? undefined : Number(value);
        if (!validLimit("maxSteps", value)) return;
        settings.maxSteps = limit;
        if (limit === undefined) delete env.HARNESS_MAX_STEPS;
        else env.HARNESS_MAX_STEPS = String(limit);
        sessionAgent.opts.maxSteps = limit;
        persist();
        renderer.system(limit === undefined
          ? `Лимит зависит от режима · ${MODE_MAX_STEPS[settings.mode]} шагов`
          : `(сохранено: максимум шагов ${limit})`, "gray");
        return;
      }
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
        settings.store = value.toLowerCase() === "auto" ? undefined : value === "true" || value === "1";
        if (settings.store === undefined) delete env.HARNESS_STORE;
        break;
      case "maxOutputTokens":
        settings.maxOutputTokens = Number(value) || undefined;
        if (!settings.maxOutputTokens) delete env.HARNESS_MAX_OUTPUT_TOKENS;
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
      sessionAgent = makeAgent(key !== "contextTokens");
      // Этап 5 final п.12: метрики прошлого хода устарели после смены
      // модели/сервера; мета HomeScreen обновляется.
      renderer.resetMetrics();
      syncHomeMeta();
      warnModeBudget();
    } finally {
      reconfiguring = false;
    }
    renderer.system("(сохранено в конфиг; провайдер пересоздан)", "gray");
    if (key === "contextTokens") {
      renderer.system(settings.contextTokens
        ? `(сохранено: контекст ${settings.contextTokens} токенов)`
        : "(контекст определяется автоматически)", "gray");
    }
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
      `подтверждения · ${confirmations.mode} · /confirm`,
      `шагов за запрос: ${settings.maxSteps ?? MODE_MAX_STEPS[settings.mode]}` + (usesWebResearch(settings.mode) ? ` · веб-вызовов до ${WEB_RESEARCH_CALL_LIMIT}` : ""),
      `cwd: ${workspaceRoot}`,
      `контекст: ${ctx}`,
      `соединение: ${resolved.note}`,
    ].join("\n");
  }

  // ---- мастер первого запуска и /model ----
  interface WizardState {
    strata?: boolean;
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
    renderer.system("бэкенд: 1) LM Studio (:1234)  2) llama.cpp (:8080)  3) другой OpenAI-compatible  4) Strata (:8080)");
  }

  /** Финализация: сохранить модель/бэкенд, пересоздать провайдера (история сохраняется). */
  async function finishWizard(id: string): Promise<void> {
    if (!wiz) return;
    settings.model = id;
    settings.baseUrl = wiz.url;
    settings.backend = wiz.strata ? "strata" : wiz.url.includes(":1234") ? "lmstudio" : "openai";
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
      const key = providerKey(current.strata ? "strata" : "openai", current.url, current.apiKey);
      ids = await listModels(current.url, key, { throwOnError: true, signal: lookup.signal });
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
      else if (n === 4) {
        wiz.strata = true;
        wiz.url = STRATA_URL;
        wiz.apiKey = undefined;
      }
      else {
        renderer.system("введите 1, 2, 3 или 4 (пустой Enter — по умолчанию 1)", "yellow");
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
  function resumeDraft(): void {
    restoreDraft?.();
    restoreDraft = undefined;
  }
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
    if (pastingImage) return true;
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
    if (!pendingInput && editor.currentState.lines.some(Boolean)) restoreDraft = editor.suspendDraft();
    editor.exitMaskMode();
    pendingInput = { prompt, masked, onText };
    renderer.showCommandInput(prompt);
    if (masked) editor.enterMaskMode();
  }

  function handleMenuCancel(): void {
    if (!activeMenu) return;
    if (editingTool) {
      openConfirmRules(editingTool);
      return;
    }
    if (draftRules) {
      openConfirmMenu();
      return;
    }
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
      { label: "/session — управление сессиями", value: "cmd:/session" },
      { label: "/resume — продолжить прерванную задачу", value: "cmd:/resume" },
      { label: "/model — модель и провайдер", value: "cmd:/model" },
      { label: "/mode — режим агента", value: "cmd:/mode" },
      { label: "/confirm — подтверждения действий", value: "cmd:/confirm" },
      { label: "/image — вложения · Alt+I", value: "cmd:/image" },
      { label: "/search — провайдер веб-поиска · Alt+S", value: "cmd:/search" },
      { label: "/jobs — фоновые команды", value: "cmd:/jobs" },
      { label: "/settings — настройки", value: "cmd:/settings" },
      { label: "/status — подключение и модель", value: "cmd:/status" },
      { label: "/reasoning — отображение и сегменты reasoning", value: "cmd:/reasoning" },
      { label: "/effort — уровень reasoning", value: "cmd:/effort" },
      { label: "/tools — результаты инструментов", value: "cmd:/tools" },
      { label: "/history — запросы сессии", value: "cmd:/history" },
      { label: "/provider — выбрать провайдера модели", value: "cmd:/provider" },
      { label: "/providers list — список провайдеров", value: "cmd:/providers list" },
      { label: "/import-opencode — импорт из opencode.json", value: "cmd:/import-opencode" },
      { label: "/clear — очистить экран · история сохраняется", value: "cmd:/clear" },
      { label: "/reset — сбросить контекст", value: "cmd:/reset" },
      { label: "/help — список команд", value: "cmd:/help" },
      { label: "/q — выход", value: "cmd:/q" },
    ];
    openMenu(new Menu("Команды", items, { search: true, searchPlaceholder: "Введите команду…" }));
  }

  function openSearchMenu(): void {
    if (pendingInput || menuBlocked()) return;
    const { provider: current, braveApiKey } = searchSettings();
    const labels: Record<SearchProvider, string> = {
      auto: "Автовыбор",
      exa: "Exa",
      brave: "Brave Search API",
      builtin: "Встроенный поиск",
    };
    const menu = new Menu("Провайдер веб-поиска", SEARCH_PROVIDERS.map((provider) => ({
      label: labels[provider],
      searchText: provider,
      value: `cmd:/search ${provider}`,
      hint: [
        provider === current ? "сейчас" : "",
        provider === "auto" ? (braveApiKey ? "Brave Search API" : "Exa") : "",
      ].filter(Boolean).join(" · "),
    })), { searchPlaceholder: "Поиск провайдера…" });
    menu.sel = SEARCH_PROVIDERS.indexOf(current);
    openMenu(menu);
  }

  function openImageMenu(): void {
    if (pendingInput || menuBlocked()) return;
    const items: MenuItem[] = [];
    if (process.platform === "win32" || io.pickImageFiles) {
      items.push({ label: "Выбрать файлы…", value: "cmd:/image pick" });
    }
    items.push(
      { label: "Ввести путь к файлу…", value: "image:path" },
      { label: "Вставить из буфера", value: "cmd:/image paste" },
    );
    if (editor.attachments.length) {
      items.push(
        { label: "Показать вложения", value: "cmd:/image list", hint: String(editor.attachments.length) },
        { label: "Убрать вложения", value: "cmd:/image clear" },
      );
    }
    openMenu(new Menu("Вложения", items, { searchPlaceholder: "Поиск действия…" }));
  }

  function runJobCommand(args: string): void {
    const output = hideSecrets(jobs.command(args, workspaceRoot));
    if (output.includes("\n")) renderer.showReport(output);
    else renderer.system(output);
  }

  function openJobsMenu(action?: "log" | "stop"): void {
    if (menuBlocked()) return;
    const items: MenuItem[] = action ? [] : [{ label: "Запустить команду", value: "job:start" }];
    for (const job of jobs.list()) {
      const label = `#${job.id} · ${job.status} · ${hideSecrets(job.command)}`;
      if (action !== "stop") items.push({ label, value: `job:log ${job.id}` });
      if (job.canStop && action !== "log") {
        items.push({ label: action === "stop" ? label : `Остановить #${job.id}`, value: `job:stop ${job.id}` });
      }
    }
    const title = action === "log" ? "Журнал фоновой задачи" : action === "stop" ? "Остановить фоновую задачу" : "Фоновые задачи";
    const emptyMessage = action === "stop" ? "Нет активных задач" : "Фоновых задач пока нет";
    openMenu(new Menu(title, items, { searchPlaceholder: "Поиск задачи…", emptyMessage }));
  }

  function requestJobCommand(): void {
    if (menuBlocked()) return;
    requestInput("Фоновая команда (Esc — отменить)", (command) => {
      if (!command) return "retry";
      runJobCommand(`start ${command}`);
      return "done";
    });
  }

  function openToolResultsMenu(): void {
    if (menuBlocked()) return;
    const calls = renderer.listToolCalls();
    const items: MenuItem[] = calls.map((label, i) => ({ label, value: `cmd:/tools ${i + 1}` }));
    items.reverse();
    openMenu(new Menu("Результаты инструментов", items, {
      searchPlaceholder: "Поиск вызова…", emptyMessage: "Результатов инструментов ещё не было",
    }));
  }

  function openHistoryMenu(): void {
    if (menuBlocked()) return;
    const start = Math.max(0, history.length - 20);
    const items: MenuItem[] = history.slice(start).map((label, i) => ({ label, value: `history:${start + i}` }));
    items.reverse();
    openMenu(new Menu("История запросов", items, {
      searchPlaceholder: "Поиск запроса…", emptyMessage: "История пуста",
      hints: "↑↓ выбор · Enter вставить в поле ввода · Esc назад",
    }));
  }

  /** Подтверждение пункта меню (Enter): диспетчер по префиксу значения. */
  async function handleMenuConfirm(value: string): Promise<void> {
    if (value.startsWith("confirm:")) {
      handleConfirmAction(value.slice("confirm:".length));
      return;
    }
    if (value.startsWith("job:")) {
      closeMenu();
      if (value === "job:start") {
        requestJobCommand();
      } else {
        runJobCommand(value.slice("job:".length));
      }
      return;
    }
    if (value.startsWith("history:")) {
      const entry = history[Number(value.slice("history:".length))];
      closeMenu();
      if (entry) editor.insertDraftText(entry);
      return;
    }
    if (value.startsWith("session:")) {
      closeMenu();
      const [, action, id] = value.split(":");
      if (action === "new") sessionCommand(["new"]);
      if ((action === "open" || action === "delete") && id) sessionCommand([action, id]);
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
    if (value === "image:path") {
      closeMenu();
      requestInput("Путь к изображению (Esc — отменить)", (input) => {
        if (!input) return "retry";
        queueMicrotask(() => void attachImage(input));
        return "done";
      });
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
    if (value.startsWith("setinput:")) {
      closeMenu();
      requestSettingValue(value.slice("setinput:".length) as ManualSetting);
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
        if (characters + view.tools.reduce((sum, entry) => sum + entry.result.length, 0) <= 128_000) {
          if (recentViews.size === 2) recentViews.delete(recentViews.keys().next().value!);
          recentViews.set(key, view);
        }
      }
    }
    if (resumableTurn()) renderer.system("Продолжить задачу · /resume", "gray");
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

  function openSessionsMenu(action: "open" | "delete" = "open"): void {
    if (menuBlocked()) return;
    try {
      const icon = glyph("session", resolveIconMode(env, settings.icons));
      const enabled = sessionsEnabled();
      const entries: MenuItem[] = !enabled ? [] : sessionStore.list(workspaceRoot).map((session) => ({
        label: session.title || "Новая сессия",
        value: `session:${action}:${session.id}`,
        searchText: session.id,
        icon,
        hint: session.id === savedSession.id ? "текущая" : undefined,
      }));
      const current = entries.findIndex((entry) => entry.hint === "текущая");
      if (action === "open") entries.push({ label: "Новая сессия", value: "session:new", action: true });
      const menu = new Menu(action === "open" ? "Select session" : "Выберите сессию для удаления", entries, {
        searchPlaceholder: "Search session…",
        emptyMessage: enabled ? "Сессий пока нет" : "История на диске отключена",
      });
      if (action === "delete" && current >= 0) menu.sel = current;
      openMenu(menu);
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
            requestInput("Новое имя сессии (Esc — отменить)", (name) => {
              if (!name) return "retry";
              sessionCommand(["rename", name]);
              return "done";
            });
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
        case "save": {
          const menu = new Menu("Сохранение сессий", [
            { label: "Сохранять сессии", value: "cmd:/session on" },
            { label: "Не сохранять сессии", value: "cmd:/session off" },
          ], { searchPlaceholder: "Поиск варианта…" });
          menu.sel = sessionsEnabled() ? 0 : 1;
          openMenu(menu);
          return;
        }
        case "open":
        case "list":
        case "delete": {
          if (!sessionsEnabled()) {
            renderer.system("(история на диске отключена)", "gray");
            return;
          }
          if (!value && action !== "list") {
            openSessionsMenu(action);
            return;
          }
          const entries = sessionStore.list(workspaceRoot);
          if (action === "list") {
            renderer.system(entries.map((entry) => `${entry.id}  ${entry.title || "Новая сессия"}`).join("\n") || "(сессий пока нет)");
            return;
          }
          const id = value;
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
          openMenu(new Menu("Управление сессиями", [
            { label: "Открыть сессию…", value: "cmd:/sessions" },
            { label: "Новая сессия", value: "cmd:/session new" },
            { label: "Переименовать текущую…", value: "cmd:/session rename" },
            { label: "Удалить сессию…", value: "cmd:/session delete" },
            { label: "Показать ранние сообщения", value: "cmd:/session older" },
            { label: "Сохранение сессий…", value: "cmd:/session save", hint: sessionsEnabled() ? "включено" : "выключено" },
          ], { searchPlaceholder: "Поиск действия…" }));
          return;
        default:
          renderer.system("/session — управление\n/session new [имя] | rename [имя] | older\n/session list | open [id] | delete [id] | save | on | off");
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
      ids = await listModels(settings.baseUrl, providerKey(settings.backend, settings.baseUrl, settings.apiKey), {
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

  function openProviderMenu(): void {
    if (menuBlocked()) return;
    const items: MenuItem[] = Object.entries(cfg.providers ?? {}).map(([name, profile]) => ({
      label: name,
      value: `model:prov:${name}`,
      hint: name === settings.activeProvider ? "сейчас" : profile.model,
      searchText: profile.model,
    }));
    const current = items.findIndex((item) => item.label === settings.activeProvider);
    items.push({ label: "Добавить провайдера…", value: "model:add", action: true });
    const menu = new Menu("Провайдер модели", items, { searchPlaceholder: "Поиск провайдера…" });
    menu.sel = Math.max(0, current);
    openMenu(menu);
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
    "add:strata": { name: "strata", backend: "strata", baseUrl: STRATA_URL, needsKey: true, askUrl: true },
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
        requestInput(`URL сервера Strata (пустой Enter — ${STRATA_URL}):`, (url) => {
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
      const key = providerKey(st.backend, st.baseUrl, st.apiKey);
      ids = await listModels(st.baseUrl, key, { throwOnError: true, signal: listAc.signal });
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

  let draftRules: ToolRules | undefined;
  let editingTool: ConfirmTool | undefined;

  function saveConfirmPolicy(next: ConfirmPolicy): void {
    const updated = { ...cfg, confirmMode: next.mode, confirmRules: next.custom };
    try {
      saveConfig(updated, env);
    } catch (error) {
      renderer.system(`Не удалось сохранить правила · ${error instanceof Error ? error.message : String(error)}`, "yellow");
      return;
    }
    cfg = updated;
    confirmations = next;
    renderer.system(`Подтверждения · ${next.mode} · ${CONFIRM_LABELS[next.mode]}`, "gray");
  }

  function openConfirmMenu(): void {
    if (menuBlocked()) return;
    draftRules = undefined;
    editingTool = undefined;
    const menu = new Menu("Confirm Modes", CONFIRM_MODES.map((mode) => ({
      value: `confirm:${mode}`, label: `${mode} · ${CONFIRM_LABELS[mode]}`,
      hint: mode === confirmations.mode ? "сейчас" : undefined,
    })), { searchPlaceholder: "Search...", hints: "↑↓ выбор · Enter применить или настроить · Esc назад" });
    menu.sel = CONFIRM_MODES.indexOf(confirmations.mode);
    openMenu(menu);
  }

  function openConfirmRules(selected?: ConfirmTool): void {
    editingTool = undefined;
    draftRules ??= { ...(confirmations.custom ?? activeRules(confirmations)) };
    const items: MenuItem[] = CONFIRM_TOOLS.map((name) => ({
      value: `confirm:${name}`, label: name, hint: RULE_LABELS[draftRules![name]],
    }));
    items.push({ label: "Сохранить и применить", value: "confirm:save", action: true });
    const menu = new Menu("Свои правила · инструменты агента", items, {
      searchPlaceholder: "Поиск инструмента…", hints: "Enter изменить · End к сохранению · Esc отменить правки",
    });
    if (selected) menu.sel = CONFIRM_TOOLS.indexOf(selected);
    openMenu(menu);
  }

  function openToolRuleMenu(tool: ConfirmTool, draft?: ToolRules): void {
    const current = (draft ?? activeRules(confirmations))[tool];
    const menu = new Menu(`Правило · ${tool}`, CONFIRM_RULES.map((rule) => ({
      label: RULE_LABELS[rule],
      value: draft ? `confirm:${rule}` : `cmd:/confirm ${tool} ${rule}`,
      searchText: rule,
      hint: rule === current ? "сейчас" : undefined,
    })), { searchPlaceholder: "Поиск правила…", hints: "Enter выбрать · Esc назад" });
    menu.sel = CONFIRM_RULES.indexOf(current);
    openMenu(menu);
  }

  function handleConfirmAction(action: string): void {
    if (action === "custom") return openConfirmRules();
    const tool = CONFIRM_TOOLS.find((name) => name === action);
    if (tool && draftRules) {
      editingTool = tool;
      openToolRuleMenu(tool, draftRules);
      return;
    }
    const rule = CONFIRM_RULES.find((name) => name === action);
    if (rule && editingTool && draftRules) {
      draftRules[editingTool] = rule;
      return openConfirmRules(editingTool);
    }
    const next: ConfirmPolicy | undefined = action === "save" && draftRules
      ? { mode: "custom", custom: draftRules } : changeConfirmPolicy(confirmations, [action]);
    draftRules = undefined;
    editingTool = undefined;
    closeMenu();
    if (next) saveConfirmPolicy(next);
  }

  function openSettingsMenu(): void {
    if (menuBlocked()) return;
    const mode = resolveIconMode(env, settings.icons);
    const items: MenuItem[] = [
      { label: "Модель", value: "cmd:/model", icon: glyph("model", mode), hint: settings.model ?? "(не выбрана)" },
      { label: "Reasoning", value: "cmd:/reasoning display", hint: settings.reasoningExpanded ? "раскрыт" : "свёрнут" },
      { label: "Уровень reasoning", value: "cmd:/effort", searchText: "reasoningEffort", hint: settings.reasoningEffort || "none" },
      { label: "Глифы (icons)", value: "cmd:/set icons", icon: glyph("settings", mode), hint: settings.icons },
      { label: "Контекст (токены)", value: "cmd:/set contextTokens", searchText: "contextTokens", hint: settings.contextTokens ? String(settings.contextTokens) : "авто" },
      { label: "Максимум шагов", value: "cmd:/set maxSteps", searchText: "maxSteps", hint: settings.maxSteps ? String(settings.maxSteps) : `авто · ${MODE_MAX_STEPS[settings.mode]}` },
      { label: "Максимум токенов ответа", value: "cmd:/set maxOutputTokens", searchText: "maxOutputTokens", hint: settings.maxOutputTokens ? String(settings.maxOutputTokens) : "авто" },
      { label: "Режим агента", value: "cmd:/mode", hint: agentModeLabel(settings.mode) },
      { label: "Провайдер модели", value: "cmd:/provider", hint: settings.activeProvider ?? settings.backend },
      { label: "Протокол API", value: "cmd:/set protocol", searchText: "protocol", hint: normalizeProtocol(settings.protocol) },
      { label: "Хранение ответа у провайдера", value: "cmd:/set store", searchText: "store", hint: settings.store === undefined ? "по умолчанию" : settings.store ? "включено" : "выключено" },
      { label: "Базовый URL провайдера", value: "cmd:/set baseUrl", searchText: "baseUrl" },
      { label: "Ключ API", value: "cmd:/set apiKey", searchText: "apiKey", hint: settings.apiKey ? "задан" : "не задан" },
      { label: "User-Agent", value: "cmd:/set userAgent", searchText: "userAgent" },
      { label: "Провайдер веб-поиска", value: "cmd:/search", hint: searchSettings().provider },
      { label: "Подтверждения действий", value: "cmd:/confirm", hint: confirmations.mode },
    ];
    openMenu(new Menu("Settings", items));
  }

  function openSetValueMenu(key: string): void {
    switch (key) {
      case "model": void openModelMenu(); return;
      case "reasoningEffort": return openEffortMenu();
      case "icons": return openIconsMenu();
      case "protocol": {
        const protocols = ["auto", "chat-completions", "responses"] as const;
        const menu = new Menu("Протокол API", protocols.map((protocol) => ({
          label: protocol, value: `cmd:/set protocol ${protocol}`,
        })), { searchPlaceholder: "Поиск протокола…" });
        menu.sel = protocols.indexOf(normalizeProtocol(settings.protocol));
        openMenu(menu);
        return;
      }
      case "store": {
        const menu = new Menu("Хранение ответа у провайдера", [
          { label: "По умолчанию", value: "cmd:/set store auto", searchText: "auto" },
          { label: "Сохранять", value: "cmd:/set store true", searchText: "true" },
          { label: "Не сохранять", value: "cmd:/set store false", searchText: "false" },
        ], { searchPlaceholder: "Поиск варианта…" });
        menu.sel = settings.store === undefined ? 0 : settings.store ? 1 : 2;
        openMenu(menu);
        return;
      }
      case "contextTokens":
      case "maxSteps":
      case "maxOutputTokens": {
        const current = settings[key];
        const menu = new Menu(MANUAL_SETTINGS[key], [
          { label: "Автоматически", value: `cmd:/set ${key} auto`, searchText: "auto" },
          { label: "Ввести вручную…", value: `setinput:${key}`, hint: current ? String(current) : undefined },
        ], { searchPlaceholder: "Поиск варианта…" });
        menu.sel = current ? 1 : 0;
        openMenu(menu);
        return;
      }
      case "baseUrl":
      case "apiKey":
      case "userAgent":
        requestSettingValue(key);
        return;
      default:
        renderer.system(`Неизвестная настройка: ${key} (/set — список)`, "yellow");
    }
  }

  function validLimit(key: string, input: string): boolean {
    if (key !== "maxSteps" && key !== "contextTokens" && key !== "maxOutputTokens") return true;
    if (input.toLowerCase() === "auto") return true;
    const value = Number(input);
    const maxSteps = key === "maxSteps";
    if (Number.isSafeInteger(value) && value > 0 && (!maxSteps || value <= MAX_AGENT_STEPS)) return true;
    renderer.system(`${MANUAL_SETTINGS[key]} · ${maxSteps ? `целое число от 1 до ${MAX_AGENT_STEPS}` : "целое число >0"}`, "yellow");
    return false;
  }

  function requestSettingValue(key: ManualSetting): void {
    requestInput(`${MANUAL_SETTINGS[key]} (Esc — отменить)`, (input) => {
      if (!input || !validLimit(key, input)) return "retry";
      queueMicrotask(() => void applySet(key, input));
      return "done";
    }, key === "apiKey");
  }

  function openReasoningMenu(includeSegments: boolean): void {
    if (menuBlocked()) return;
    const items: MenuItem[] = [
      { label: "Сворачивать все сегменты", value: "cmd:/reasoning collapse", searchText: "collapse" },
      { label: "Раскрывать все сегменты", value: "cmd:/reasoning expand", searchText: "expand" },
    ];
    if (includeSegments) {
      renderer.reasoningSegments().forEach((expanded, i) => items.push({
        label: `Сегмент #${i + 1}`, value: `cmd:/reasoning ${i + 1}`, hint: expanded ? "раскрыт" : "свёрнут",
      }));
    }
    const menu = new Menu("Отображение reasoning", items, { searchPlaceholder: "Поиск варианта…" });
    menu.sel = Number(settings.reasoningExpanded);
    openMenu(menu);
  }

  function setReasoningExpanded(expanded: boolean): void {
    settings.reasoningExpanded = expanded;
    renderer.setReasoningExpanded(expanded);
    persist();
    renderer.system(expanded ? "(reasoning раскрывается)" : "(reasoning сворачивается)", "gray");
  }

  function openEffortMenu(): void {
    if (menuBlocked()) return;
    const active = settings.reasoningEffort || "none";
    const menu = new Menu("Уровень reasoning", REASONING_EFFORTS.map((level) => ({
      label: level,
      value: `cmd:/effort ${level}`,
      hint: level === active ? "сейчас" : undefined,
    })), { searchPlaceholder: "Поиск уровня…" });
    menu.sel = Math.max(0, REASONING_EFFORTS.findIndex((level) => level === active));
    openMenu(menu);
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
      hint: `~${estimateModeInput(mode)}${mode === settings.mode ? " · сейчас" : ""}`,
      searchText: mode,
    })), { searchPlaceholder: "Search modes…", accent: "mode", hintColumn: 36 });
    menu.sel = AGENT_MODES.indexOf(settings.mode);
    openMenu(menu);
  }

  function changeAgentMode(value: string): void {
    if (menuBlocked()) return;
    const selected = parseAgentMode(value);
    if (!selected) {
      renderer.system(`режим: ${AGENT_MODES.join(" | ")}`, "yellow");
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

  if (!io.onExit) {
    process.on("SIGTERM", onTerminate);
    process.on("SIGINT", onInterrupt);
    process.on("SIGHUP", onHangup);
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
