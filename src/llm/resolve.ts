// Разрешение провайдера из переменных окружения.
// Один резолвер на CLI и живые тесты: mock | openai | strata | ollama | lmstudio.
// LM Studio использует тот же OpenAI-совместимый провайдер (код не дублируется):
//   - идентификаторы моделей: GET /v1/models;
//   - загруженные модели и размер контекста: GET /api/v1/models (если доступен);
//   - ключ необязателен; модели не загружаются и не выгружаются автоматически.

import { createOpenAICompatProvider } from "./openai.ts";
import { createResponsesProvider } from "./responses.ts";
import { createAutoProvider } from "./auto.ts";
import { normalizeProtocol } from "./protocol.ts";
import { createMockProvider } from "./mock.ts";
import { normalizeBaseUrl, modelsUrl } from "./urls.ts";
import { loadStrataApiKey, STRATA_HINT, STRATA_URL } from "./strata.ts";
import { createTokenCounter, heuristicCounter, type TokenCounter } from "../agent/tokens.ts";
import type { Provider } from "../types.ts";

export interface ResolvedProvider {
  kind: string;
  model?: string;
  provider: Provider;
  counter: TokenCounter;
  note: string;
  /** Окно контекста из GET /api/v1/models (lmstudio), если HARNESS_CTX не задан. */
  contextTokens?: number;
  generationReserve?: number;
}

function configuredOutputLimit(env: NodeJS.ProcessEnv): number | undefined {
  const limit = Number(env["HARNESS_MAX_OUTPUT_TOKENS"] || env["HARNESS_MAX_TOKENS"]);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

/** Кандидаты полей размера контекста в ответах разных серверов. */
const CTX_KEYS = ["loaded_context_length", "context_length", "n_ctx", "max_ctx"];

async function fetchJson(url: string, headers: Record<string, string>, outerSignal?: AbortSignal): Promise<unknown | null> {
  const timeout = AbortSignal.timeout(3000);
  const signal = outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout;
  try {
    const resp = await fetch(url, { headers, signal });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Локальный ли сервер (loopback/localhost/.local)? Служебные эндпоинты llama.cpp
 * (/tokenize, /props) облачным провайдерам не отправляем (пункт 7).
 */
export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.endsWith(".local")
    );
  } catch {
    return false;
  }
}

/**
 * Первый идентификатор из GET /v1/models; null, если сервер не отдал список.
 * opts.throwOnError — бросать настоящую HTTP-ошибку (статус + тело) вместо null;
 * нужно мастеру, чтобы показать пользователю реальную причину (пункт 6).
 */
