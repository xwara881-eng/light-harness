// OpenAI Responses API: POST {baseUrl}/responses (пункт 3).
// Альтернатива Chat Completions при том же контракте Provider. Отличия wire-формата:
//   - вход: массив items (role/content + function_call / function_call_output),
//     системные сообщения уходят в `instructions`;
//   - выход: массив output (message / function_call / reasoning) вместо choices;
//   - опции: reasoning.effort, store, max_output_tokens (пункт 5).
// Tool-calls при стриминге берутся из итогового response.completed.output —
// обрезанный поток tool-calls не выполняет (как и Chat Completions). Если сервер
// не продублировал output в completed, tool-calls собираются из
// response.output_item.added + response.function_call_arguments.delta/.done
// (только полностью принятые, done=true). События error/response.failed —
// ошибка с пометкой apiError (без повтора не-стримом).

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
import { responsesUrl } from "./urls.ts";
import { jsonRequest } from "./request-body.ts";

export interface ResponsesOptions {
  /** Например https://api.openai.com/v1 (включая /v1) или http://host:port */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** reasoning.effort (minimal|low|medium|high) — o-серия и gpt-5 (пункт 5). */
  reasoningEffort?: string;
  /** store:false — не хранить вывод на стороне сервера (пункт 5). */
  store?: boolean;
  /** max_output_tokens — индивидуальный лимит выходных токенов (пункт 5). */
  maxOutputTokens?: number;
  temperature?: number;
  /** По умолчанию true; при ошибке автоматически пробуем не-стрим. */
  stream?: boolean;
  headers?: Record<string, string>;
}

export function createResponsesProvider(opts: ResponsesOptions): Provider {
  // URL строим в одном месте (urls.ts): /v1 добавляется при отсутствии,
  // полный путь, заканчивающийся на /responses, используется как есть.
  const url = responsesUrl(opts.baseUrl);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(opts.headers ?? {}),
  };
  if (opts.apiKey) headers["authorization"] = `Bearer ${opts.apiKey}`;

  return {
    name: `openai-responses:${opts.model}`,
    async chat(messages: ChatMessage[], tools: ToolSpec[], opts2: ChatOptions = {}): Promise<ProviderResponse> {
      if (opts2.signal?.aborted) {
        const err = new Error("запрос прерван");
        err.name = "AbortError";
        throw err;
      }
      const { input, instructions } = toResponsesInput(messages);
      const body: Record<string, unknown> = { model: opts.model, input };
      if (instructions) body["instructions"] = instructions;
      if (tools.length) {
        body["tools"] = tools.map(toResponsesTool);
        if (opts2.toolChoice) body["tool_choice"] = opts2.toolChoice;
      }
      // Пункт 5: reasoning.effort, store, лимит выходных токенов — по явному запросу.
      if (opts.reasoningEffort) body["reasoning"] = { effort: opts.reasoningEffort };
      if (opts.store !== undefined) body["store"] = opts.store;
      if (opts.maxOutputTokens !== undefined) body["max_output_tokens"] = opts.maxOutputTokens;
      if (opts.temperature !== undefined) body["temperature"] = opts.temperature;

      const post = async (stream: boolean): Promise<Response> => {
        try {
          const request = jsonRequest({ ...body, stream }, messages);
          return await fetch(url, {
            ...request,
            method: "POST",
            headers: request.headers ? { ...headers, ...request.headers } : headers,
            signal: opts2.signal,
          });
        } catch (err) {
          opts2.signal?.throwIfAborted();
          if (isAbortError(err)) throw err;
          throw new Error(`сервер недоступен (${url}): ${errMessage(err)}`);
        }
      };

      if (opts.stream === false) {
        const resp = await post(false);
        return parseResponsesJson(resp, url, opts2);
      }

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
          return await streamResponses(resp.body, wrapped);
        }
        if (resp.ok) return await parseResponsesJson(resp, url, opts2);
        throw await providerHttpError(resp, url);
      } catch (err) {
        // Ошибку API внутри потока (apiError) не ретраим не-стримом: сервер уже
        // ответил по существу, повтор только удвоит запрос.
        if (isAbortError(err) || streamedChars > 0 || err instanceof AccessDeniedError || (err as { apiError?: boolean }).apiError) throw err;
        const resp2 = await post(false);
        return await parseResponsesJson(resp2, url, opts2);
      }
    },
  };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------- wire-формат: вход ----------

/**
 * ChatMessage[] → вход Responses API. Системные роли сливаются в `instructions`;
 * tool-результаты — function_call_output; assistant tool-calls — function_call.
 */
