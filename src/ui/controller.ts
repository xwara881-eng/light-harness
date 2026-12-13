// F04: Единый контроллер ввода/отрисовки и lifecycle для Light Harness 1.0.
// Координирует LineEditor, Renderer и AppState; исключает параллельные запросы,
// конфликтующие обработчики клавиатуры, утечки таймеров и слушателей.

import type { AppState } from "./state.ts";
import type { LineEditor } from "./editor.ts";
import type { Renderer } from "./render.ts";
import type { AgentEvent } from "../agent/loop.ts";

/** Состояние контроллера: активен ли ввод, идёт ли генерация. */
export interface ControllerState {
  inputEnabled: boolean; // можно ли вводить текст
  generationActive: boolean; // идёт ли агентный цикл
  confirmPending: boolean; // ждём ответа на подтверждение
  rawMode: boolean; // включён ли raw mode (TTY)
}

/** Обработчик выхода из приложения. */
export type ExitHandler = (code: number) => void;

/**
 * Контроллер ввода/отрисовки и lifecycle.
 * Инварианты:
 * - Ровно один активный agent.send() (проверяется через AppState)
 * - Все таймеры/слушатели освобождаются в stop()
 * - Raw-mode снимается при любом исходе (ошибка, Ctrl+C, EOF)
 * - Нет параллельных запросов: ввод отклоняется во время генерации
 */
export class InputController {
  private appState: AppState;
  private editor: LineEditor;
  private renderer: Renderer;
  private state: ControllerState;
  private exitHandler?: ExitHandler;
  private abortController: AbortController | null = null;
  private cleanupFns: Array<() => void> = [];

  constructor(appState: AppState, editor: LineEditor, renderer: Renderer) {
    this.appState = appState;
    this.editor = editor;
    this.renderer = renderer;
    this.state = {
      inputEnabled: true,
      generationActive: false,
      confirmPending: false,
      rawMode: false,
    };

    // Подписка на события AppState
    this.appState.on((event) => this.handleAppStateEvent(event));
  }

  /** Установить обработчик выхода. */
  onExit(handler: ExitHandler): void {
    this.exitHandler = handler;
  }

  /** Запустить контроллер: включить raw mode, начать слушать ввод. */
  start(): void {
    this.editor.start();
    this.state.rawMode = true;
    this.state.inputEnabled = true;

    // Обработчик resize терминала
    const onResize = (): void => {
      this.renderer.onResize();
    };
    process.stdout.on("resize", onResize);
    this.cleanupFns.push(() => process.stdout.off("resize", onResize));

    // Обработчик SIGINT (Ctrl+C)
    const onSigint = (): void => {
      this.handleCancel();
    };
    process.on("SIGINT", onSigint);
    this.cleanupFns.push(() => process.off("SIGINT", onSigint));
  }