export async function listModels(
  baseUrl: string,
  apiKey?: string,
  opts?: { throwOnError?: boolean; signal?: AbortSignal; timeoutMs?: number },
): Promise<string[] | null> {
  const url = modelsUrl(baseUrl);
  const headers: Record<string, string> = {};
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const ac = new AbortController();
  // Пункт 4: таймаут списка моделей 15 секунд (медленные серверы/холодный старт).
  const timer = setTimeout(() => ac.abort(), opts?.timeoutMs ?? 15000);
  // Этап 5 final п.3: внешняя отмена (закрытие меню/смена провайдера) —
  // запрос не висит до таймаута.
  const onOuterAbort = (): void => ac.abort();
  opts?.signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    if (opts?.signal?.aborted) return null;
    const resp = await fetch(url, { headers, signal: ac.signal });
    if (!resp.ok) {
      if (!opts?.throwOnError) {
        await resp.body?.cancel();
        return null;
      }
      const raw = await resp.text();
      const body = apiKey ? raw.replaceAll(apiKey, "[скрыто]") : raw;
      throw new Error(`HTTP ${resp.status} ${resp.statusText}: ${body.slice(0, 200)}`);
    }
    const { data } = (await resp.json()) ?? {};
    if (!Array.isArray(data)) return null;
    return [...new Set(data.flatMap((m) =>
      typeof m?.id === "string" && m.id.length > 0 ? [m.id as string] : [],
    ))];
  } catch (err) {
    if (opts?.signal?.aborted) return null;
    if (ac.signal.aborted && opts?.throwOnError) throw new Error("таймаут получения списка моделей");
    if (err instanceof Error && err.message.startsWith("HTTP ")) throw err;
    if (opts?.throwOnError) throw new Error(`сеть: ${errText(err)}`);
    return null;
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Размер контекста загруженной модели из GET /api/v1/models (LM Studio REST).
 * Возвращает undefined, если эндпоинт недоступен или полей нет — не угадываем.
 */
export async function loadedContextTokens(
  baseUrl: string,
  apiKey?: string,
  modelHint?: string,
): Promise<number | undefined> {
  const base = normalizeBaseUrl(baseUrl);
  const root = base.endsWith("/v1") ? base.slice(0, -"/v1".length) : base;
  const headers: Record<string, string> = {};
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const json = await fetchJson(`${root}/api/v1/models`, headers);
  // LM Studio отдаёт {models:[...]}; другие серверы — голый массив.
  const entries: Array<Record<string, unknown>> | null = Array.isArray(json)
    ? (json as Array<Record<string, unknown>>)
    : json && typeof json === "object" && Array.isArray((json as { models?: unknown }).models)
      ? ((json as { models: Array<Record<string, unknown>> }).models)
      : null;
  if (!entries) return undefined;
  const pick = (e: Record<string, unknown>): number | undefined => {
    const cfg = e["config"];
    if (cfg && typeof cfg === "object") {
      const cv = (cfg as Record<string, unknown>)["context_length"];
      if (typeof cv === "number" && cv > 0) return cv;
    }
    for (const key of CTX_KEYS) {
      const v = e[key];
      if (typeof v === "number" && v > 0) return v;
    }
    return undefined;
  };
  const instances = (entry: Record<string, unknown>): Array<Record<string, unknown>> =>
    Array.isArray(entry["loaded_instances"])
      ? entry["loaded_instances"].filter((item) => item && typeof item === "object")
      : [];
  const pickWindow = (entry: Record<string, unknown>): number | undefined => {
    const active = instances(entry);
    const selected = active.find((instance) => instance["id"] === modelHint) ?? active[0];
    const configured = (selected && pick(selected)) ?? pick(entry);
    if (configured !== undefined || Array.isArray(entry["loaded_instances"])) return configured;
    // У старых API записи loaded содержат окно только в поле max_context_length.
    const legacy = entry["max_context_length"];
    return typeof legacy === "number" && legacy > 0 ? legacy : undefined;
  };
  const isLoaded = (e: Record<string, unknown>): boolean =>
    e["state"] === "loaded" || e["loaded"] === true || Array.isArray(e["loaded_instances"]) && e["loaded_instances"].length > 0;
  // Предпочитаем загруженную/соответствующую модель, иначе первую с контекстом.
  const loaded = entries.filter(isLoaded);
  if (modelHint) {
    const hinted = entries.find((entry) =>
      [entry["id"], entry["key"]].includes(modelHint)
      || instances(entry).some((instance) => instance["id"] === modelHint),
    ) ?? entries.find((entry) => {
      const id = entry["id"] ?? entry["key"];
      return typeof id === "string" && id.includes(modelHint);
    });
    return hinted ? pickWindow(hinted) : undefined;
  }
  return loaded.map(pickWindow).find((window) => window !== undefined)
    ?? entries.map(pickWindow).find((window) => window !== undefined);
}

/** LM Studio: подтверждаем загрузку только по идентификатору активного экземпляра. */
export async function loadedModelIds(
  baseUrl: string,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const root = normalizeBaseUrl(baseUrl).replace(/\/v1$/, "");
  const headers: Record<string, string> = {};
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const inventory = await fetchJson(`${root}/api/v1/models`, headers, signal) as
    { models?: Array<{ loaded_instances?: Array<{ id?: unknown }> }> } | null;
  const ids = new Set<string>();
  for (const model of Array.isArray(inventory?.models) ? inventory.models : []) {
    for (const instance of Array.isArray(model?.loaded_instances) ? model.loaded_instances : []) {
      if (typeof instance?.id === "string" && instance.id) ids.add(instance.id);
    }
  }
  return ids;
}

/**
 * llama.cpp отдаёт окно контекста в GET /props ({n_ctx}); LM Studio — нет
 * (там /api/v1/models). Фолбэк для честного «доступного контекста» в статистике.
 */
export async function probeServerContextTokens(
  baseUrl: string,
  apiKey?: string,
): Promise<number | undefined> {
  const base = normalizeBaseUrl(baseUrl);
  const root = base.endsWith("/v1") ? base.slice(0, -"/v1".length) : base;
  const headers: Record<string, string> = {};
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const json = await fetchJson(`${root}/props`, headers);
  if (!json || typeof json !== "object") return undefined;
  const obj = json as Record<string, unknown>;
  // llama.cpp b13171: n_ctx в default_generation_settings; старые сборки — наверху.
  const top = obj["n_ctx"];
  if (typeof top === "number" && top > 0) return top;
  const dgs = obj["default_generation_settings"];
  const nested =
    dgs && typeof dgs === "object" ? (dgs as Record<string, unknown>)["n_ctx"] : undefined;
  return typeof nested === "number" && nested > 0 ? nested : undefined;
}

export function providerKey(kind: string, baseUrl: string, explicit?: string): string | undefined {
  if (explicit !== undefined) return explicit;
  if (kind !== "strata" || !isLocalBaseUrl(baseUrl)) return undefined;
  const host = new URL(baseUrl).hostname;
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]") return undefined;
  return loadStrataApiKey() ?? undefined;
}

