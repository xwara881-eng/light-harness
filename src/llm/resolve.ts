// Разрешение провайдера из переменных окружения.
// Один резолвер на CLI и живые тесты: mock | openai | strata | ollama | lmstudio.
// LM Studio использует тот же OpenAI-совместимый провайдер (код не дублируется):
//   - идентификаторы моделей: GET /v1/models;
//   - загруженные модели и размер контекста: GET /api/v1/models (если доступен);
//   - ключ необязателен; модели не загружаются и не выгружаются автоматически.

import { createOpenAICompatProvider } from "./openai.ts";
import { createMockProvider } from "./mock.ts";
import {
  DEFAULT_URLS,
  serviceRoot,
  modelsUrl,
  positiveInteger,
} from "./urls.ts";
import { loadStrataApiKey, STRATA_HINT } from "./strata.ts";
import {
  createTokenCounter,
  heuristicCounter,
  type TokenCounter,
} from "../agent/tokens.ts";
import type { Provider } from "../types.ts";

export interface ResolvedProvider {
  kind: string;
  provider: Provider;
  counter: TokenCounter;
  note: string;
  /** Окно контекста из GET /api/v1/models (lmstudio), если HARNESS_CTX не задан. */
  contextTokens?: number;
}

/** Кандидаты полей размера контекста в ответах разных серверов. */
const CTX_KEYS = [
  "loaded_context_length",
  "context_length",
  "n_ctx",
  "max_ctx",
  "max_context_length",
];

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 3000,
): Promise<unknown | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers,
      signal: ac.signal,
      redirect: "error",
    });
    if (!resp.ok) {
      void resp.body?.cancel().catch(() => {});
      return null;
    }
    return await resp.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function redact(text: string, secret?: string): string {
  return secret ? text.replaceAll(secret, "[REDACTED]") : text;
}

