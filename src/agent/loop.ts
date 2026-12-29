// Цикл агента: от пользовательского сообщения до финального текста.
// Надёжность: ретрай при неразобранных аргументах (self-retry через tool-result),
// таймауты инструментов, ошибки инструментов возвращаются модели как результат,
// отмена по AbortSignal, лимит шагов.

import type {
  ChatMessage,
  Provider,
  Tool,
  ToolCall,
  ToolSpec,
} from "../types.ts";
import { findTool, toolSpecs } from "../tools/registry.ts";
import {
  parseToolArgs,
  parseTextToolCalls,
  repairHint,
} from "../tools/parser.ts";
import { compactHistory, ContextOverflowError, wireTool } from "./context.ts";
import type { CompactionStats } from "./context.ts";
import { heuristicCounter, type TokenCounter } from "./tokens.ts";

export const DEFAULT_SYSTEM_PROMPT =
  "You are a coding agent in a command-line tool. Use the available tools to inspect and change files and to run commands. " +
  "Read a file before editing it. Do not invent file contents. " +
  "Call tools via the native tool_calls API; only if it is unavailable, put each call on its own line starting with TOOL: " +
  'like TOOL:{"name":"read_file","arguments":{"path":"a.txt"}}. ' +
  "When the task is done, reply with plain text and no tool calls.";

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | {
      type: "tool_result";
      id: string;
      name: string;
      ok: boolean;
      result: string;
    }
  | { type: "tool_parse_error"; name: string; error: string }
  | { type: "step"; n: number }
  /** Текст рассуждений, если сервер отдаёт их отдельно (reasoning). */
  | { type: "reasoning"; text: string }
  /** Расход токенов и скорость — если сервер сообщил usage. */
  | {
      type: "usage";
      promptTokens?: number;
      completionTokens?: number;
      elapsedMs: number;
      /** Заполнение контекста (0..1), если задан бюджет. */
      contextFill?: number;
    };

export interface AgentOptions {
  maxSteps?: number;
  toolTimeoutMs?: number;
  systemPrompt?: string;
  /**
   * Полное окно контекста в токенах (HARNESS_CTX). Не задано или 0 —
   * история искусственно не ограничивается.
   */
  contextTokens?: number;
  /** Счётчик токенов: серверный токенизатор llama.cpp или приблизительный. */
  tokenCounter?: TokenCounter;
  /** Резерв под генерацию в токенах; по умолчанию min(2048, contextTokens/8). */
  generationReserve?: number;
  /** Гейт подтверждения: вернуть false — не выполнять вызов (например, y/N в CLI). */
  confirm?: (name: string, argsText: string) => Promise<boolean>;
  cwd?: string;
  onEvent?: (e: AgentEvent) => void;
  signal?: AbortSignal;
}

const DEFAULT_MAX_STEPS = 12;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const MAX_PARSE_RETRIES = 2; // подряд неразобранных вызовов, прежде чем сдаться
const MAX_TOOL_RESULT_CHARS = 4000; // результат инструмента не раздувает контекст

function truncateToolResult(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return (
    text.slice(0, MAX_TOOL_RESULT_CHARS) +
    `\n…[результат обрезан: показано ${MAX_TOOL_RESULT_CHARS} из ${text.length} символов]`
  );
}

export class Agent {
  provider: Provider;
  tools: Tool[];
  opts: AgentOptions;
  history: ChatMessage[];
  /** Наглядные счётчики компактизации за последний send() — для отчётов. */
  compactionStats: CompactionStats = {
    shrunkResults: 0,
    shrunkArgs: 0,
    droppedBlocks: 0,
  };
  /** Защита от зацикливания: вызов (name+args) → последний результат и число повторов. */
  private repeatGuard = new Map<string, { result: string; count: number }>();

  constructor(provider: Provider, tools: Tool[], opts: AgentOptions = {}) {
    this.provider = provider;
    this.tools = tools;
    this.opts = opts;
    this.history = [
      { role: "system", content: opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT },
    ];
  }

