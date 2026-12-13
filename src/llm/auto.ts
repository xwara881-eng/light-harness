// Auto-режим протокола (спецификация Responses API, пункт 1): старт с Chat
// Completions; при chat_completions_disabled (HTTP 400/404 с кодом или упоминанием
// /v1/responses) — одноразовый переход на Responses API с повтором запроса.
// Режим запоминается в сессии: последующие ходы идут сразу в /v1/responses.
// Если URL явно заканчивается на /responses — стартуем сразу с Responses API.
// Контракт Provider не меняется: loop.ts и tools не знают о переключении.

import type { ChatMessage, ChatOptions, Provider, ProviderResponse, ToolSpec } from "../types.ts";
import { createOpenAICompatProvider } from "./openai.ts";
import { createResponsesProvider } from "./responses.ts";
import { normalizeBaseUrl } from "./urls.ts";
import { isChatCompletionsDisabled } from "./protocol.ts";

export interface AutoProviderOptions {
  /** Например https://api.example.com/v1 (с /v1 или без — urls.ts разберётся). */
  baseUrl: string;
  apiKey?: string;
  model: string;
  stream?: boolean;
  /** Лимит для Chat Completions (max_tokens). */
  maxTokens?: number;
  /** Лимит для Responses API (max_output_tokens); по умолчанию maxTokens. */
  maxOutputTokens?: number;
  reasoningEffort?: string;
  store?: boolean;
  temperature?: number;
  headers?: Record<string, string>;
}

export function createAutoProvider(opts: AutoProviderOptions): Provider {
  const chat = createOpenAICompatProvider({
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model,
    stream: opts.stream,
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    headers: opts.headers,
  });
  const responses = createResponsesProvider({
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model,
    stream: opts.stream,
    reasoningEffort: opts.reasoningEffort,
    store: opts.store,
    maxOutputTokens: opts.maxOutputTokens ?? opts.maxTokens,
    temperature: opts.temperature,
    headers: opts.headers,
  });
  // URL с явным /responses — сразу Responses API (служебный пробник не нужен).
  let useResponses = /\/responses$/.test(normalizeBaseUrl(opts.baseUrl));

  return {
    // Имя отражает активный протокол: openai-auto:<model> либо
    // openai-auto-responses:<model> после переключения (видно в /status).
    get name(): string {
      return useResponses ? `openai-auto-responses:${opts.model}` : `openai-auto:${opts.model}`;
    },
    async chat(messages: ChatMessage[], tools: ToolSpec[], opts2: ChatOptions = {}): Promise<ProviderResponse> {
      if (useResponses) return responses.chat(messages, tools, opts2);
      try {
        return await chat.chat(messages, tools, opts2);
      } catch (err) {
        // Переключение только на сигнал «chat completions отключены» (400/404 +
        // код/упоминание); прочие ошибки пробрасываем как есть, без повторов.
        if (!isChatCompletionsDisabled(err)) throw err;
        useResponses = true; // запоминаем режим до конца сессии
        return responses.chat(messages, tools, opts2);
      }
    },
  };
}