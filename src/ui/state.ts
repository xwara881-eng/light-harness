// F03: Единое состояние приложения Light Harness 1.0.
// Централизует workspace, сессию, провайдера, модель, режим и генерацию.
// Ядро отдаёт события (AgentEvent), UI не меняет внутреннюю историю напрямую.

import type { AgentEvent } from "../agent/loop.ts";
import type { Provider } from "../types.ts";
import type { ResolvedSettings, HarnessConfig, ProviderConfig } from "./config.ts";

/** Состояние сессии: активен ровно один agent.send(). */
export type SessionState = "idle" | "generating" | "confirming" | "wizard";

/** Режим интерфейса: чат или мастер первого запуска. */
export type UIMode = "chat" | "wizard";

/** Информация о текущей сессии. */
export interface SessionInfo {
  id: string; // уникальный идентификатор (timestamp + random)
  workspace: string; // корень рабочей области (cwd)
  history: string[]; // история пользовательских запросов
  contextTokens?: number; // окно контекста (если задано)
  createdAt: number; // Unix timestamp создания
}

/** Состояние генерации: отправка запроса и обработка ответа. */
export interface GenerationState {
  active: boolean; // идёт ли агентный цикл
  step: number; // текущий шаг цикла (1..maxSteps)
  streamedText: string; // уже прозвучавший текст (для предотвращения дублирования)
  toolCalls: number; // число вызовов инструментов за задачу
  lastUsage?: {
    promptTokens?: number;
    completionTokens?: number;
    elapsedMs?: number;
  };
}

/** Состояние провайдера и модели. */
export interface ProviderState {
  active: string; // имя активного провайдера (из cfg.activeProvider)
  providers: Record<string, ProviderConfig>; // все настроенные провайдеры
  model?: string; // текущая модель
  baseUrl?: string; // URL сервера
  backend?: string; // llama.cpp | lmstudio | openai
}

/** События состояния приложения (для подписки UI). */
export type AppStateEvent =
  | { type: "session_start"; session: SessionInfo }
  | { type: "session_reset" }
  | { type: "generation_start" }
  | { type: "generation_end" }
  | { type: "confirm_request"; name: string; argsText: string }
  | { type: "confirm_response"; allowed: boolean }
  | { type: "provider_change"; provider: string }
  | { type: "model_change"; model?: string }
  | { type: "mode_change"; mode: UIMode }
  | { type: "agent_event"; event: AgentEvent };

/** Обработчик события состояния. */
export type AppStateHandler = (event: AppStateEvent) => void;

/**
 * Единое состояние приложения.
 * Инварианты:
 * - Во время `generating`/`confirming` ввод отклоняется (кроме гейта)
 * - Команды, меняющие провайдера, запрещены во время генерации
 * - Ровно один активный agent.send()
 */
export class AppState {
  private session: SessionInfo;
  private generation: GenerationState;
  private provider: ProviderState;
  private mode: UIMode = "chat";
  private sessionState: SessionState = "idle";
  private settings: ResolvedSettings;
  private config: HarnessConfig;
  private handlers: AppStateHandler[] = [];

  constructor(settings: ResolvedSettings, config: HarnessConfig) {
    this.settings = settings;
    this.config = config;
    this.session = {
      id: `session_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      workspace: process.cwd(),
      history: [],
      contextTokens: settings.contextTokens,
      createdAt: Date.now(),
    };
    this.generation = {
      active: false,
      step: 0,
      streamedText: "",
      toolCalls: 0,
    };
    this.provider = {
      active: settings.activeProvider ?? "default",
      providers: config.providers ?? {},
      model: settings.model,
      baseUrl: settings.baseUrl,
      backend: settings.backend,
    };
  }

  // === Публичные геттеры ===

  getSession(): SessionInfo {
    return { ...this.session };
  }

  getGeneration(): GenerationState {
    return { ...this.generation };
  }

  getProvider(): ProviderState {
    return { ...this.provider };
  }

  getMode(): UIMode {
    return this.mode;
  }

  getSessionState(): SessionState {
    return this.sessionState;
  }

  getSettings(): ResolvedSettings {
    return { ...this.settings };
  }

  getConfig(): HarnessConfig {
    return { ...this.config };
  }

  // === Подписка на события ===

  on(handler: AppStateHandler): () => void {
    this.handlers.push(handler);
    return () => {
      const idx = this.handlers.indexOf(handler);
      if (idx !== -1) this.handlers.splice(idx, 1);
    };
  }

  private emit(event: AppStateEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch (err) {
        // Ошибка в обработчике не должна ломать состояние
        console.error("[AppState] ошибка в обработчике события:", err);
      }
    }
  }

  // === Управление сессией ===

  startSession(workspace?: string): void {
    this.session = {
      id: `session_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      workspace: workspace ?? process.cwd(),
      history: [],
      contextTokens: this.settings.contextTokens,
      createdAt: Date.now(),
    };
    this.emit({ type: "session_start", session: this.getSession() });
  }

