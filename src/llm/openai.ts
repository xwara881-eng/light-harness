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
import { AccessDeniedError, providerHttpError } from "./protocol.ts";
import { chatCompletionsUrl } from "./urls.ts";
import { jsonRequest } from "./request-body.ts";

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
  /** Доп. заголовки (Strata может требовать свои). */
  headers?: Record<string, string>;
}

interface ToolCallAcc {
  id?: string;
  name?: string;
  args: string;
}

export function createOpenAICompatProvider(opts: OpenAICompatOptions): Provider {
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
    async chat(messages: ChatMessage[], tools: ToolSpec[], opts2: ChatOptions = {}): Promise<ProviderResponse> {
      const baseBody: Record<string, unknown> = {
        model: opts.model,
        messages: toWireMessages(messages),
      };
      if (tools.length) {
        baseBody["tools"] = tools.map(toWireTool);
        if (opts2.toolChoice) baseBody["tool_choice"] = opts2.toolChoice;
      }
      if (opts.temperature !== undefined) baseBody["temperature"] = opts.temperature;
      // max_tokens уходит только по явному запросу пользователя.
      if (opts.maxTokens !== undefined) baseBody["max_tokens"] = opts.maxTokens;

      if (opts2.signal?.aborted) {
        const err = new Error("запрос прерван");
        err.name = "AbortError";
        throw err;
      }

      const post = async (stream: boolean): Promise<Response> => {
        try {
          // Request usage in the final SSE chunk when the server supports it.
          const request = jsonRequest(stream ? { ...baseBody, stream, stream_options: { include_usage: true } }
            : { ...baseBody, stream }, messages);
          return await fetch(url, {
            ...request,
            method: "POST",
            headers: request.headers ? { ...headers, ...request.headers } : headers,
            signal: opts2.signal,
          });
        } catch (err) {
          opts2.signal?.throwIfAborted();
          if (isAbortError(err)) throw err; // отмена — не «сервер недоступен»
          throw new Error(`сервер недоступен (${url}): ${errMessage(err)}`);
        }
      };

      if (opts.stream === false) {
        const resp = await post(false);
        return parseJsonResponse(resp, url, opts2);
      }

      // Стриминг. Считаем, сколько текста уже отдано модели-наблюдателю:
      // если что-то было напечатано, фолбэк запрещён — иначе ответ задвоится.
      let streamedChars = 0;
      const wrapped: ChatOptions = {
        signal: opts2.signal,
        onText: (d) => {
          streamedChars += d.length;
          opts2.onText?.(d);
        },
      };
      try {
        const resp = await post(true);
        const ct = resp.headers.get("content-type") ?? "";
        if (resp.ok && ct.includes("text/event-stream") && resp.body) {
          return await streamChat(resp.body, wrapped);
        }
        if (resp.ok) {
          // сервер проигнорировал stream:true и вернул обычный JSON
          return await parseJsonResponse(resp, url, opts2);
        }
        throw await providerHttpError(resp, url);
      } catch (err) {
        if (isAbortError(err) || streamedChars > 0 || err instanceof AccessDeniedError) throw err;
        // стрим не дал ничего — один фолбэк на не-стрим, без дублирования
        const resp2 = await post(false);
        return await parseJsonResponse(resp2, url, opts2);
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
): Promise<ProviderResponse> {
  if (!resp.ok) throw await providerHttpError(resp, url);
  let json: {
    choices?: Array<{
      message?: {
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
  const choice = json.choices?.[0];
  const msg = choice?.message ?? {};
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

async function streamChat(body: ReadableStream<Uint8Array>, opts2: ChatOptions): Promise<ProviderResponse> {
  let content = "";
  let reasoning = "";
  let finishReason: string | undefined;
  let usage: TokenUsage | undefined;
  const calls = new Map<number, ToolCallAcc>();
  let sawDone = false;
  let malformed = false;

  for await (const msg of parseSSE(body)) {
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
      malformed = true; // Missing a delta can change a tool argument.
      continue;
    }
    if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) { malformed = true; continue; }
    if (chunk.usage) {
      usage = {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
      };
    }
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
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
        const idx = typeof tc.index === "number" ? tc.index : 0;
        let acc = calls.get(idx);
        if (!acc) {
          acc = { args: "" };
          calls.set(idx, acc);
        }
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name = tc.function.name;
        if (typeof tc.function?.arguments === "string") acc.args += tc.function.arguments;
      }
    }
  }

  if (!sawDone || malformed) {
    // Неожиданный конец потока без признака завершения ([DONE]): tool-calls
    // из оборванного стрима могут быть обрезаны на середине аргументов —
    // не выполняем их. Текст, который успел прозвучать, сохраняем.
    return {
      content: content || null,
      tool_calls: [],
      finishReason: "length",
      usage,
      reasoning: reasoning || undefined,
    };
  }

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

function toWireMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.role === "user" && m.images?.length) {
      out.content = [
        { type: "text", text: m.content ?? "" },
        ...m.images.map(({ dataUrl }) => ({ type: "image_url", image_url: { url: dataUrl } })),
      ];
    }
    if (m.tool_calls?.length) {
      out["tool_calls"] = m.tool_calls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments),
        },
      }));
    }
    if (m.tool_call_id) out["tool_call_id"] = m.tool_call_id;
    if (m.name) out["name"] = m.name;
    return out;
  });
}

function toWireTool(spec: ToolSpec): Record<string, unknown> {
  return { type: "function", function: { name: spec.name, description: spec.description, parameters: spec.parameters } };
}

function normalizeStructuredToolCalls(raw: unknown[] | undefined) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((c, i) => {
      const tc = c as { id?: string; function?: { name?: string; arguments?: unknown } };
      return {
        id: tc.id ?? `call_${i}`,
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "",
      };
    })
    .filter((c) => c.name);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
