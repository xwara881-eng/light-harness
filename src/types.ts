// Общие типы харнесса. Форма сообщений — OpenAI-совместимая,
// чтобы один адаптер обслуживал и Strata, и llama.cpp, и LM Studio.

export type Role = "system" | "user" | "assistant" | "tool";

/** Режим протокола API (спецификация Responses API): auto по умолчанию. */
export type ApiProtocol = "chat-completions" | "responses" | "auto";

export interface ToolCall {
  id: string;
  name: string;
  /** Аргументы как есть от модели: строка JSON (часто кривая) или уже объект. */
  arguments: unknown;
}

export interface ImageAttachment {
  name: string;
  dataUrl: string;
  bytes: number;
  estimatedTokens?: number;
}

export interface ChatMessage {
  role: Role;
  content: string | null;
  /** Только в памяти открытого чата. В запрос попадают только данные изображения. */
  images?: readonly ImageAttachment[];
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

export interface SearchFreshness {
  today: string;
  since: string;
  newestFirst?: boolean;
  catalog?: { ceiling: number; denseOnly: boolean };
  inheritedQuestion?: string;
}

export type WebPageCache = Map<string, { source: string; text: string; pdf: boolean }>;

export interface ToolContext {
  /** Корень рабочей области; все файловые инструменты confined в него. */
  cwd: string;
  /** Сигнал отмены: инструменты обязаны его уважать (run_shell убивает процесс). */
  signal?: AbortSignal;
  searchFreshness?: SearchFreshness;
  /** Research keeps a bounded source extract outside the tool message. */
  fullWebResult?: boolean;
  /** Parsed public pages shared only by tool calls within a single user turn. */
  webPages?: WebPageCache;
  onShellExit?: (code: number | null) => void;
}

export interface Tool {
  spec: ToolSpec;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** Суммарные токены (usage.total_tokens Responses API), если сервер сообщил. */
  totalTokens?: number;
}

export interface ProviderResponse {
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
  toolChoice?: "required";
  /** Вызывается на каждый дельта-текст при стриминге. */
  onText?: (delta: string) => void;
}

export interface Provider {
  name: string;
  chat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOptions,
  ): Promise<ProviderResponse>;
}
