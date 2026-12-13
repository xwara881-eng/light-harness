// Нормализация base URL OpenAI-совместимых серверов (багфиксы подключения).
// Пользователь может ввести URL с завершающим слэшем, без /v1, с пробелом по
// краю или даже целиком с эндпоинтом — склейка должна давать корректный путь
// без «//» и без дублирования /v1. Модуль общий для openai.ts и resolve.ts
// (оба могут импортировать его — циклов импортов не возникает).

/** Base URL без пробелов по краям и завершающих слэшей. */
export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/**
 * Эндпоинт Chat Completions из baseUrl. Если baseUrl уже содержит путь
 * «/chat/completions» (пользователь вставил полный адрес), используем его как
 * есть, не дублируя хвост.
 */
export function chatCompletionsUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (/\/chat\/completions$/.test(base)) return base;
  return base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

/**
 * Эндпоинт Responses API (POST /v1/responses). Если пользователь вставил полный
 * путь до /responses — используем как есть; /v1 добавляется при отсутствии.
 */
export function responsesUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (/\/responses$/.test(base)) return base;
  return base.endsWith("/v1") ? `${base}/responses` : `${base}/v1/responses`;
}

/** Эндпоинт списка моделей (GET /v1/models); полный путь «/models» не дублируем. */
export function modelsUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (/\/models$/.test(base)) return base;
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

/**
 * Тот же ли сервер (схема + хост + порт)? Сохранённый API-ключ нельзя отправлять
 * другому серверу при смене Base URL, поэтому ключ сбрасывается, когда origin
 * отличается. Неразбираемый URL считается «другим сервером» (безопасно).
 */
export function sameServerOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}