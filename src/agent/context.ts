import type { ChatMessage, ToolSpec } from "../types.ts";
import type { TokenCounter } from "./tokens.ts";

export const ROLE_OVERHEAD_TOKENS = 12;
export const TEMPLATE_BASE_TOKENS = 32;
export const SHRINK_ARGS_MIN_CHARS = 200;
export const COMPACTED_BOUNDARY = "[контекст сокращён]";

export function historyChars(history: ChatMessage[]): number {
  return history.reduce(
    (sum, m) =>
      sum +
      (m.content ?? "").length +
      (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
    0,
  );
}

function argsText(args: unknown): string {
  return typeof args === "string" ? args : JSON.stringify(args ?? {});
}

// Один формат для расчёта бюджета и запроса к провайдеру.
export function wireMessage(m: ChatMessage) {
  return {
    role: m.role,
    content: m.content,
    tool_calls: m.tool_calls?.length
      ? m.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: argsText(tc.arguments) },
        }))
      : undefined,
    tool_call_id: m.tool_call_id,
    name: m.name,
  };
}

export function wireTool(spec: ToolSpec) {
  return { type: "function", function: spec };
}

export function serializeMessage(m: ChatMessage): string {
  return JSON.stringify(wireMessage(m));
}

export interface CompactBudget {
  totalTokens: number;
  reserveTokens: number;
  toolsTokens: number;
  templateTokens?: number;
  signal?: AbortSignal;
}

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

export interface CompactionStats {
  shrunkResults: number;
  shrunkArgs: number;
  droppedBlocks: number;
}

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
  const cost = async (m: ChatMessage) => {
    budget.signal?.throwIfAborted();
    return (
      (await counter.count(serializeMessage(m), budget.signal)) +
      ROLE_OVERHEAD_TOKENS
    );
  };
  const costs: number[] = [];
  const groups: number[] = [];
  let total = 0;
  for (const [i, m] of history.entries()) {
    costs.push(await cost(m));
    total += costs[i]!;
    if (m.role === "assistant" && m.tool_calls?.length) groups.push(i);
  }
  if (total <= usable) return history;

  const messages = history.slice();
  const delta = { shrunkResults: 0, shrunkArgs: 0, droppedBlocks: 0 };
  async function shrink(
    i: number,
    replacement: ChatMessage,
    key: "shrunkResults" | "shrunkArgs",
  ) {
    const next = await cost(replacement);
    if (next >= costs[i]!) return;
    total += next - costs[i]!;
    costs[i] = next;
    messages[i] = replacement;
    delta[key]++;
  }
  // Последние две группы (включая все результаты каждой пачки) не сокращаем.
  const boundary = groups.at(-2) ?? 0;
  for (let i = 0; i < boundary && total > usable; i++) {
    const m = messages[i]!;
    if (
      m.role !== "tool" ||
      !m.content ||
      m.content.startsWith("[результат сокращён")
    )
      continue;
    const content = `[результат сокращён при компактизации: ${m.content.length} симв.]`;
    if (content.length < m.content.length)
      await shrink(i, { ...m, content }, "shrunkResults");
  }
  for (const i of groups) {
    if (i >= boundary || total <= usable) break;
    const m = messages[i]!;
    const tool_calls = m.tool_calls!.map((tc) => {
      const chars = argsText(tc.arguments).length;
      return chars < SHRINK_ARGS_MIN_CHARS
        ? tc
        : { ...tc, arguments: JSON.stringify({ _shortened: true, chars }) };
    });
    if (tool_calls.some((tc, j) => tc !== m.tool_calls![j]))
      await shrink(i, { ...m, tool_calls }, "shrunkArgs");
  }

  // Удаляем только законченные ходы между первым и последним сообщениями
  // пользователя. Последнее задание и вся его цепочка остаются атомарно.
  const first = messages.findIndex((m) => m.role === "user");
  const last = messages.findLastIndex((m) => m.role === "user");
  const removed = new Set<number>();
  const oldTurns: number[][] = [];
  let current: number[] = [];
  for (let i = first + 1; first >= 0 && i < last; i++) {
    if (messages[i]!.role === "user" && current.length) {
      oldTurns.push(current);
      current = [];
    }
    current.push(i);
  }
  if (current.length) oldTurns.push(current);
  const boundaryMessage: ChatMessage = { role: "assistant", content: COMPACTED_BOUNDARY };
  let bridge = false;
  for (const turn of oldTurns) {
    if (total <= usable) break;
    for (const i of turn) {
      removed.add(i);
      total -= costs[i]!;
    }
    delta.droppedBlocks++;
    if (!bridge && first >= 0) {
      // The first user is preserved as an anchor. Once its completed
      // reply block is removed, insert and account for a short assistant
      // marker; otherwise strict templates see adjacent user roles.
      total += await cost(boundaryMessage);
      bridge = true;
    }
  }
  if (total > usable) throw new ContextOverflowError(total, usable);
  budget.signal?.throwIfAborted();
  if (stats) {
    stats.shrunkResults += delta.shrunkResults;
    stats.shrunkArgs += delta.shrunkArgs;
    stats.droppedBlocks += delta.droppedBlocks;
  }
  const result = messages.filter((_, i) => !removed.has(i));
  if (bridge) result.splice(first + 1, 0, boundaryMessage);
  return result;
}
