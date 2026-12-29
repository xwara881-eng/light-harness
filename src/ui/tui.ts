// TUI-сессия: тонкая оболочка над агентным ядром. Ядро (Agent, tools,
// resolve) не знает про интерфейс; интерфейс знает ядро только через
// AgentEvent, confirm-гейт и reset(). Нулевые зависимости.
//
// Принципы: append-only вывод (без мерцания); статистика — только реальные
// данные API (прочь «—»); подтверждения run_shell сохранены; Ctrl+C прерывает
// генерацию и НЕ закрывает приложение; в простое Ctrl+C / Ctrl+D — выход.

import { Agent } from "../agent/loop.ts";
import type { AgentEvent } from "../agent/loop.ts";
import { builtinTools } from "../tools/registry.ts";
import {
  resolveProviderFromEnv,
  listModels,
  type ResolvedProvider,
} from "../llm/resolve.ts";
import {
  sameServerOrigin,
  normalizeBaseUrl,
  positiveInteger,
} from "../llm/urls.ts";
import { Renderer } from "./render.ts";
import { LineEditor, type TtyInput, type TtyOutput } from "./editor.ts";
import {
  loadConfig,
  saveConfig,
  resolveSettings,
  applySettingsToEnv,
  type HarnessConfig,
  type ResolvedSettings,
} from "./config.ts";
import { parseConfirmAnswer } from "../confirm.ts";

export interface TuiIo {
  stdin: TtyInput;
  stdout: TtyOutput;
  env: Record<string, string | undefined>;
  /** Выход сессии: в продакшене process.exit, в тестах — запись кода. */
  onExit?: (code: number) => void;
  onReady?: () => void;
}

const HELP = [
  "команды:",
  "  /help             — этот список",
  "  /clear            — очистить экран",
  "  /reset            — сбросить контекст сессии",
  "  /model            — выбрать бэкенд и модель (URL + список с сервера)",
  "  /status           — подключение, модель, контекст",
  "  /reasoning        — раскрывать/сворачивать reasoning",
  "  /tools            — полный текст последнего результата инструмента",
  "  /set ключ значение — baseUrl | model | apiKey | contextTokens",
  "  /history          — последние запросы сессии",
  "  /exit             — выход (Ctrl+D на пустой строке)",
  "многострочный ввод: Alt+Enter или строка, заканчивающаяся на «\\»; история: ↑/↓",
].join("\n");