async function boundedErrorText(resp: Response): Promise<string> {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (bytes < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = value.subarray(0, 4096 - bytes);
      bytes += piece.length;
      text += decoder.decode(piece,{ stream: true });
    }
    return text + decoder.decode();
  } catch {
    return "";
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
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
    const host = new URL(baseUrl).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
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
  const timeout = AbortSignal.timeout(
    opts?.timeoutMs ?? (opts?.throwOnError ? 15000 : 3000),
  );
  const signal = opts?.signal
    ? AbortSignal.any([opts.signal, timeout])
    : timeout;
  let resp: Response;
  try {
    resp = await fetch(url, { headers, signal, redirect: "error" });
  } catch (err) {
    opts?.signal?.throwIfAborted();
    if (opts?.throwOnError) throw new Error(`сеть: ${redact(errText(err), apiKey)}`);
    return null;
  }
  if (!resp.ok) {
    if (opts?.throwOnError) {
      const body = redact(await boundedErrorText(resp), apiKey);
      throw new Error(
        `HTTP ${resp.status} ${resp.statusText}: ${body.slice(0, 200)}`,
      );
    }
    void resp.body?.cancel().catch(() => {});
    return null;
  }
  const json = await resp.json().catch(() => null);
  opts?.signal?.throwIfAborted();
  if (!json || typeof json !== "object") return null;
  const data = (json as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const ids = data
    .map((m) => (m as { id?: unknown })?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  return ids;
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
  const root = serviceRoot(baseUrl);
  const headers: Record<string, string> = {};
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const json = await fetchJson(`${root}/api/v1/models`, headers);
  // LM Studio отдаёт {models:[...]}; другие серверы — голый массив.
  const entries: Array<Record<string, unknown>> | null = Array.isArray(json)
    ? (json as Array<Record<string, unknown>>)
    : json &&
        typeof json === "object" &&
        Array.isArray((json as { models?: unknown }).models)
      ? (json as { models: Array<Record<string, unknown>> }).models
      : null;
  if (!entries) return undefined;
  const pick = (e: Record<string, unknown>): number | undefined => {
    const instances = Array.isArray(e.loaded_instances)
      ? e.loaded_instances
      : [];
    const match = instances.find((i) => modelHint && i?.id === modelHint);
    if (!match && instances.length > 1) return undefined;
    const actual =
      (match ?? instances[0])?.config?.context_length ??
      e.loaded_context_length ??
      (e.config as Record<string, unknown> | undefined)?.context_length;
    if (
      typeof actual === "number" &&
      Number.isSafeInteger(actual) &&
      actual > 0
    )
      return actual;
    for (const key of CTX_KEYS) {
      const v = e[key];
      if (typeof v === "number" && v > 0) return v;
    }
    return undefined;
  };
  const isLoaded = (e: Record<string, unknown>): boolean =>
    e["state"] === "loaded" ||
    e["loaded"] === true ||
    (Array.isArray(e["loaded_instances"]) && e["loaded_instances"].length > 0);
  const valid = entries.filter((e) => e && typeof e === "object");
  const loaded = valid.filter(isLoaded);
  const candidates = modelHint
    ? valid.filter(
        (e) =>
          e.id === modelHint ||
          e.key === modelHint ||
          (Array.isArray(e.loaded_instances) &&
            e.loaded_instances.some((i) => i?.id === modelHint)),
      )
    : loaded.length
      ? loaded
      : valid;
  return candidates.length === 1 ? pick(candidates[0]!) : undefined;
}

/**
 * llama.cpp отдаёт окно контекста в GET /props ({n_ctx}); LM Studio — нет
 * (там /api/v1/models). Фолбэк для честного «доступного контекста» в статистике.
 */
export async function probeServerContextTokens(
  baseUrl: string,
  apiKey?: string,
): Promise<number | undefined> {
  const root = serviceRoot(baseUrl);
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
    dgs && typeof dgs === "object"
      ? (dgs as Record<string, unknown>)["n_ctx"]
      : undefined;
  return typeof nested === "number" && nested > 0 ? nested : undefined;
}

export async function resolveProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedProvider> {
  const kind = (env["HARNESS_PROVIDER"] ?? "mock").toLowerCase();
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
    const delayRaw = env["HARNESS_MOCK_DELAY"]
      ? Number(env["HARNESS_MOCK_DELAY"])
      : 0;
    const delayMs =
      Number.isFinite(delayRaw) && delayRaw > 0 ? delayRaw : undefined;
    return {
      kind,
      provider: createMockProvider(
        responses,
        delayMs ? { delayMs } : undefined,
      ),
      counter: heuristicCounter(),
      note: "mock-провайдер (для реального сервера: HARNESS_PROVIDER=openai HARNESS_BASE_URL=… HARNESS_MODEL=…)",
    };
  }
  const baseUrl =
    env["HARNESS_BASE_URL"] ?? DEFAULT_URLS[kind] ?? DEFAULT_URLS.openai!;
  const apiKey =
    env["HARNESS_API_KEY"] ??
    (kind === "strata" && isLocalBaseUrl(baseUrl)
      ? (loadStrataApiKey() ?? undefined)
      : undefined);
  let model = env["HARNESS_MODEL"] ?? "";
  // Идентификаторы моделей через GET /v1/models: если модель не задана явно —
  // берём первую из списка (только список; загрузку моделей не трогаем).
  if (!model) {
    const ids = await listModels(baseUrl, apiKey);
    model = ids?.[0] ?? "local-model";
  }
  const stream = env["HARNESS_STREAM"] !== "0";
  // max_tokens отправляем только если пользователь задал его явно.
  const maxTokens = positiveInteger(
    env.HARNESS_MAX_TOKENS,
    "HARNESS_MAX_TOKENS",
  );
  const noteKey = apiKey
    ? " (ключ задан)"
    : kind === "strata"
      ? ` (ключ не найден: ${STRATA_HINT})`
      : " (без ключа)";
  // Серверный токенизатор llama.cpp, если эндпоинт /tokenize доступен.
  // Облачным провайдерам служебные /tokenize не шлём (пункт 7) — оценка по символам.
  const counter = isLocalBaseUrl(baseUrl)
    ? await createTokenCounter(baseUrl, apiKey)
    : heuristicCounter();
  // Размер контекста: HARNESS_CTX > /api/v1/models (lmstudio) > без ограничения.
  const contextDisabled = env.HARNESS_CTX === "0";
  let contextTokens =
    contextDisabled
      ? undefined
      : positiveInteger(env.HARNESS_CTX, "HARNESS_CTX");
  if (
    !contextDisabled && contextTokens === undefined &&
    (kind === "lmstudio" || kind === "openai") &&
    isLocalBaseUrl(baseUrl)
  ) {
    // /api/v1/models — служебный эндпоинт LM Studio; облачным провайдерам не шлём (пункт 7).
    contextTokens = await loadedContextTokens(baseUrl, apiKey, model);
  }
  if (
    !contextDisabled && contextTokens === undefined &&
    kind !== "mock" &&
    isLocalBaseUrl(baseUrl)
  ) {
    // llama.cpp: /props с n_ctx; сервер без эндпоинта — тихо пропускаем.
    // Облачным провайдерам /props не шлём (пункт 7).
    try {
      contextTokens = await probeServerContextTokens(baseUrl, apiKey);
    } catch {
      // нет /props — окно контекста останется неизвестным («—» в статистике).
    }
  }
  return {
    kind,
    provider: createOpenAICompatProvider({
      baseUrl,
      apiKey,
      model,
      stream,
      maxTokens,
    }),
    counter,
    note: `провайдер ${kind}: ${model} @ ${baseUrl}${noteKey} (токены: ${counter.kind}${
      contextTokens ? `, контекст ${contextTokens}` : ""
    })`,
    contextTokens,
  };
}
