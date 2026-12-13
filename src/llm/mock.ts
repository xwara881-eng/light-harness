// Скриптованный mock-провайдер: позволяет тестировать и демонстрировать
// цикл агента без GPU и без сети. Умеет режимы «битый JSON» и «обрыв стрима»
// просто потому, что аргументы и тексты задаются вручную.

import type {
  ChatOptions,
  ChatMessage,
  Provider,
  ProviderResponse,
  ToolSpec,
} from "../types.ts";

export interface MockProvider extends Provider {
  /** Сколько раз вызывался chat(). */
  calls: number;
  /** Последняя история, которую получил провайдер. */
  lastMessages: ChatMessage[] | null;
}

export function textResponse(text: string): ProviderResponse {
  return { content: text, tool_calls: [] };
}

export function toolCallResponse(
  name: string,
  args: unknown,
  id = "call_mock_1",
  content: string | null = null,
): ProviderResponse {
  return {
    content,
    tool_calls: [{ id, name, arguments: args }],
  };
}

/**
 * Провайдер с очередью ответов: каждый chat() забирает следующий ответ;
 * когда очередь кончилась — «(mock: конец скрипта)».
 *
 * opts.delayMs — искусственная задержка перед ответом (отменяемая через
 * signal): нужна для тестов «ввод во время генерации» и проверки abort
 * во время запроса (L33/L16).
 */
export function createMockProvider(
  responses: ProviderResponse[],
  opts?: { delayMs?: number },
): MockProvider {
  const provider: MockProvider = {
    name: "mock",
    calls: 0,
    lastMessages: null,
    async chat(
      messages: ChatMessage[],
      _tools: ToolSpec[],
      chatOpts?: ChatOptions,
    ): Promise<ProviderResponse> {
      provider.calls++;
      provider.lastMessages = messages;
      if (chatOpts?.signal?.aborted) throw abortError();
      const res =
        provider.calls <= responses.length
          ? responses[provider.calls - 1]
          : textResponse("(mock: конец скрипта)");
      if (opts?.delayMs && opts.delayMs > 0) {
        await delay(opts.delayMs, chatOpts?.signal);
      }
      if (chatOpts?.onText && res.content) chatOpts.onText(res.content);
      return res;
    },
  };
  return provider;
}

/** Задержка с отменой по сигналу (AbortError при abort). */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abortError(): Error {
  const err = new Error("запрос прерван");
  err.name = "AbortError";
  return err;
}