  /** Остановить контроллер: выключить raw mode, освободить ресурсы. */
  stop(): void {
    this.editor.stop();
    this.state.rawMode = false;
    this.state.inputEnabled = false;

    // Освободить все слушатели и таймеры
    for (const fn of this.cleanupFns) {
      try {
        fn();
      } catch (err) {
        console.error("[InputController] ошибка при освобождении ресурса:", err);
      }
    }
    this.cleanupFns = [];

    // Отменить активный запрос, если есть
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  /** Обработать событие состояния приложения. */
  private handleAppStateEvent(event: any): void {
    switch (event.type) {
      case "generation_start":
        this.onGenerationStart();
        break;
      case "generation_end":
        this.onGenerationEnd();
        break;
      case "confirm_request":
        this.onConfirmRequest(event.name, event.argsText);
        break;
      case "confirm_response":
        this.onConfirmResponse(event.allowed);
        break;
      case "mode_change":
        this.onModeChange(event.mode);
        break;
    }
  }

  /** Генерация началась: заморозить редактор, показать индикатор. */
  private onGenerationStart(): void {
    this.state.generationActive = true;
    this.state.inputEnabled = false;
    this.editor.freeze();
    this.renderer.waiting(true);
    this.abortController = new AbortController();
  }

  /** Генерация завершилась: разморозить редактор, скрыть индикатор. */
  private onGenerationEnd(): void {
    this.state.generationActive = false;
    this.state.inputEnabled = true;
    this.state.confirmPending = false;
    this.editor.unfreeze();
    this.renderer.waiting(false);
    this.renderer.endStream();
    this.abortController = null;
  }

  /** Запрошено подтверждение (run_shell): показать вопрос, включить ввод. */
  private onConfirmRequest(name: string, argsText: string): void {
    this.state.confirmPending = true;
    this.state.inputEnabled = true; // ввод разрешён для ответа на подтверждение
    this.editor.enterConfirmMode();
    this.renderer.system(`выполнить? ${argsText}`, "yellow");
    this.renderer.system("(да/y — выполнить, нет/n или пустой Enter — отказать, Ctrl+C — отменить)", "gray");
  }

  /** Получен ответ на подтверждение: выйти из режима подтверждения. */
  private onConfirmResponse(allowed: boolean): void {
    this.state.confirmPending = false;
    this.editor.exitConfirmMode(true);
    // Возвращаемся в генерацию: редактор снова заморожен
    this.state.inputEnabled = false;
    this.editor.freeze();
  }

  /** Смена режима (chat ↔ wizard). */
  private onModeChange(mode: "chat" | "wizard"): void {
    if (mode === "wizard") {
      this.editor.enterWizardMode();
      this.state.inputEnabled = true;
    } else {
      this.editor.exitWizardMode();
      this.state.inputEnabled = !this.state.generationActive;
    }
  }

  /** Отмена запроса (Ctrl+C во время генерации). */
  handleCancel(): void {
    // Проверяем подтверждение ПЕРЕД генерацией: если ждём ответ — отменяем его
    if (this.state.confirmPending) {
      this.state.confirmPending = false;
      this.editor.exitConfirmMode(true);
      this.appState.respondConfirm(false);
      return;
    }

    if (this.state.generationActive && this.abortController) {
      // Прерываем активный запрос
      this.abortController.abort();
      this.renderer.system("[прервано]", "yellow");
      return;
    }

    if (this.appState.getMode() === "wizard") {
      // Отмена мастера: возврат в чат
      this.appState.setMode("chat");
      this.renderer.system("(мастер отменён — выбрать бэкенд/модель можно через /model)", "gray");
      return;
    }

    // В простое: выход из приложения
    this.exit(0);
  }

  /** Обработка ввода пользователя (вызывается из LineEditor.onSubmit). */
  async handleInput(text: string): Promise<void> {
    const trimmed = text.trim();

    // Во время генерации ввод отклоняется (кроме подтверждения)
    if (!this.state.inputEnabled && !this.state.confirmPending) {
      this.renderer.system("(генерация идёт — дождитесь окончания или прервите Ctrl+C)", "gray");
      return;
    }

    // Если ждём подтверждения — передаём ответ гейту
    if (this.state.confirmPending) {
      const decision = this.parseConfirmAnswer(trimmed);
      if (decision === "unknown") {
        this.renderer.system(
          `неизвестный ответ: «${trimmed}» — ответьте да/y, нет/n или оставьте строку пустой`,
          "yellow",
        );
        return;
      }
      this.appState.respondConfirm(decision === "allow");
      return;
    }

    // Пустой ввод игнорируем
    if (!trimmed) {
      return;
    }

    // Команды (начинаются с /)
    if (trimmed.startsWith("/")) {
      await this.handleCommand(trimmed);
      return;
    }

    // Обычный запрос: проверяем состояние и отправляем агенту
    if (!this.appState.canAcceptInput()) {
      this.renderer.system("(генерация идёт — дождитесь окончания или прервите Ctrl+C)", "gray");
      return;
    }

    this.appState.addToHistory(trimmed);
    await this.runAgentTurn(trimmed);
  }

  /** Обработка slash-команд. */
  private async handleCommand(text: string): Promise<void> {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);

    // Команды, меняющие провайдера, запрещены во время генерации
    const mutating = ["reset", "model", "set", "clear", "provider", "import-opencode"];
    if (this.appState.isGenerating() && mutating.includes(cmd)) {
      this.renderer.system("(генерация идёт — дождитесь окончания или прервите Ctrl+C)", "gray");
      return;
    }

    switch (cmd) {
      case "help":
        this.showHelp();
        break;
      case "clear":
        this.renderer.clear();
        this.showBanner();
        break;
      case "reset":
        this.appState.resetSession();
        this.renderer.system("(контекст сброшен)", "gray");
        break;
      case "exit":
      case "quit":
        this.exit(0);
        break;
      case "status":
        this.showStatus();
        break;
      // Остальные команды (/model, /set, /providers, ...) — заготовка для этапа 5
      default:
        this.renderer.system(`неизвестная команда: /${cmd} (/help — список)`, "yellow");
    }
  }

