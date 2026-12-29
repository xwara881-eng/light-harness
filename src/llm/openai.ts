// OpenAI-совместимый провайдер: POST {baseUrl}/chat/completions.
// Поддерживает стриминг (SSE) с накоплением аргументов tool-call по чанкам
// и фолбэк на не-стрим, если сервер вернул обычный JSON.
// Работает со Strata, llama.cpp server, LM Studio, vLLM и ollama (/v1).

import type {
  ChatMessage,
  ChatOptions,
  Provider,
  ProviderResponse,
  TokenUsage,
  ToolSpec,
} from "../types.ts";
import { parseSSE } from "./sse.ts";
import { chatCompletionsUrl } from "./urls.ts";
import { wireMessage, wireTool } from "../agent/context.ts";

export interface OpenAICompatOptions {
  /** Например http://127.0.0.1:1234/v1 (включая /v1) или http://host:port */
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  /** По умолчанию true; при ошибке автоматически пробуем не-стрим. */
  stream?: boolean;
  /**
   * max_tokens НЕ отправляется, если не задан явно: ограничение должно
   * исходить от пользователя, а не от харнесса.
   */
  maxTokens?: number;
  idleTimeoutMs?: number;
  /** Доп. заголовки (Strata может требовать свои). */
  headers?: Record<string, string>;
}

interface ToolCallAcc {
  id?: string;
  name?: string;
  args: string;
}