function toResponsesInput(messages: ChatMessage[]): {
  input: Array<Record<string, unknown>>;
  instructions?: string;
} {
  const instructionsParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content) instructionsParts.push(m.content);
      continue;
    }
    if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m.tool_call_id ?? "",
        output: m.content ?? "",
      });
      continue;
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const tc of m.tool_calls) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments),
        });
      }
      continue;
    }
    if (m.role === "user" && m.images?.length) {
      input.push({ role: "user", content: [
        { type: "input_text", text: m.content ?? "" },
        ...m.images.map(({ dataUrl }) => ({ type: "input_image", image_url: dataUrl, detail: "auto" })),
      ] });
    } else input.push({ role: m.role, content: m.content });
  }
  return { input, instructions: instructionsParts.length ? instructionsParts.join("\n\n") : undefined };
}

/** Responses API описывает инструмент плосше Chat Completions (без вложенного function). */
function toResponsesTool(spec: ToolSpec): Record<string, unknown> {
  return { type: "function", name: spec.name, description: spec.description, parameters: spec.parameters };
}

// ---------- wire-формат: выход ----------

interface ResponsesOutputItem {
  type?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: unknown;
  content?: Array<{ type?: string; text?: string }>;
  summary?: Array<{ type?: string; text?: string }>;
}

function collectOutput(
  output: ResponsesOutputItem[] | undefined,
): { content: string; toolCalls: Array<{ id: string; name: string; arguments: string }>; reasoning: string } {
  let content = "";
  let reasoning = "";
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  for (const item of output ?? []) {
    if (item.type === "message") {
      for (const p of item.content ?? []) {
        if (p && p.type === "output_text" && typeof p.text === "string") content += p.text;
      }
    } else if (item.type === "function_call" && (!item.status || item.status === "completed")) {
      toolCalls.push({
        id: item.call_id ?? `call_${toolCalls.length}`,
        name: item.name ?? "",
        arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? ""),
      });
    } else if (item.type === "reasoning") {
      for (const s of item.summary ?? []) {
        if (s && typeof s.text === "string") reasoning += s.text;
      }
    }
  }
  return { content, toolCalls: toolCalls.filter((c) => c.name), reasoning };
}

/** Разбор обычного (не-стрим) ответа Responses API. */
async function parseResponsesJson(
  resp: Response,
  url: string,
  opts2: ChatOptions,
): Promise<ProviderResponse> {
  if (!resp.ok) throw await providerHttpError(resp, url);
  let json: {
    output?: ResponsesOutputItem[];
    usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
    status?: string;
    error?: { code?: string; message?: string };
  };
  try {
    json = (await resp.json()) as typeof json;
  } catch {
    throw new Error(`сервер вернул не-JSON ответ от ${url}`);
  }
  if (json.status === "failed") throw apiError(`Responses API: ${json.error?.code ?? "failed"}: ${json.error?.message ?? "ошибка"}`);
  const incomplete = json.status !== undefined && json.status !== "completed";
  const { content, toolCalls, reasoning } = collectOutput(json.output);
  if (content) opts2.onText?.(content);
  return {
    content: content || null,
    tool_calls: incomplete ? [] : toolCalls,
    finishReason: incomplete ? "length" : json.status ?? undefined,
    usage: json.usage
      ? {
          promptTokens: json.usage.input_tokens,
          completionTokens: json.usage.output_tokens,
          totalTokens: json.usage.total_tokens,
        }
      : undefined,
    reasoning: reasoning || undefined,
  };
}

/** Ошибка API с пометкой apiError: стрим-фолбэк (не-стрим) не должен повторять запрос. */
function apiError(message: string): Error {
  const err = new Error(message) as Error & { apiError?: boolean };
  err.apiError = true;
  return err;
}

/** Accumulator of function_call arguments from the stream (fallback when there is no completed.output). */
interface ArgCall {
  callId?: string;
  name?: string;
  args: string;
  done: boolean;
}

/**
 * Looks up an accumulator by any of the keys (item_id, output_index, call_id) or
 * creates a new one. The same accumulator is registered under all known keys —
 * different events reference the same item by different identifiers.
 */
function argAcc(
  argCalls: ArgCall[],
  argByKey: Map<string, ArgCall>,
  keys: Array<string | undefined>,
  init?: { callId?: string; name?: string },
): ArgCall {
  for (const k of keys) {
    if (k === undefined) continue;
    const hit = argByKey.get(k);
    if (hit) return hit;
  }
  const acc: ArgCall = { callId: init?.callId, name: init?.name, args: "", done: false };
  argCalls.push(acc);
  for (const k of keys) if (k !== undefined && !argByKey.has(k)) argByKey.set(k, acc);
  return acc;
}

