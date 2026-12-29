// Менеджер контекста: компактизация истории под токенный бюджет.
//
// Бюджет считается в токенах (HARNESS_CTX) и учитывает: системный промпт
// (первое system-сообщение), определения инструментов, саму историю и резерв
// под генерацию ответа.
//
// Порядок компактизации (щадим полезную информацию и KV-кеш):
//   1. если всё влезает — история не трогается вообще (полное переиспользование
//      prompt-кеша сервера);
//   2. сначала сокращаются СТАРЫЕ результаты инструментов (свежие остаются целыми);
//   3. затем удаляются старые ходы целиком.
// Всегда сохраняются: system-голова, исходная задача (первое user-сообщение),
// последний запрос со всей цепочкой tool_calls/tool после него. Целостность пар
// assistant.tool_calls ↔ tool не нарушается.

import type { ChatMessage } from "../types.ts";
import { withoutImages } from "../images.ts";
import type { TokenCounter } from "./tokens.ts";

/** Накладные токены на сообщение (role-специальные токены, пример чат-шаблона). */
export const ROLE_OVERHEAD_TOKENS = 12;
/** Токены на каркас чат-шаблона (BOS/EOS/служебные сегменты). */
export const TEMPLATE_BASE_TOKENS = 32;
/** Аргументы tool-call короче этого порога не сокращаются при компактизации. */
export const SHRINK_ARGS_MIN_CHARS = 200;

export function historyChars(history: ChatMessage[]): number {
  let total = 0;
  for (const m of history) {
    total += (m.content ?? "").length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
  }
  return total;
}

/** Сериализация сообщения для точного подсчёта токенов (используется и в тестах). */
export function serializeMessage(m: ChatMessage): string {
  return JSON.stringify({
    role: m.role,
    content: m.content,
    tool_calls: m.tool_calls,
    tool_call_id: m.tool_call_id,
    name: m.name,
  });
}

export interface CompactBudget {
  /** Полное окно контекста в токенах (HARNESS_CTX). */
  totalTokens: number;
  /** Резерв под генерацию ответа. */
  reserveTokens: number;
  /** Токены определений инструментов (отправляются вместе с историей). */
  toolsTokens: number;
  /**
   * Токены каркаса чат-шаблона, замеренные на фактическом запросе
   * (/chat/completions/input_tokens либо /apply-template + /tokenize).
   * Не заданы — используется приблизительная константа TEMPLATE_BASE_TOKENS.
   */
  templateTokens?: number;
  signal?: AbortSignal;
}

/**
 * Историю невозможно уложить в бюджет даже после компактизации
 * (головохвост сам по себе длиннее окна). Отправлять переполненный
 * контекст серверу нельзя — возвращаем понятную ошибку.
 */
export class ContextOverflowError extends Error {
  readonly estimatedTokens: number;
  readonly usableTokens: number;
  constructor(estimatedTokens: number, usableTokens: number) {
    super(
      `контекст переполнен: после компактизации история ≈${estimatedTokens} токенов, доступно ${usableTokens}`,
    );
    this.name = "ContextOverflowError";
    this.estimatedTokens = estimatedTokens;
    this.usableTokens = usableTokens;
  }
}

/** Наглядные счётчики компактизации — для отчётов и живых тестов. */
export interface CompactionStats {
  /** Сколько старых tool-результатов сокращено (фаза 1). */
  shrunkResults: number;
  /** Сколько старых групп tool-calls с сокращёнными аргументами (фаза 1б). */
  shrunkArgs: number;
  /** Сколько старых блоков удалено (фаза 2). */
  droppedBlocks: number;
}

/**
 * Возвращает историю, укладывающуюся в бюджет. Если бюджет не задан
 * (totalTokens <= 0) — история не ограничивается искусственно.
 * stats (опционально) — наружу отдаётся, сколько именно сокращено/удалено.
 */