export async function resolveProviderFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<ResolvedProvider> {
  const kind = (env["HARNESS_PROVIDER"] ?? "mock").toLowerCase();
  const maxOutputTokens = configuredOutputLimit(env);
  if (kind === "mock") {
    // HARNESS_MOCK_SCRIPT — JSON-очередь ProviderResponse для тестов TUI
    // (tool-calls и тексты задаются вручную; в рантайме пользователя не используется).
    let responses: Parameters<typeof createMockProvider>[0] = [];
    const script = env["HARNESS_MOCK_SCRIPT"];
    if (script) {
      try {
        const parsed = JSON.parse(script);
        if (Array.isArray(parsed)) responses = parsed;
      } catch {
        responses = [];
      }
    }
    // HARNESS_MOCK_DELAY — искусственная задержка ответа mock-провайдера
    // (только для тестов TUI: «ввод во время генерации», прерывание).
    const delayRaw = env["HARNESS_MOCK_DELAY"] ? Number(env["HARNESS_MOCK_DELAY"]) : 0;
    const delayMs = Number.isFinite(delayRaw) && delayRaw > 0 ? delayRaw : undefined;
    return {
      kind,
      provider: createMockProvider(responses, delayMs ? { delayMs } : undefined),
      counter: heuristicCounter(),
      generationReserve: maxOutputTokens,
      note: "mock-провайдер (для реального сервера: HARNESS_PROVIDER=openai HARNESS_BASE_URL=… HARNESS_MODEL=…)",
    };
  }
  const baseUrl =
    env["HARNESS_BASE_URL"] ??
    (kind === "strata" ? STRATA_URL : kind === "ollama" ? "http://localhost:11434/v1" : "http://127.0.0.1:1234/v1");
  const apiKey = providerKey(kind, baseUrl, env["HARNESS_API_KEY"]);
  let model = env["HARNESS_MODEL"] ?? "";
  // Идентификаторы моделей через GET /v1/models: если модель не задана явно —
  // берём первую из списка (только список; загрузку моделей не трогаем).
  if (!model) {
    const ids = await listModels(baseUrl, apiKey);
    model = ids?.[0] ?? "local-model";
  }
  const stream = env["HARNESS_STREAM"] !== "0";
  // Протокол и опции (пункты 4 и 5): chat-completions | responses | auto.
  // «auto» по умолчанию: старт с Chat Completions; при chat_completions_disabled
  // (400/404) авто-провайдер один раз переключается на Responses API.
  // Легаси-значение «chat» нормализуется в «chat-completions» (protocol.ts).
  const protocol = normalizeProtocol(env["HARNESS_PROTOCOL"]);
  // User-Agent для провайдеров, ограничивающих типы клиентов (gate по UA,
  // например 403 client_not_allowed без него). Не задан — дефолтный UA fetch.
  const userAgent = env["HARNESS_USER_AGENT"] || undefined;
  const headers = userAgent ? { "user-agent": userAgent } : undefined;
  const reasoningEffort = env["HARNESS_REASONING_EFFORT"] || undefined;
  const store = env["HARNESS_STORE"] !== undefined ? env["HARNESS_STORE"] === "1" : undefined;
  const noteKey = apiKey ? " (ключ задан)" : kind === "strata" ? ` (ключ не найден: ${STRATA_HINT})` : " (без ключа)";
  // Серверный токенизатор llama.cpp, если эндпоинт /tokenize доступен.
  // Облачным провайдерам служебные /tokenize не шлём (пункт 7) — оценка по символам.
  const counter = isLocalBaseUrl(baseUrl)
    ? await createTokenCounter(baseUrl, apiKey)
    : heuristicCounter();
  // Размер контекста: HARNESS_CTX > /api/v1/models (lmstudio) > без ограничения.
  const contextEnv = env["HARNESS_CTX"];
  const parsedContext = contextEnv === undefined || contextEnv.trim() === "" ? undefined : Number(contextEnv);
  let contextTokens = parsedContext !== undefined && Number.isSafeInteger(parsedContext) && parsedContext >= 0
    ? parsedContext
    : undefined;
  if (contextTokens === undefined && (kind === "lmstudio" || kind === "openai") && isLocalBaseUrl(baseUrl)) {
    // /api/v1/models — служебный эндпоинт LM Studio; облачным провайдерам не шлём (пункт 7).
    contextTokens = await loadedContextTokens(baseUrl, apiKey, model);
  }
  if (contextTokens === undefined && kind !== "mock" && isLocalBaseUrl(baseUrl)) {
    // llama.cpp: /props с n_ctx; сервер без эндпоинта — тихо пропускаем.
    // Облачным провайдерам /props не шлём (пункт 7).
    try {
      contextTokens = await probeServerContextTokens(baseUrl, apiKey);
    } catch {
      // нет /props — окно контекста останется неизвестным («—» в статистике).
    }
  }
  // Пункт 4: протокол провайдера — Chat Completions, Responses API или auto.
  const provider: Provider =
    protocol === "responses"
      ? createResponsesProvider({ baseUrl, apiKey, model, stream, reasoningEffort, store, maxOutputTokens, headers })
      : protocol === "auto"
        ? createAutoProvider({ baseUrl, apiKey, model, stream, maxTokens: maxOutputTokens, reasoningEffort, store, headers })
        : createOpenAICompatProvider({ baseUrl, apiKey, model, stream, maxTokens: maxOutputTokens, headers });
  return {
    kind,
    model,
    provider,
    counter,
    note: `провайдер ${kind}: ${model} @ ${baseUrl}${noteKey} (токены: ${counter.kind}${
      protocol === "chat-completions" ? "" : `, протокол ${protocol}`
    }${contextTokens ? `, контекст ${contextTokens}` : ""})`,
    contextTokens,
    generationReserve: maxOutputTokens,
  };
}