  reset(): void {
    this.opts.tokenCounter?.clear?.();
    this.compactionStats = {
      shrunkResults: 0,
      shrunkArgs: 0,
      droppedBlocks: 0,
    };
    this.history = [
      {
        role: "system",
        content: this.opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      },
    ];
    this.repeatGuard.clear();
  }

  async send(userText: string): Promise<string> {
    this.checkAbort();
    // Recover the dialogue boundary after a transport failure, cancellation
    // or step limit. Keep the already-recorded tool results, but do not send
    // two user messages in succession (strict local chat templates reject it).
    const previousMessage = this.history.at(-1);
    if (previousMessage?.role === "user" || previousMessage?.role === "tool") {
      this.history.push({
        role: "assistant",
        content: "[harness] Предыдущий запрос завершился без финального ответа.",
      });
    }
    // Anti-loop живёт внутри одного запроса: на новый пользовательский запрос
    // счётчики сбрасываются, чтобы не блокировать легитимные повторные вызовы.
    this.repeatGuard.clear();
    this.compactionStats = {
      shrunkResults: 0,
      shrunkArgs: 0,
      droppedBlocks: 0,
    };
    const pending: ChatMessage = { role: "user", content: userText };
    const mutations = new Map<string, string>();
    const refused = new Set<string>();

    const maxSteps = this.opts.maxSteps ?? DEFAULT_MAX_STEPS;
    const timeoutMs = this.opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const specs: ToolSpec[] = toolSpecs(this.tools);
    let parseRetries = 0;
    let synthesisOnly = false;

    for (let step = 1; step <= maxSteps; step++) {
      this.checkAbort();
      this.opts.onEvent?.({ type: "step", n: step });

      // Перед каждым запросом компактизуем историю под токенный бюджет (если задан).
      // Если всё влезает — история не меняется: начало и определения инструментов
      // остаются стабильными, серверный KV-кеш переиспользуется полностью.
      if (this.opts.contextTokens && this.opts.contextTokens > 0) {
        const counter = this.opts.tokenCounter ?? heuristicCounter();
        const reserve =
          this.opts.generationReserve ??
          this.provider.maxTokens ??
          Math.min(2048, Math.floor(this.opts.contextTokens / 8));
        const toolsTokens = specs.length && !synthesisOnly
          ? await counter.count(
              JSON.stringify(specs.map(wireTool)),
              this.opts.signal,
            )
          : 0;
        try {
          this.history = await compactHistory(
            step === 1 ? [...this.history, pending] : this.history,
            {
              totalTokens: this.opts.contextTokens,
              reserveTokens: reserve,
              toolsTokens,
              templateTokens: counter.templateTokens,
              signal: this.opts.signal,
            },
            counter,
            this.compactionStats,
          );
        } catch (err) {
          // Историю невозможно уложить в бюджет — переполненный контекст
          // не отправляем, возвращаем понятную ошибку.
          if (err instanceof ContextOverflowError) {
            return `[harness] Контекст переполнен: даже после компактизации история (≈${err.estimatedTokens} токенов) не помещается в бюджет ${this.opts.contextTokens} токенов (HARNESS_CTX). Сужь задачу или увеличь HARNESS_CTX.`;
          }
          throw err;
        }
      } else if (step === 1) this.history.push(pending);

      this.checkAbort();
      const t0 = Date.now();
      const res = await this.provider.chat(this.history, synthesisOnly ? [] : specs, {
        signal: this.opts.signal,
        onText: (delta) =>
          this.opts.onEvent?.({ type: "text_delta", text: delta }),
      });
      this.checkAbort();
      const elapsedMs = Date.now() - t0;

      // Показываем расход токенов и скорость, если сервер их сообщил.
      if (
        res.usage &&
        (res.usage.promptTokens !== undefined ||
          res.usage.completionTokens !== undefined)
      ) {
        this.opts.onEvent?.({
          type: "usage",
          promptTokens: res.usage.promptTokens,
          completionTokens: res.usage.completionTokens,
          elapsedMs,
          contextFill:
            this.opts.contextTokens && res.usage.promptTokens !== undefined
              ? res.usage.promptTokens / this.opts.contextTokens
              : undefined,
        });
      }

      // Reasoning, если сервер отдаёт его отдельно (LM Studio, r1-модели):
      // служебная строка, в историю и в ответ не попадает.
      if (res.reasoning)
        this.opts.onEvent?.({ type: "reasoning", text: res.reasoning });

      // Запасной канал: текстовые вызовы с явным маркером TOOL:, если штатных tool_calls нет.
      // Произвольный JSON в тексте (примеры, цитаты) не выполняется.
      // Провайдеры могут не присылать поле tool_calls вовсе — не падаем.
      if (res.incomplete) {
        this.history.push({ role: "assistant", content: res.content ?? "" });
        return "[harness] Поток оборвался до [DONE]. Вызовы не выполнены.";
      }
      let calls = res.tool_calls ?? [];
      if (!calls.length) {
        const hidden = parseTextToolCalls(res.content);
        calls = hidden.map((h, i) => ({
          id: `call_text_${step}_${i}`,
          name: h.name,
          arguments: h.arguments,
        }));
      }

      // Генерация оборвана (finish_reason=length): оборванными могут быть любые
      // вызовы — и нативные tool_calls, и текстовые TOOL:-строки (последняя могла
      // обрезаться на середине). Фрагменты вызовов выполнять нельзя.
      if (res.finishReason === "length") {
        this.history.push({ role: "assistant", content: res.content ?? "" });
        return calls.length
          ? "[harness] Генерация прервана (finish_reason=length): tool-call оборван и не выполнялся. Повтори задачу."
          : "[harness] Генерация прервана (finish_reason=length): ответ неполный. Увеличь лимит или попроси продолжение.";
      }

      if (res.finishReason && ["content_filter","cancelled","canceled","error","incomplete"].includes(res.finishReason)) {
        const message = `[harness] Сервер завершил запрос с finish_reason=${res.finishReason}. Вызовы не выполнены, ответ неполный.`;
        this.history.push({ role: "assistant", content: res.content?.trim() ? res.content : message });
        return message;
      }
      if (synthesisOnly && calls.length) {
        const message = "[harness] Модель не вернула финальный ответ при повторе без инструментов. Дополнительные вызовы не выполнены.";
        this.history.push({ role: "assistant", content: message });
        return message;
      }
      if (!calls.length) {
        if (res.finishReason === "tool_calls") {
          const message = "[harness] Сервер завершил запрос с finish_reason=tool_calls, но не вернул ни одного вызова.";
          this.history.push({ role: "assistant", content: message });
          return message;
        }
        const text = res.content ?? "";
        if (!text.trim()) {
          // Local models sometimes terminate a valid assistant turn without
          // final text. Retry at most once within maxSteps, without schema or
          // tool execution, retaining the actual user and tool-result history.
          if (!synthesisOnly && step < maxSteps) {
            synthesisOnly = true;
            continue;
          }
          const message = "[harness] Модель не вернула финальный текст. Повтори задачу или проверь лимит генерации.";
          this.history.push({ role: "assistant", content: message });
          return message;
        }
        this.history.push({ role: "assistant", content: text });
        return text;
      }

      const ids = new Set<string>();
      for (const call of calls) {
        if (
          typeof call.id !== "string" ||
          !call.id ||
          ids.has(call.id) ||
          typeof call.name !== "string" ||
          !call.name
        ) {
          throw new Error(
            "Некорректные или повторяющиеся идентификаторы вызовов",
          );
        }
        ids.add(call.id);
      }
      // Some local servers restart their generated IDs on every completion.
      // Keep native IDs when possible, but give cross-batch collisions an
      // unambiguous wire ID, reserving all IDs in the current batch as well.
      const priorIds = new Set(this.history.flatMap(m => m.tool_calls?.map(c => c.id) ?? []));
      let suffix = 0;
      calls = calls.map(call => {
        if (!priorIds.has(call.id)) return call;
        let id: string;
        do { id = `call_legacy_${++suffix}`; } while (priorIds.has(id) || ids.has(id));
        ids.add(id);
        return {...call, id};
      });
      this.history.push({
        role: "assistant",
        content: res.content,
        tool_calls: calls,
      });

      // Каждый assistant.tool_call обязан получить свой tool-результат, иначе
      // история становится невалидной для провайдера. При отмене (Ctrl+C)
      // невыполненные вызовы получают результат «отменено», и только потом
      // AbortError уходит наверх.
      const answered = new Set<string>();
      const pushResult = (
        call: ToolCall,
        ok: boolean,
        result: string,
      ): void => {
        this.history.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: result,
        });
        answered.add(call.id);
        this.opts.onEvent?.({
          type: "tool_result",
          id: call.id,
          name: call.name,
          ok,
          result,
        });
      };
      try {
        for (let ci = 0; ci < calls.length; ci++) {
          const call = calls[ci]!;
          this.checkAbort();
          const argsText =
            typeof call.arguments === "string"
              ? call.arguments
              : JSON.stringify(call.arguments);
          this.opts.onEvent?.({
            type: "tool_call",
            id: call.id,
            name: call.name,
            arguments: argsText,
          });

          const parsed = parseToolArgs(call.arguments);
          if (!parsed.ok) {
            parseRetries++;
            this.opts.onEvent?.({
              type: "tool_parse_error",
              name: call.name,
              error: parsed.error,
            });
            this.history.push({
              role: "tool",
              tool_call_id: call.id,
              name: call.name,
              content: repairHint(call.name, parsed.error),
            });
            answered.add(call.id);
            if (parseRetries > MAX_PARSE_RETRIES) {
              // Остальные вызовы пачки обязаны получить результаты, иначе
              // история станет невалидной (tool_calls без tool-результатов).
              for (const rest of calls.slice(ci + 1)) {
                pushResult(
                  rest,
                  false,
                  "[harness] Не выполнено: аргументы инструмента не разобраны.",
                );
              }
              return "[harness] Модель несколько раз не смогла сформировать корректные аргументы. Попробуй переформулировать запрос.";
            }
            continue;
          }
          parseRetries = 0;

          // Защита от зацикливания: тот же вызов (имя+аргументы) с тем же
          // результатом уже выполнялся дважды — третий раз не выполняем.
          const key = `${call.name}\u0000${JSON.stringify(Object.entries(parsed.args).sort(([a], [b]) => a.localeCompare(b)))}`;
          const mutating = ["write_file", "edit_file", "run_shell"].includes(
            call.name,
          );
          // An explicit refusal belongs to this user turn. Reordered JSON
          // keys or a repaired equivalent call do not grant new approval.
          // A new send() starts a new decision scope; distinct calls work.
          if (refused.has(key)) {
            pushResult(
              call,
              false,
              `Вызов ранее отклонён пользователем: ${call.name}. Повтор не выполняется и не запрашивает подтверждение в этой задаче. Выбери другой разрешённый подход.`,
            );
            continue;
          }
          const previous = mutations.get(key);
          if (previous !== undefined) {
            pushResult(
              call,
              false,
              `[harness] Повтор действия пропущен. Предыдущий результат: ${previous}`,
            );
            continue;
          }
          const prev = this.repeatGuard.get(key);
          if (prev && prev.count >= 2) {
            pushResult(
              call,
              false,
              `${prev.result}\n[harness] Повторный вызов: этот вызов уже выполнялся с тем же результатом. Цикл.`,
            );
            for (const rest of calls.slice(ci + 1)) {
              pushResult(
                rest,
                false,
                "[harness] Остановлено: обнаружен цикл повторяющихся вызовов.",
              );
            }
            return "[harness] Остановлен: обнаружен цикл — один и тот же вызов инструмента повторяется с теми же аргументами и результатом. Измени подход или уточни задачу.";
          }

          const tool = findTool(this.tools, call.name);
          let result: string;
          let ok = true;
          let cacheable = false;
          const allowed =
            !this.opts.confirm ||
            (await this.opts.confirm(call.name, argsText));
          this.checkAbort();
          if (!allowed) {
            refused.add(key);
            ok = false;
            result = `Вызов отменён пользователем: ${call.name}. Не выполняй эту команду без явного запроса.`;
          } else if (!tool) {
            ok = false;
            cacheable = true;
            result = `Неизвестный инструмент: ${call.name}. Доступны: ${this.tools.map((t) => t.spec.name).join(", ")}`;
          } else {
            cacheable = true;
            try {
              result = truncateToolResult(
                await runWithTimeout(
                  (signal) =>
                    tool.execute(parsed.args, {
                      cwd: this.opts.cwd ?? process.cwd(),
                      signal,
                    }),
                  timeoutMs,
                  `инструмент ${call.name} не ответил за ${timeoutMs} мс`,
                  this.opts.signal,
                ),
              );
            } catch (err) {
              if (isAbortError(err)) throw err; // отмена — не ошибка инструмента
              ok = false;
              result = truncateToolResult(
                `Ошибка инструмента: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            if (mutating && (ok || call.name === "run_shell")) {
              mutations.set(key, result);
              this.repeatGuard.clear(); // чтение после изменения получает актуальный результат
            }
          }
          if (cacheable) {
            const seen = this.repeatGuard.get(key);
            if (seen && seen.result === result) {
              seen.count++;
              if (seen.count >= 2) {
                result += `\n[harness] Примечание: этот вызов уже делался с тем же результатом (повтор №${seen.count}). Не повторяй его без изменения аргументов.`;
              }
            } else {
              this.repeatGuard.set(key, { result, count: 1 });
            }
          }
          pushResult(call, ok, result);
        }
      } catch (err) {
        for (const call of calls) {
          if (answered.has(call.id)) continue;
          this.history.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: isAbortError(err)
              ? "[harness] Операция отменена пользователем. Проверь состояние перед повтором."
              : "[harness] Выполнение прервано из-за ошибки.",
          });
        }
        throw err;
      }
    }
    return "[harness] Остановлен: достигнут лимит шагов. Сужу задачу или увеличь maxSteps.";
  }

  private checkAbort(): void {
    if (this.opts.signal?.aborted) {
      const err = new Error("агент прерван");
      err.name = "AbortError";
      throw err;
    }
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/**
 * Запускает операцию с таймаутом и отменой:
 * - по таймауту — отклоняется с понятным сообщением и дёргает AbortSignal,
 *   чтобы инструмент успел прибрать за собой (убить процесс и т.п.);
 * - внешний signal (Ctrl+C) тоже отменяет операцию.
 * Фоновых операций без отмены не остаётся: и таймаут, и отмена гасят signal.
 */
function runWithTimeout<T>(
  factory: (signal: AbortSignal) => Promise<T>,
  ms: number,
  message: string,
  external?: AbortSignal,
): Promise<T> {
  const ac = new AbortController();
  external?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = (): void => ac.abort();
  if (external) {
    if (external.aborted) ac.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message)); // сначала сообщение, потом отмена — иначе race выберет AbortError
      ac.abort();
    }, ms);
  });
  const aborted = new Promise<never>((_, reject) => {
    ac.signal.addEventListener(
      "abort",
      () => {
        const err = new Error("операция отменена");
        err.name = "AbortError";
        reject(err);
      },
      { once: true },
    );
  });
  return Promise.race([
    (async () => factory(ac.signal))(),
    timeout,
    aborted,
  ]).finally(() => {
    clearTimeout(timer);
    external?.removeEventListener("abort", onExternalAbort);
  }) as Promise<T>;
}
