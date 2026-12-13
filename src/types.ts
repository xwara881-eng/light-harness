// Общие типы харнесса. Форма сообщений — OpenAI-совместимая,
// чтобы один адаптер обслуживал и Strata, и llama.cpp, и LM Studio.

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  /** Аргументы как есть от модели: строка JSON (часто кривая) или уже объект. */
  arguments: unknown;
}

export interface ChatMessage {
  role: Role;
  content: string | null;
  /** Только у assistant-сообщений с вызовами инструментов. */
  tool_calls?: ToolCall[];
  /** Только у tool-сообщений. */
  tool_call_id?: string;
  name?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema параметров. */
  parameters: Record<string, unknown>;
}

export interface ToolContext {
  /** Корень рабочей области; все файловые инструменты confined в него. */
  cwd: string;
  /** Сигнал отмены: инструменты обязаны его уважать (run_shell убивает процесс). */
  signal?: AbortSignal;
}

export interface Tool {
  spec: ToolSpec;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
}

export interface ProviderResponse {
  incomplete?: boolean;
  content: string | null;
  tool_calls: ToolCall[];
  /** finish_reason от сервера: "stop" | "length" | "tool_calls" | … */
  finishReason?: string;
  /** Расход токенов, если сервер его сообщил. */
  usage?: TokenUsage;
  /** Текст рассуждений (reasoning-дельты), если сервер их отдаёт отдельно. */
  reasoning?: string;
}

export interface ChatOptions {
  signal?: AbortSignal;
  /** Вызывается на каждый дельта-текст при стриминге. */
  onText?: (delta: string) => void;
}

export interface Provider {
  maxTokens?: number;
  name: string;
  chat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOptions,
  ): Promise<ProviderResponse>;
}