export async function compactHistory(
  history: ChatMessage[],
  budget: CompactBudget,
  counter: TokenCounter,
  stats?: CompactionStats,
): Promise<ChatMessage[]> {
  if (budget.totalTokens <= 0) return history;
  const usable =
    budget.totalTokens -
    budget.reserveTokens -
    budget.toolsTokens -
    (budget.templateTokens ?? TEMPLATE_BASE_TOKENS);

  const countAll = async (msgs: ChatMessage[]): Promise<number> => {
    let total = 0;
    for (const m of msgs) {
      budget.signal?.throwIfAborted();
      total += (await counter.count(serializeMessage(m), budget.signal)) + ROLE_OVERHEAD_TOKENS;
      // Vision tokenization depends on the model. Never tokenize the base64 as text.
      for (const image of m.images ?? []) total += image.estimatedTokens ?? 1024;
    }
    return total;
  };

  let msgs = history;
  let total = await countAll(msgs);
  if (total <= usable) return msgs; // влезает — не трогаем (макс. переиспользование KV-кеша)

  const current = msgs.findLastIndex((message) => message.role === "user");
  for (let i = 0; i < current && total > usable; i++) {
    if (!msgs[i]!.images?.length) continue;
    msgs = [...msgs];
    msgs[i] = withoutImages(msgs[i]!);
    total = await countAll(msgs);
  }
  if (total <= usable) return msgs;

  // Фаза 1: сокращаем старые результаты инструментов. Последние два оставляем
  // нетронутыми — они нужны модели для текущего шага.
  const toolIdx: number[] = [];
  msgs.forEach((m, i) => {
    if (m.role === "tool") toolIdx.push(i);
  });
  for (let k = 0; k < toolIdx.length - 2 && total > usable; k++) {
    const i = toolIdx[k]!;
    const m = msgs[i]!;
    const full = (m.content ?? "").length;
    const stub = `[результат сокращён при компактизации: ${full} симв.]`;
    if (stub.length >= full) continue;
    const next = [...msgs];
    next[i] = { ...m, content: stub };
    msgs = next;
    if (stats) stats.shrunkResults += 1;
    total = await countAll(msgs);
  }
  if (total <= usable) return msgs;

  // Фаза 1б: сокращаем аргументы старых ЗАВЕРШЁННЫХ групп tool-calls.
  // id/name сохраняются — пары assistant.tool_calls ↔ tool не рвутся,
  // история остаётся валидной. Свежие две группы не трогаем: они нужны
  // текущему шагу. Исходная задача в голове истории не меняется.
  const callIdx: number[] = [];
  msgs.forEach((m, i) => {
    if (m.role === "assistant" && m.tool_calls?.length) callIdx.push(i);
  });
  for (let g = 0; g < callIdx.length - 2 && total > usable; g++) {
    const i = callIdx[g]!;
    const m = msgs[i]!;
    const tcs = m.tool_calls!;
    const hasBigArgs = tcs.some((tc) => String(tc.arguments ?? "").length >= SHRINK_ARGS_MIN_CHARS);
    if (!hasBigArgs) continue;
    const next = [...msgs];
    next[i] = {
      ...m,
      tool_calls: tcs.map((tc) => ({
        ...tc,
        arguments: `{"_shortened":true,"chars":${String(tc.arguments ?? "").length}}`,
      })),
    };
    msgs = next;
    if (stats) stats.shrunkArgs += 1;
    total = await countAll(msgs);
  }
  if (total <= usable) return msgs;

  // Фаза 2: удаляем старые ходы. Голова (system + исходная задача) и хвост
  // (последний запрос + цепочка вызовов) сохраняются всегда.
  let firstUser = -1;
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]!.role === "user") {
      firstUser = i;
      break;
    }
  }
  if (firstUser === -1) return msgs;
  const head = msgs.slice(0, firstUser + 1); // system-голова + исходная задача
  const rest = msgs.slice(firstUser + 1);

  // Блоки: каждый user или assistant начинает новый блок; tool-результаты
  // прилипают к своему assistant. Раньше assistant с tool_calls прилипал к
  // предыдущему блоку — соседние tool-группы сливались в одну и фаза 2 не
  // могла удалить только старую группу.
  const blocks: ChatMessage[][] = [];
  let cur: ChatMessage[] = [];
  for (const m of rest) {
    const startsNew = m.role === "user" || m.role === "assistant";
    if (startsNew && cur.length > 0) {
      blocks.push(cur);
      cur = [];
    }
    cur.push(m);
  }
  if (cur.length > 0) blocks.push(cur);

  // Удаляем самые старые блоки, пока текущая конфигурация не влезает.
  // Сохраняем последний user и свежий блок вызовов. Более старые
  // промежуточные вызовы можно удалить целиком вместе с результатами.
  const lastUser = rest.findLastIndex((m) => m.role === "user");
  const protectedIndex = lastUser < 0 ? -1 : blocks.findIndex((block) => block[0] === rest[lastUser]);
  const retained = (from: number): ChatMessage[] => [
    ...head,
    ...blocks.filter((_, i) => i >= from || i === protectedIndex).flat(),
  ];
  let keepFrom = 0;
  while (
    keepFrom < blocks.length - 1 &&
    (await countAll(retained(keepFrom))) > usable
  ) {
    keepFrom++;
  }
  if (stats) stats.droppedBlocks += keepFrom - (protectedIndex >= 0 && protectedIndex < keepFrom ? 1 : 0);
  const result = retained(keepFrom);

  // Даже после компактизации не влезает (головохвост длиннее окна) —
  // переполненный контекст не отправляем, а возвращаем честную ошибку.
  const finalCount = await countAll(result);
  if (finalCount > usable) {
    throw new ContextOverflowError(finalCount, usable);
  }
  return result;
}