  resetSession(): void {
    this.session.history = [];
    this.generation = { active: false, step: 0, streamedText: "", toolCalls: 0 };
    this.sessionState = "idle";
    this.emit({ type: "session_reset" });
  }

  addToHistory(text: string): void {
    this.session.history.push(text);
    // Ограничиваем историю (максимум 100 записей)
    if (this.session.history.length > 100) {
      this.session.history = this.session.history.slice(-100);
    }
  }

  // === Управление генерацией ===

  startGeneration(): void {
    if (this.sessionState !== "idle") {
      throw new Error(`нельзя начать генерацию в состоянии ${this.sessionState}`);
    }
    this.sessionState = "generating";
    this.generation = {
      active: true,
      step: 0,
      streamedText: "",
      toolCalls: 0,
    };
    this.emit({ type: "generation_start" });
  }

  endGeneration(): void {
    this.sessionState = "idle";
    this.generation.active = false;
    this.emit({ type: "generation_end" });
  }

  updateGeneration(update: Partial<GenerationState>): void {
    Object.assign(this.generation, update);
  }

  // === Управление подтверждением ===

  requestConfirm(name: string, argsText: string): void {
    this.sessionState = "confirming";
    this.emit({ type: "confirm_request", name, argsText });
  }

  respondConfirm(allowed: boolean): void {
    this.sessionState = "generating"; // возвращаемся в генерацию
    this.emit({ type: "confirm_response", allowed });
  }

  // === Управление провайдером ===

  setProvider(name: string, providerConfig?: ProviderConfig): void {
    this.provider.active = name;
    if (providerConfig) {
      this.provider.providers[name] = providerConfig;
    }
    this.emit({ type: "provider_change", provider: name });
  }

  setModel(model?: string): void {
    this.provider.model = model;
    this.settings.model = model;
    this.emit({ type: "model_change", model });
  }

  updateSettings(settings: Partial<ResolvedSettings>): void {
    Object.assign(this.settings, settings);
    if (settings.model !== undefined) this.provider.model = settings.model;
    if (settings.baseUrl !== undefined) this.provider.baseUrl = settings.baseUrl;
    if (settings.backend !== undefined) this.provider.backend = settings.backend;
  }

  // === Управление режимом ===

  setMode(mode: UIMode): void {
    this.mode = mode;
    this.sessionState = mode === "wizard" ? "wizard" : "idle";
    this.emit({ type: "mode_change", mode });
  }

  // === Обработка событий агента ===

  handleAgentEvent(event: AgentEvent): void {
    switch (event.type) {
      case "step":
        this.generation.step = event.n;
        break;
      case "text_delta":
        this.generation.streamedText += event.text;
        break;
      case "tool_call":
        this.generation.toolCalls++;
        this.generation.streamedText = ""; // сбрасываем после tool-call
        break;
      case "usage":
        this.generation.lastUsage = {
          promptTokens: event.promptTokens ?? this.generation.lastUsage?.promptTokens,
          completionTokens: event.completionTokens ?? this.generation.lastUsage?.completionTokens,
          elapsedMs: event.elapsedMs ?? this.generation.lastUsage?.elapsedMs,
        };
        break;
    }
    this.emit({ type: "agent_event", event });
  }

  // === Валидация состояния ===

  canAcceptInput(): boolean {
    return this.sessionState === "idle" || this.sessionState === "wizard";
  }

  canMutateProvider(): boolean {
    return this.sessionState === "idle" || this.sessionState === "wizard";
  }

  isGenerating(): boolean {
    return this.sessionState === "generating" || this.sessionState === "confirming";
  }
}