export function createOpenAICompatProvider(
  opts: OpenAICompatOptions,
): Provider {
  // Нестандартные Base URL (завершающий слэш, отсутствие /v1, полный адрес
  // эндпоинта, пробелы по краю) нормализуются — путь склеивается корректно.
  const url = chatCompletionsUrl(opts.baseUrl);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(opts.headers ?? {}),
  };
  if (opts.apiKey) headers["authorization"] = `Bearer ${opts.apiKey}`;

  return {
    name: `openai-compat:${opts.model}`,
    maxTokens: opts.maxTokens,
    async chat(
      messages: ChatMessage[],
      tools: ToolSpec[],
      opts2: ChatOptions = {},
    ): Promise<ProviderResponse> {
      const baseBody: Record<string, unknown> = {
        model: opts.model,
        messages: messages.map(wireMessage),
      };
      if (tools.length) baseBody["tools"] = tools.map(wireTool);
      if (opts.temperature !== undefined)
        baseBody["temperature"] = opts.temperature;
      // max_tokens уходит только по явному запросу пользователя.
      if (opts.maxTokens !== undefined) baseBody["max_tokens"] = opts.maxTokens;

      if (opts2.signal?.aborted) {
        const err = new Error("запрос прерван");
        err.name = "AbortError";
        throw err;
      }

      const idle = new AbortController();
      const signal = opts2.signal
        ? AbortSignal.any([opts2.signal, idle.signal])
        : idle.signal;
      const timer = setTimeout(
        () => idle.abort(new Error("Сервер перестал отвечать")),
        opts.idleTimeoutMs ?? 180_000,
      );
      const post = async (stream: boolean): Promise<Response> => {
        timer.refresh();
        try {
          return await fetch(url, {
            method: "POST",
            headers,
            // stream_options.include_usage — просьба прислать usage в последнем
            // чанке; серверы без поддержки его игнорируют ( llama.cpp, LM Studio,
            // OpenAI-совместимые прокси). Без него токены в отчётах = 0.
            body: JSON.stringify(
              stream
                ? {
                    ...baseBody,
                    stream: true,
                    stream_options: { include_usage: true },
                  }
                : { ...baseBody, stream: false },
            ),
            signal,
            redirect: "error",
          });
        } catch (err) {
          if (isAbortError(err)) throw err; // отмена — не «сервер недоступен»
          throw new Error(`сервер недоступен (${url}): ${errMessage(err)}`);
        }
      };

      try {
        if (opts.stream === false)
          return await parseJsonResponse(await post(false), url, opts2, opts.apiKey);
        const resp = await post(true);
        const ct = resp.headers.get("content-type") ?? "";
        if (resp.ok && ct.includes("text/event-stream") && resp.body) {
          let received = false;
          try {
            return await streamChat(resp.body, { ...opts2, signal }, () => {
              received = true;
              timer.refresh();
            });
          } catch (error) {
            if (received || signal.aborted || isAbortError(error)) throw error;
            return await parseJsonResponse(await post(false), url, opts2, opts.apiKey);
          }
        }
        if (resp.ok) {
          // сервер проигнорировал stream:true и вернул обычный JSON
          return await parseJsonResponse(resp, url, opts2, opts.apiKey);
        }
        const text = await safeText(resp);
        if ([400, 422].includes(resp.status) && /stream/i.test(text)) {
          return await parseJsonResponse(await post(false), url, opts2, opts.apiKey);
        }
        throw new Error(
          `HTTP ${resp.status} ${resp.statusText} от ${url}: ${redact(text, opts.apiKey).slice(0, 300)}`,
        );
      } catch (err) {
        signal.throwIfAborted();
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/** Разбор обычного (не-стрим) ответа; текст отдаётся через onText одним куском. */
async function parseJsonResponse(
  resp: Response,
  url: string,
  opts2: ChatOptions,
  apiKey?: string,
): Promise<ProviderResponse> {
  if (!resp.ok) {
    const text = await safeText(resp);
    throw new Error(
      `HTTP ${resp.status} ${resp.statusText} от ${url}: ${redact(text, apiKey).slice(0, 300)}`,
    );
  }
  let json: {
    choices?: Array<{
      message?: {
        role?: string;
        content?: string | null;
        tool_calls?: unknown[];
        reasoning?: string | null;
        reasoning_content?: string | null;
      };
      finish_reason?: string | null;
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  try {
    json = (await resp.json()) as typeof json;
  } catch {
    throw new Error(`сервер вернул не-JSON ответ от ${url}`);
  }
  if (!json || typeof json !== "object") {
    throw new Error(`Некорректный ответ сервера: ${url}`);
  }
  if ((json as { error?: unknown }).error !== undefined) {
    const detail = redact(JSON.stringify((json as { error: unknown }).error), apiKey).slice(0, 300);
    throw new Error(`Ошибка сервера: ${detail}`);
  }
  const choice = json?.choices?.[0];
  const msg = choice?.message;
  const validEmpty = msg && typeof msg === "object" &&
    (msg.role === undefined || msg.role === "assistant") &&
    "content" in msg && (msg.content === null || msg.content === "") &&
    typeof choice?.finish_reason === "string" && choice.finish_reason !== "";
  if (
    !msg || typeof msg !== "object" ||
    (msg.role !== undefined && msg.role !== "assistant") ||
    "error" in json ||
    (msg.content != null && typeof msg.content !== "string") ||
    (msg.tool_calls !== undefined && !Array.isArray(msg.tool_calls)) ||
    (!msg.content &&
      !msg.tool_calls?.length &&
      !msg.reasoning &&
      !msg.reasoning_content &&
      !validEmpty)
  ) {
    throw new Error("Некорректный ответ сервера: нет допустимого сообщения");
  }
  const content = msg.content ?? null;
  if (content) opts2.onText?.(content);
  return {
    content,
    tool_calls: normalizeStructuredToolCalls(msg.tool_calls),
    finishReason: choice?.finish_reason ?? undefined,
    usage: json.usage
      ? {
          promptTokens: json.usage.prompt_tokens,
          completionTokens: json.usage.completion_tokens,
        }
      : undefined,
    reasoning: msg.reasoning ?? msg.reasoning_content ?? undefined,
  };
}

async function streamChat(
  body: ReadableStream<Uint8Array>,
  opts2: ChatOptions,
  touch: () => void,
): Promise<ProviderResponse> {
  let content = "";
  let reasoning = "";
  let finishReason: string | undefined;
  let usage: TokenUsage | undefined;
  const calls = new Map<number, ToolCallAcc>();
  let sawDone = false;
  let sawTerminalChoice = false;

  for await (const msg of parseSSE(body)) {
    touch();
    if (msg.event === "error")
      throw new Error("Сервер сообщил об ошибке потока");
    if (opts2.signal?.aborted) {
      const err = new Error("запрос прерван");
      err.name = "AbortError";
      throw err;
    }
    if (msg.data === "[DONE]") {
      sawDone = true;
      break;
    }
    let chunk: {
      choices?: Array<{
        delta?: {
          content?: string | null;
          tool_calls?: unknown[];
          reasoning?: string | null;
          reasoning_content?: string | null;
        };
        finish_reason?: string | null;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      chunk = JSON.parse(msg.data);
    } catch {
      throw new Error("Повреждённое событие SSE");
    }
    if (
      !chunk ||
      typeof chunk !== "object" ||
      "error" in chunk ||
      (!Array.isArray(chunk.choices) && !chunk.usage)
    ) {
      throw new Error("Ошибка сервера в потоке SSE");
    }
    if (chunk.usage) {
      usage = {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
      };
    }
    const choice = chunk.choices?.[0];
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason;
      sawTerminalChoice = true;
    }
    const delta = choice?.delta;
    if (!delta) continue;
    // Reasoning-дельты (LM Studio, r1-модели) копятся отдельно и НЕ попадают
    // в контент/стрим ответа — иначе ответ загрязняется рассуждениями.
    const rDelta = delta.reasoning ?? delta.reasoning_content;
    if (typeof rDelta === "string" && rDelta) reasoning += rDelta;
    if (typeof delta.content === "string" && delta.content) {
      content += delta.content;
      opts2.onText?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls) {
        const tc = raw as {
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        };
        if (tc.index == null && (delta.tool_calls.length > 1 || calls.size > 1))
          throw new Error("Неоднозначный индекс tool-call");
        const idx = tc.index ?? 0;
        if (!Number.isSafeInteger(idx) || idx < 0)
          throw new Error("Неверный индекс tool-call");
        let acc = calls.get(idx);
        if (!acc) {
          acc = { args: "" };
          calls.set(idx, acc);
        }
        if (
          (tc.id && acc.id && tc.id !== acc.id) ||
          (tc.function?.name && acc.name && tc.function.name !== acc.name)
        ) {
          throw new Error("Конфликт фрагментов tool-call");
        }
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name = tc.function.name;
        if (typeof tc.function?.arguments === "string")
          acc.args += tc.function.arguments;
      }
    }
  }

  if (!sawDone) {
    // Неожиданный конец потока без признака завершения ([DONE]): tool-calls
    // из оборванного стрима могут быть обрезаны на середине аргументов —
    // не выполняем их. Текст, который успел прозвучать, сохраняем.
    return {
      content: content || null,
      tool_calls: [],
      incomplete: true,
      finishReason: "length",
      usage,
      reasoning: reasoning || undefined,
    };
  }

  if (!content && !calls.size && !reasoning && !sawTerminalChoice)
    throw new Error("Пустой поток ответа");
  if ([...calls.values()].some((c) => !c.name))
    throw new Error("Не получено имя инструмента");
  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, acc], i) => ({
      id: acc.id ?? `call_stream_${idx}_${i}`,
      name: acc.name ?? "",
      arguments: acc.args,
    }))
    .filter((c) => c.name);

  return {
    content: content || null,
    tool_calls: toolCalls,
    finishReason,
    usage,
    reasoning: reasoning || undefined,
  };
}

// ---------- wire-формат ----------

function normalizeStructuredToolCalls(raw: unknown[] | undefined) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((c, i) => {
      const tc = c as {
        id?: string;
        function?: { name?: string; arguments?: unknown };
      };
      if (!tc?.function?.name)
        throw new Error("Нет имени инструмента в ответе сервера");
      return {
        id: tc.id ?? `call_${i}`,
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "",
      };
    })
    .filter((c) => c.name);
}

async function safeText(resp: Response): Promise<string> {
  try {
    if (!resp.body) return "";
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = value!.subarray(0, 4096 - size);
      chunks.push(piece);
      size += piece.length;
      if (piece.length < value!.length) {
        await reader.cancel();
        break;
      }
    }
    await reader.cancel().catch(() => {});
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

function redact(text: string, secret?: string): string {
  return secret ? text.replaceAll(secret, "[REDACTED]") : text;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