export async function startTui(io: TuiIo): Promise<void> {
  const { stdin, stdout, env } = io;
  const cols = (): number => stdout.columns ?? 80;
  const renderer = new Renderer({ write: (s) => stdout.write(s) }, cols);

  let cfg = loadConfig(env);
  let settings = resolveSettings(cfg, env);
  // L05: фиксируем исходное состояние env ДО applySettingsToEnv — она
  // заполняет HARNESS_* значениями по умолчанию, и проверка «чистого
  // первого запуска» после заполнения срабатывать уже не могла.
  const providerEnvOrigin = env["HARNESS_PROVIDER"];
  const persist = (patch: HarnessConfig): void => {
    const next = { ...cfg, ...patch };
    saveConfig(next, env);
    cfg = next;
  };
  function resolve(next: ResolvedSettings) {
    const runtime = { ...env };
    applySettingsToEnv(next, runtime);
    return resolveProviderFromEnv(runtime);
  }
  let resolved: ResolvedProvider = await resolve(settings);
  let switching = false;
  let closed = false;
  let finishSession!: () => void;
  const done = new Promise<void>((r) => {
    finishSession = r;
  });

  const tools = builtinTools();
  const history: string[] = [];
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
  let lastUsage: {
    promptTokens?: number;
    completionTokens?: number;
    elapsedMs?: number;
  } = {};
  // Текст уже прозвучавшего стриминга текущего сегмента: финальный ответ
  // повторно не печатаем (иначе дублирование).
  let streamedSegment = "";

  let sessionAgent: Agent;
  let activeTurn: Promise<void> | null = null;

  function makeAgent(): Agent {
    return new Agent(resolved.provider, tools, {
      cwd: process.cwd(),
      contextTokens: settings.contextTokens ?? resolved.contextTokens,
      tokenCounter: resolved.counter,
      maxSteps: settings.maxSteps,
      onEvent,
      confirm: confirmGate,
    });
  }

  const onEvent = (e: AgentEvent): void => {
    switch (e.type) {
      case "step":
        lastUsage = {};
        break;
      case "text_delta":
        renderer.reasoningClose();
        streamedSegment += e.text;
        renderer.streamDelta(e.text);
        break;
      case "tool_call":
        taskToolCalls += 1;
        streamedSegment = "";
        renderer.reasoningClose();
        renderer.toolCall(e.name, e.arguments);
        break;
      case "tool_result":
        streamedSegment = "";
        renderer.toolResult(e.name, e.ok, e.result);
        break;
      case "tool_parse_error":
        renderer.toolParseError(e.name, e.error);
        break;
      case "reasoning":
        renderer.reasoningDelta(e.text);
        break;
      case "usage":
        lastUsage = {
          promptTokens: e.promptTokens,
          completionTokens: e.completionTokens,
          elapsedMs: e.elapsedMs,
        };
        break;
    }
  };

  sessionAgent = makeAgent();

  const editor = new LineEditor(stdin, stdout, {
    history,
    onSubmit: (text) => {
      if (pendingConfirm) {
        // Решение принимает сам гейт: неизвестный ответ — повтор вопроса,
        // pendingConfirm остаётся установленным.
        pendingConfirm(text);
        return;
      }
      if (/^\/(?:exit|quit)(?:\s|$)/i.test(text.trim())) {
        shutdown(0);
        return;
      }
      if (switching || wiz?.loading) {
        renderer.system(
          "Подключение ещё не завершено. Повторите ввод после завершения.",
          "yellow",
        );
        editor.setValue("");
        return;
      }
      void handleLine(text).catch((error) => {
        if (closed) return;
        renderer.system(
          `[ошибка] ${error instanceof Error ? error.message : String(error)}`,
          "yellow",
        );
        editor.setValue("");
      });
    },
    onCancel: () => {
      // Esc/Ctrl+C: мастер отменяется возвратом в чат (терминал не ломается);
      // во время генерации/подтверждения — прерывание запроса; иначе — выход.
      if (sessionState === "wizard") {
        wiz?.loading?.abort();
        wiz = null;
        mode = "chat";
        sessionState = "idle";
        editor.exitWizardMode();
        editor.exitMaskMode(); // баг 1: если отменили на шаге ключа — снять маску
        renderer.system(
          "(мастер отменён — выбрать бэкенд/модель можно через /model)",
          "gray",
        );
        return;
      }
      if (
        (sessionState === "generating" || sessionState === "confirming") &&
        controller
      ) {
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
  });

  let pendingConfirm: ((answer: string) => void) | null = null;
  let confirmFinish: ((allowed: boolean) => void) | null = null;

  function shutdown(code: number): void {
    if (closed) return;
    closed = true;
    wiz?.loading?.abort();
    wiz = null;
    controller?.abort();
    stdout.off?.("resize", onResize);
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interruptProcess);
    editor.stop();
    const draining = activeTurn;
    if (draining) void draining.then(finishSession, finishSession);
    else finishSession();
    if (io.onExit) io.onExit(code);
    else {
      process.exitCode = code;
      stdin.pause();
    }
  }

  function terminate(): void { shutdown(143); }
  function interruptProcess(): void { shutdown(130); }

  async function handleLine(raw: string): Promise<void> {
    const text = raw.trim();
    // Мастер раньше проверки на пустоту: пустой Enter в шагах URL/модели —
    // подтверждение значения по умолчанию. Ввод мастера (включая ключ) в
    // историю не попадает.
    if (mode === "wizard") {
      const current = wiz;
      await wizardStep(text);
      if (current === wiz || (!wiz && !current?.loading)) editor.setValue("");
      return;
    }
    if (!text) {
      editor.setValue("");
      return;
    }
    if (text.startsWith("/")) {
      // Команды и /set (который может нести apiKey) в историю не пишем.
      await runCommand(text);
      editor.setValue("");
      return;
    }
    // Новый агент-ход во время генерации не запускаем: текущий ответ ещё
    // пишется; пользователь может прервать его Ctrl+C. Отклонённые запросы
    // в историю тоже не добавляем. (L07: активен единственный send().)
    if (sessionState !== "idle") {
      renderer.system(
        "(генерация идёт — дождитесь окончания или прервите Ctrl+C)",
        "gray",
      );
      editor.setValue("");
      return;
    }
    editor.addHistory(raw);
    const turn = runAgentTurn(text);
    activeTurn = turn;
    try {
      await turn;
    } finally {
      if (activeTurn === turn) activeTurn = null;
    }
    editor.setValue("");
  }

  async function runAgentTurn(text: string): Promise<void> {
    renderer.user(text);
    // Пока рендерер пишет поток, редактор заморожен: общий курсор не делится.
    editor.freeze();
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
      renderer.reasoningClose();
      renderer.endStream();
      // Печатать только то, что НЕ прозвучало стримингом (служебные ответы).
      if (answer && answer !== streamedSegment) {
        if (streamedSegment && !streamedSegment.endsWith("\n"))
          renderer.blank();
        renderer.streamDelta(
          answer.endsWith("\n") ? answer.slice(0, -1) : answer,
        );
        renderer.endStream();
      }
    } catch (err) {
      renderer.waiting(false);
      renderer.reasoningClose();
      renderer.endStream();
      const msg = err instanceof Error ? err.message : String(err);
      renderer.system(
        err instanceof Error && err.name === "AbortError"
          ? "[прервано]"
          : `[ошибка] ${msg}`,
        "yellow",
      );
    } finally {
      agent.opts.signal = undefined;
      sessionState = "idle";
      controller = null;
      renderer.stats({
        model: settings.model ?? resolved.provider.name,
        contextUsed: lastUsage.promptTokens,
        contextTotal: settings.contextTokens ?? resolved.contextTokens,
        speed:
          lastUsage.completionTokens !== undefined && lastUsage.elapsedMs
            ? lastUsage.completionTokens / (lastUsage.elapsedMs / 1000)
            : undefined,
        toolCalls: taskToolCalls,
        elapsedMs: Date.now() - taskStart,
      });
      renderer.blank();
      editor.setValue("");
      editor.unfreeze();
    }
  }

  // ---- гейт подтверждения run_shell: чистый видимый ввод (L28–L29) ----
  async function confirmGate(name: string, argsText: string): Promise<boolean> {
    if (name !== "run_shell") return true;
    if (controller?.signal.aborted) return false;
    sessionState = "confirming";
    // Полный текст команды (без обрезки в 200 символов) и подсказка ответов.
    renderer.system(`выполнить? ${argsText}`, "yellow");
    renderer.system(
      "(да/y — выполнить, нет/n или пустой Enter — отказать, Ctrl+C — отменить)",
      "gray",
    );
    editor.enterConfirmMode();
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (allowed: boolean): void => {
        if (settled) return;
        settled = true;
        controller?.signal.removeEventListener("abort", onAbort);
        pendingConfirm = null;
        confirmFinish = null;
        // Ход ещё идёт (confirming → generating); редактор снова заморожен —
        // иначе ввод слился бы с потоком ответа.
        sessionState = "generating";
        editor.exitConfirmMode(true);
        resolve(allowed);
      };
      const onAbort = (): void => finish(false);
      controller?.signal.addEventListener("abort", onAbort, { once: true });
      confirmFinish = finish;
      pendingConfirm = (answer: string): void => {
        const decision = parseConfirmAnswer(answer);
        if (decision === "unknown") {
          renderer.system(
            `неизвестный ответ: «${answer.trim()}» — ответьте да/y, нет/n или оставьте строку пустой`,
            "yellow",
          );
          editor.setValue("");
          return;
        }
        finish(decision === "allow");
      };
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
        cmd === "reset" || cmd === "model" || cmd === "set" || cmd === "clear";
      if (mutating) {
        renderer.system(
          "(генерация идёт — дождитесь окончания или прервите Ctrl+C)",
          "gray",
        );
        return;
      }
    }
    switch (cmd) {
      case "help":
        renderer.system(HELP);
        break;
      case "clear":
        // Экран очищается, но не остаётся голым: компактная панель
        // возвращает контекст (модель, cwd, сервер) над промтом.
        renderer.clear();
        renderer.banner(bannerInfo());
        break;
      case "reset":
        sessionAgent.reset();
        renderer.reset();
        lastUsage = {};
        streamedSegment = "";
        renderer.system("(контекст сброшен)", "gray");
        break;
      case "exit":
      case "quit":
        shutdown(0);
        break;
      case "reasoning":
        persist({ reasoningExpanded: !settings.reasoningExpanded });
        settings.reasoningExpanded = !settings.reasoningExpanded;
        renderer.setReasoningExpanded(settings.reasoningExpanded);
        renderer.system(
          settings.reasoningExpanded
            ? "(reasoning раскрывается)"
            : "(reasoning сворачивается)",
          "gray",
        );
        break;
      case "tools":
        renderer.printLastFullResult();
        break;
      case "history":
        renderer.system(
          history
            .slice(-20)
            .map((h, i) => `${i + 1}. ${h}`)
            .join("\n") || "(история пуста)",
          "gray",
        );
        break;
      case "status":
        renderer.system(statusText());
        break;
      case "model":
        startWizard();
        break;
      case "set": {
        const [key, ...valRest] = rest;
        const value = valRest.join(" ");
        if (!key || !value) {
          renderer.system(
            "/set ключ значение: baseUrl | model | apiKey | contextTokens",
            "yellow",
          );
          break;
        }
        await applySet(key, value);
        break;
      }
      default:
        renderer.system(
          `неизвестная команда: /${cmd} (/help — список)`,
          "yellow",
        );
    }
  }

  async function switchProvider(
    next: ResolvedSettings,
    patch: HarnessConfig,
    draft?: WizardState,
  ): Promise<boolean> {
    switching = true;
    try {
      const candidate = await resolve(next);
      if (closed || (draft && wiz !== draft)) return false;
      persist(patch);
      const sameServer = sameServerOrigin(settings.baseUrl, next.baseUrl);
      const previous = sessionAgent;
      settings = next;
      resolved = candidate;
      sessionAgent = makeAgent();
      if (sameServer) sessionAgent.history = previous.history;
      else {
        renderer.reset();
        renderer.system("(сервер сменился — контекст сброшен)", "gray");
      }
      lastUsage = {};
      return true;
    } finally {
      switching = false;
    }
  }

  async function applySet(key: string, value: string): Promise<void> {
    const next = { ...settings };
    const patch: HarnessConfig = {};
    switch (key) {
      case "baseUrl": {
        const newUrl = normalizeBaseUrl(value);
        const oldUrl = settings.baseUrl;
        patch.baseUrl = next.baseUrl = newUrl;
        next.baseUrlSource = "config";
        if (!sameServerOrigin(resolveSettings(cfg, {}).baseUrl, newUrl))
          patch.apiKey = undefined;
        // Баг 3: смена сервера — сохранённый ключ не должен уйти другому серверу.
        if (!sameServerOrigin(oldUrl, newUrl)) {
          next.apiKey = undefined;
          patch.apiKey = undefined;
        }
        break;
      }
      case "model":
        patch.model = next.model = value;
        break;
      case "apiKey":
        patch.apiKey = next.apiKey = value;
        patch.baseUrl = next.baseUrl;
        break;
      case "contextTokens":
        next.contextDisabled = false;
        patch.contextTokens = next.contextTokens = /^(0|auto)$/i.test(value)
          ? undefined
          : positiveInteger(value, key);
        break;
      default:
        renderer.system(`неизвестный ключ: ${key}`, "yellow");
        return;
    }
    if (!(await switchProvider(next, patch))) return;
    if ("apiKey" in patch && !patch.apiKey)
      renderer.system("(сохранённый API-ключ сброшен)", "yellow");
    renderer.system("(сохранено в конфиг; провайдер пересоздан)", "gray");
  }

  function statusText(): string {
    const used = lastUsage.promptTokens;
    const total = settings.contextTokens ?? resolved.contextTokens;
    const ctx =
      used === undefined
        ? "—"
        : total === undefined
          ? `${used} ток. (окно неизвестно)`
          : `${used}/${total} ток.`;
    return [
      `бэкенд: ${settings.backend}`,
      `сервер: ${settings.baseUrl} (${settings.baseUrlSource})`,
      `модель: ${settings.model ?? resolved.provider.name}`,
      `cwd: ${process.cwd()}`,
      `контекст: ${ctx}`,
      `соединение: ${resolved.note}`,
    ].join("\n");
  }

  // ---- мастер первого запуска и /model ----
  interface WizardState {
    loading?: AbortController;
    apiKey?: string;
    backend?: string;
    stage: "backend" | "url" | "key" | "models" | "manual-id";
    url: string;
    ids: string[];
    /** Облачный OpenAI-compatible (бэкенд 3): API-ключ спрашиваем до списка моделей. */
    needsKey: boolean;
  }
  let wiz: WizardState | null = null;

  function startWizard(): void {
    wiz = { stage: "backend", url: "", ids: [], needsKey: false };
    mode = "wizard";
    sessionState = "wizard";
    // Пустой Enter в шагах мастера принимает значение по умолчанию (L05).
    editor.enterWizardMode();
    renderer.system(
      "бэкенд: 1) LM Studio (:1234)  2) llama.cpp (:8080)  3) другой OpenAI-compatible",
    );
  }

  /** Финализация: сохранить модель/бэкенд, пересоздать провайдера (история сохраняется). */
  async function finishWizard(id: string): Promise<void> {
    if (!wiz) return;
    const patch: HarnessConfig = {
      model: id,
      baseUrl: wiz.url,
      backend: wiz.backend!,
    };
    if (wiz.needsKey) patch.apiKey = wiz.apiKey;
    else if (!sameServerOrigin(resolveSettings(cfg, {}).baseUrl, wiz.url))
      patch.apiKey = undefined;
    const next = {
      ...settings,
      backend: wiz.backend!,
      baseUrl: wiz.url,
      baseUrlSource: "config" as const,
      model: id,
      apiKey: wiz.apiKey,
    };
    if (!(await switchProvider(next, patch, wiz))) return;
    renderer.system(
      `(сохранено: ${settings.backend} @ ${settings.baseUrl}, модель ${id})`,
      "gray",
    );
    wiz = null;
    mode = "chat";
    sessionState = "idle";
    editor.exitWizardMode();
  }

  /**
   * Список моделей с сервера. Если GET /v1/models недоступен или пуст —
   * разрешаем ручной ввод ID модели (пункт 2), а не обрываем мастер.
   */
  async function fetchModelsOrManual(): Promise<void> {
    if (!wiz) return;
    renderer.system(`проверяю ${wiz.url} …`);
    let ids: string[] | null;
    let httpError: string | null = null;
    const draft = wiz;
    const loading = (draft.loading = new AbortController());
    try {
      // throwOnError: показываем пользователю настоящую HTTP-ошибку (пункт 6).
      ids = await listModels(draft.url, draft.apiKey, {
        throwOnError: true,
        signal: loading.signal,
      });
    } catch (err) {
      ids = null;
      httpError = err instanceof Error ? err.message : String(err);
    }
    if (draft !== wiz || loading.signal.aborted) return;
    draft.loading = undefined;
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
    renderer.system(
      "введите ID модели вручную (пустая строка не принимается):",
    );
  }

  async function wizardStep(text: string): Promise<void> {
    if (!wiz) return;
    if (wiz.stage === "backend") {
      // Пустой Enter принимает значение по умолчанию (L05): бэкенд 1 — LM Studio.
      const n = text.trim() === "" ? 1 : Number(text);
      if (n === 1)
        wiz = {
          stage: "url",
          url: "http://127.0.0.1:1234/v1",
          ids: [],
          needsKey: false,
        };
      else if (n === 2)
        wiz = {
          stage: "url",
          url: "http://127.0.0.1:8080/v1",
          ids: [],
          needsKey: false,
        };
      else if (n === 3)
        wiz = { stage: "url", url: "", ids: [], needsKey: true };
      else {
        renderer.system(
          "введите 1, 2 или 3 (пустой Enter — по умолчанию 1)",
          "yellow",
        );
        return;
      }
      wiz.backend = n === 1 ? "lmstudio" : "openai";
      renderer.system(`URL сервера (Enter — оставить ${wiz.url || "пусто"}):`);
      editor.setValue("");
      return;
    }
    if (wiz.stage === "url") {
      wiz.url = text.trim() || wiz.url;
      if (!wiz.url) {
        renderer.system("URL пуст — повторите", "yellow");
        return;
      }
      // Баг 3: другой сервер — сохранённый ключ не тащим (иначе он уйдёт чужому серверу).
      wiz.url = normalizeBaseUrl(wiz.url);
      wiz.apiKey = sameServerOrigin(settings.baseUrl, wiz.url)
        ? settings.apiKey
        : undefined;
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
      const key = text.trim();
      wiz.apiKey = key || undefined;
      wiz.stage = "manual-id";
      editor.exitMaskMode(); // баг 1: ввод ключа завершён — обычный видимый ввод
      await fetchModelsOrManual();
      return;
    }
    if (wiz.stage === "models") {
      // Пустая строка на выборе модели не принимается: значения по умолчанию
      // здесь нет (модель должна быть выбрана явно).
      if (!text.trim()) {
        renderer.system(
          "введите номер модели или её ID (пустая строка не принимается)",
          "yellow",
        );
        return;
      }
      const n = Number(text);
      if (
        Number.isFinite(n) &&
        (!Number.isInteger(n) || n < 1 || n > wiz.ids.length)
      ) {
        renderer.system("Укажите целый номер из списка", "yellow");
        return;
      }
      const id = Number.isFinite(n) ? wiz.ids[n - 1]! : text;
      await finishWizard(id);
      return;
    }
    // stage === "manual-id": ручной ввод ID, когда список моделей недоступен (пункт 2).
    if (!text.trim()) {
      renderer.system(
        "пустая строка не принимается — введите ID модели",
        "yellow",
      );
      return;
    }
    await finishWizard(text.trim());
  }

  renderer.setReasoningExpanded(settings.reasoningExpanded);
  const bannerInfo = () => ({
    name: "harness",
    version: "1.0.5 Legacy",
    model: settings.model ?? "(не выбрана)",
    cwd: process.cwd(),
    connection: `${resolved.note} · ${settings.baseUrl}`,
  });
  renderer.banner(bannerInfo());

  // Первый запуск без конфига и без env: мастер выбора бэкенда/модели.
  // L05: проверка — по исходному HARNESS_PROVIDER (запечатлённому до
  // applySettingsToEnv), иначе она срабатывала бы никогда.
  if (
    !settings.model &&
    settings.baseUrlSource === "default" &&
    providerEnvOrigin === undefined
  ) {
    renderer.system(
      "первый запуск: выберите бэкенд и модель (конфиг сохранится в ~/.harness/config.json)",
    );
    startWizard();
  }

  // Resize (L10): рендерер фиксирует незавершённую строку стриминга,
  // редактор перерисовывает блок с новой геометрией.
  function onResize(): void {
    renderer.onResize();
  }
  stdout.on?.("resize", onResize);

  process.on("SIGTERM", terminate);
  process.on("SIGINT", interruptProcess);
  editor.start();
  io.onReady?.();
  await done;
}