/**
 * Responses API stream (SSE). Text is delivered as deltas of response.output_text.delta;
 * tool-calls and usage are taken from the final response.completed(.output), so that
 * a truncated stream does not execute incomplete calls. If completed did not contain
 * output — fully assembled tool-calls from the stream are used (done=true only).
 * Events error/response.failed throw an error with the apiError mark (no retry).
 */
async function streamResponses(body: ReadableStream<Uint8Array>, opts2: ChatOptions): Promise<ProviderResponse> {
  let content = "";
  let doneText = "";
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  let finalOutput: ResponsesOutputItem[] | undefined;
  let sawDone = false;
  let terminal = false;
  let malformed = false;
  const argCalls: ArgCall[] = [];
  const argByKey = new Map<string, ArgCall>();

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
    let ev: {
      type?: string;
      delta?: string;
      text?: string;
      item?: { type?: string; call_id?: string; id?: string; name?: string };
      item_id?: string;
      output_index?: number;
      arguments?: unknown;
      error?: { code?: string; message?: string };
      message?: string;
      response?: {
        output?: ResponsesOutputItem[];
        usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
        status?: string;
        error?: { code?: string; message?: string };
      };
    };
    try {
      ev = JSON.parse(msg.data);
    } catch {
      malformed = true;
      continue;
    }
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) { malformed = true; continue; }
    const idxKey = ev.output_index !== undefined ? `idx_${ev.output_index}` : undefined;
    if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") {
      content += ev.delta;
      opts2.onText?.(ev.delta);
    } else if (ev.type === "response.output_text.done" && typeof ev.text === "string") {
      doneText += ev.text;
    } else if (ev.type === "response.output_item.added" && ev.item?.type === "function_call") {
      // Tool call initialization (spec item 3): call_id/id and name.
      argAcc(argCalls, argByKey, [`idx_${ev.output_index ?? argCalls.length}`, ev.item.id, ev.item.call_id], {
        callId: ev.item.call_id ?? ev.item.id,
        name: ev.item.name,
      });
    } else if (ev.type === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
      const acc = argAcc(argCalls, argByKey, [ev.item_id, idxKey]);
      acc.args += ev.delta;
    } else if (ev.type === "response.function_call_arguments.done") {
      const acc = argAcc(argCalls, argByKey, [ev.item_id, idxKey]);
      if (typeof ev.arguments === "string") acc.args = ev.arguments;
      acc.done = true;
    } else if (ev.type === "error") {
      const e = ev.error ?? {};
      throw apiError(`Responses API: ${e.code ? `${e.code}: ` : ""}${e.message ?? ev.message ?? "ошибка потока"}`);
    } else if (ev.type === "response.failed") {
      const e = ev.response?.error;
      throw apiError(`Responses API: ${e?.code ?? "response.failed"}${e?.message ? `: ${e.message}` : ""}`);
    } else if (["response.completed", "response.done", "response.incomplete", "response.cancelled"].includes(ev.type ?? "")) {
      terminal = true;
      sawDone = true;
      const r = ev.response ?? {};
      finalOutput = r.output;
      if (r.usage)
        usage = {
          promptTokens: r.usage.input_tokens,
          completionTokens: r.usage.output_tokens,
          totalTokens: r.usage.total_tokens,
        };
      finishReason = ev.type === "response.incomplete" || ev.type === "response.cancelled" || (r.status && r.status !== "completed")
        ? "length" : r.status ?? finishReason;
      // A terminal response is authoritative; some servers keep SSE alive.
      break;
    }
  }

  if (!sawDone || !terminal || malformed) {
    // Обрыв без response.completed: tool-calls могут быть неполными — не выполняем.
    return { content: content || null, tool_calls: [], finishReason: "length", usage };
  }

  const { content: finalText, toolCalls, reasoning } = collectOutput(finalOutput);
  const completeText = finalText || doneText;
  if (completeText.length > content.length && completeText.startsWith(content)) {
    opts2.onText?.(completeText.slice(content.length));
    content = completeText;
  }
  // completed без output (некоторые серверы его не дублируют) — берём полностью
  // принятые tool-calls из потока; оборванные (без done) не выполняем.
  if (!toolCalls.length) {
    for (const acc of argCalls) {
      if (acc.done && acc.name) {
        toolCalls.push({ id: acc.callId ?? `call_${toolCalls.length}`, name: acc.name, arguments: acc.args });
      }
    }
  }
  return {
    content: content || null,
    tool_calls: finishReason === "length" ? [] : toolCalls,
    finishReason,
    usage,
    reasoning: reasoning || undefined,
  };
}
