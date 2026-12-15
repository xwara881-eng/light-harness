// Режимы протокола API (спецификация Responses API): chat-completions | responses | auto.
// «auto» — старт с Chat Completions; при chat_completions_disabled (HTTP 400/404)
// автоматическое переключение на Responses API и запоминание режима в сессии.
// Нейтральный модуль без зависимостей от провайдеров (циклов импортов не возникает).

import type { ApiProtocol } from "../types.ts";

/** Подсказка значений для /set protocol (единая формулировка в UI). */
export const PROTOCOL_HINT = "protocol: chat-completions | responses | auto (chat — старое имя)";

/** Отказ в доступе не зависит от stream. Повтор может скрыть первую ошибку. */
export class AccessDeniedError extends Error {}

export async function providerHttpError(resp: Response, url: string): Promise<Error> {
  const text = await resp.text().catch(() => "");
  const prefix = `HTTP ${resp.status} ${resp.statusText} от ${url}`;
  if (resp.status === 403) {
    let code: unknown;
    try {
      code = JSON.parse(text)?.error?.code;
    } catch {
      // Прокси может вернуть обычный текст или HTML.
    }
    if (code === "client_not_allowed") {
      return new AccessDeniedError(
        `${prefix}: client_not_allowed. Провайдер не разрешает этот клиент. ` +
        "Запустите поддерживаемый клиент или смените провайдера в Light Harness (/providers, /provider <имя>).",
      );
    }
  }
  const message = `${prefix}: ${text.slice(0, 300).replace(/data:image\/[^;]+;base64,[\w+/=]+/gi, "[изображение]")}`;
  return resp.status === 401 || resp.status === 403 ? new AccessDeniedError(message) : new Error(message);
}

/**
 * Нормализация значения протокола из env/конфига/ввода пользователя.
 * Легаси-значение «chat» → «chat-completions»; неизвестное/пустое → «auto»
 * (значение по умолчанию по спецификации).
 */
export function normalizeProtocol(value?: string | null): ApiProtocol {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "responses") return "responses";
  if (v === "chat" || v === "chat-completions" || v === "chat_completions") return "chat-completions";
  return "auto";
}

/**
 * Признак «сервер отключил Chat Completions» для авто-переключения (пункт 1
 * спецификации): HTTP 400/404 и в теле код chat_completions_disabled либо
 * упоминание /v1/responses. Отмена (AbortError) признаком не считается.
 */
export function isChatCompletionsDisabled(err: unknown): boolean {
  if (!(err instanceof Error) || err.name === "AbortError") return false;
  if (!/\bHTTP (400|404)\b/.test(err.message)) return false;
  return /chat_completions_disabled|\/v1\/responses/i.test(err.message);
}