  /** Запустить агентный ход. */
  private async runAgentTurn(text: string): Promise<void> {
    this.renderer.user(text);
    this.appState.startGeneration();

    try {
      // Здесь будет вызов agent.send(text) — заготовка для интеграции с ядром
      // Пока что имитируем завершение генерации
      await new Promise((resolve) => setTimeout(resolve, 100));
      this.appState.endGeneration();
    } catch (err) {
      this.appState.endGeneration();
      const msg = err instanceof Error ? err.message : String(err);
      this.renderer.system(`[ошибка] ${msg}`, "yellow");
    }
  }

  /** Разобрать ответ на подтверждение. */
  private parseConfirmAnswer(raw: string): "allow" | "deny" | "unknown" {
    const t = raw.trim().toLowerCase();
    if (t === "y" || t === "yes" || t === "да") return "allow";
    if (t === "" || t === "n" || t === "no" || t === "нет") return "deny";
    return "unknown";
  }

  /** Показать справку. */
  private showHelp(): void {
    const help = [
      "команды:",
      "  /help             — этот список",
      "  /clear            — очистить экран",
      "  /reset            — сбросить контекст сессии",
      "  /status           — подключение, модель, контекст",
      "  /exit             — выход (Ctrl+D на пустой строке)",
    ].join("\n");
    this.renderer.system(help);
  }

  /** Показать баннер. */
  private showBanner(): void {
    const session = this.appState.getSession();
    const provider = this.appState.getProvider();
    this.renderer.banner({
      name: "light-harness",
      version: "1.0",
      model: provider.model ?? "(не выбрана)",
      cwd: session.workspace,
      connection: `${provider.backend} @ ${provider.baseUrl}`,
    });
  }

  /** Показать статус. */
  private showStatus(): void {
    const settings = this.appState.getSettings();
    const provider = this.appState.getProvider();
    const generation = this.appState.getGeneration();

    const status = [
      `бэкенд: ${settings.backend}`,
      `сервер: ${settings.baseUrl} (${settings.baseUrlSource})`,
      `модель: ${provider.model ?? "(не выбрана)"}`,
      `cwd: ${this.appState.getSession().workspace}`,
      `состояние: ${this.appState.getSessionState()}`,
      `шаг: ${generation.step}`,
    ].join("\n");

    this.renderer.system(status);
  }

  /** Выйти из приложения. */
  private exit(code: number): void {
    this.stop();
    if (this.exitHandler) {
      this.exitHandler(code);
    } else {
      process.exit(code);
    }
  }

  /** Получить текущее состояние контроллера (для тестов). */
  getState(): ControllerState {
    return { ...this.state };
  }

  /** Проверить, активен ли ввод. */
  isInputEnabled(): boolean {
    return this.state.inputEnabled;
  }

  /** Проверить, идёт ли генерация. */
  isGenerating(): boolean {
    return this.state.generationActive;
  }
}