import { createHash } from "node:crypto";
// Учёт токенов контекста.
// Для llama.cpp (и серверов, совместимых с его API) используем серверный
// токенизатор: POST /tokenize {"content": "..."} -> {"tokens": [...]}.
// Накладные токены чат-шаблона НЕ берутся из исходного кода Jinja (источник
// шаблона не отражает реальный запрос): меряем фактический запрос через
//   1) POST /chat/completions/input_tokens {messages, tools}, либо
//   2) POST /apply-template {messages, tools} + /tokenize к результату;
// если API нет — приблизительная оценка (константа в бюджете).
// Если серверного токенизатора нет вовсе — оценка по символам.

/** Приблизительная оценка токенов: ~4 латинских символа на токен, ~2 многобайтовых. */
export function estimateTokens(text: string): number {
  let mb = 0, ascii = 0;
  for (const ch of text) { if ((ch.codePointAt(0) ?? 0) > 0x7f) mb++; else ascii++; }
  return Math.ceil(ascii / 4 + mb / 2);
}

export interface TokenCounter {
  readonly kind: "server" | "heuristic";
  /** Число токенов в тексте (может использовать кеш). */
  count(text: string, signal?: AbortSignal): Promise<number>;
  /**
   * Токены реального чат-шаблона сервера (llama.cpp: GET /props →
   * chat_template, затем POST /tokenize). Если сервер не отдал шаблон —
   * undefined, и бюджет использует константку TEMPLATE_BASE_TOKENS.
   */
  readonly templateTokens?: number;
}

/** Канонический запрос для замера каркаса шаблона (небольшой, детерминированный). */
const CANONICAL_MESSAGES = [
  { role: "system", content: "S" },
  { role: "user", content: "U" },
];
const CANONICAL_TOOLS = [
  {
    type: "function",
    function: {
      name: "probe_tool",
      description: "d",
      parameters: { type: "object", properties: {} },
    },
  },
];

export function heuristicCounter(): TokenCounter {
  return {
    kind: "heuristic",
    async count(text: string, signal?: AbortSignal): Promise<number> {
      signal?.throwIfAborted();
      return estimateTokens(text);
    },
  };
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, outer?: AbortSignal): Promise<Response> {
  // The timeout must survive receipt of headers and cover resp.json()/text().
  const deadline = AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...init, signal: outer ? AbortSignal.any([deadline, outer]) : deadline });
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<unknown | null> {
  try {
    const resp = await fetchWithTimeout(
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      timeoutMs,
    );
    if (!resp.ok) return null;
    return await resp.json().catch(() => null);
  } catch {
    return null;
  }
}

/** Число из правдоподобных форм JSON-ответа сервера. */
function pickNumber(json: unknown): number | null {
  if (typeof json === "number" && Number.isFinite(json)) return json;
  if (json && typeof json === "object") {
    const j = json as Record<string, unknown>;
    for (const key of ["input_tokens", "prompt_tokens", "n_tokens", "total_tokens"]) {
      if (typeof j[key] === "number" && Number.isFinite(j[key])) return j[key] as number;
    }
    if (Array.isArray(j["tokens"])) return (j["tokens"] as unknown[]).length;
    const usage = j["usage"];
    if (usage && typeof usage === "object") {
      const u = usage as Record<string, unknown>;
      if (typeof u["prompt_tokens"] === "number") return u["prompt_tokens"];
    }
  }
  return null;
}

/** Результат /apply-template: строка-рендер или null, если эндпоинта нет. */
async function applyTemplate(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const resp = await fetchWithTimeout(
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      timeoutMs,
    );
    if (!resp.ok) return null;
    const ct = resp.headers.get("content-type") ?? "";
    const text = await resp.text();
    if (ct.includes("json")) {
      try {
        const j = JSON.parse(text) as Record<string, unknown>;
        for (const key of ["template", "text", "content", "prompt", "result"]) {
          if (typeof j[key] === "string") return j[key] as string;
        }
        return null;
      } catch {
        return text;
      }
    }
    return text;
  } catch {
    return null;
  }
}

/**
 * Замер накладных токенов чат-шаблона на ФАКТИЧЕСКОМ запросе (messages+tools).
 * Измеренный total вычитаем сырое содержимое того же запроса, чтобы overhead
 * не дублировал счёт истории (history) и toolsTokens. Если эндпоинтов нет —
 * undefined: бюджет использует константу TEMPLATE_BASE_TOKENS.
 */
async function measureTemplateOverhead(
  root: string,
  headers: Record<string, string>,
  request: (content: string) => Promise<number | null>,
  timeoutMs: number,
): Promise<number | undefined> {
  const body = { messages: CANONICAL_MESSAGES, tools: CANONICAL_TOOLS };
  const rawText =
    CANONICAL_MESSAGES.map((m) => m.content ?? "").join("\n") + JSON.stringify(CANONICAL_TOOLS);
  const raw = await request(rawText);
  if (raw === null) return undefined;
  let total: number | null = null;
  // 1) прямой эндпоинт подсчёта входных токенов, если сервер его даёт;
  const direct = await postJson(
    `${root}/chat/completions/input_tokens`,
    body,
    headers,
    timeoutMs,
  );
  if (direct !== null) total = pickNumber(direct);
  // 2) иначе рендерим реальный запрос шаблоном и токенизируем результат;
  if (total === null) {
    const rendered = await applyTemplate(`${root}/apply-template`, body, headers, timeoutMs);
    if (rendered !== null) total = await request(rendered);
  }
  if (total === null) return undefined;
  return Math.max(0, total - raw);
}

/**
 * Пробует серверный токенизатор llama.cpp. При успехе возвращает счётчик
 * с мемоизацией (одинаковые тексты не пересылаются повторно), при любой
 * неудаче — приблизительный счётчик.
 */
export async function createTokenCounter(
  baseUrl: string,
  apiKey?: string,
  timeoutMs = 3000,
): Promise<TokenCounter> {
  const base = baseUrl.replace(/\/+$/, "");
  const root = base.endsWith("/v1") ? base.slice(0, -"/v1".length) : base;
  const url = `${root}/tokenize`;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;

  const request = async (content: string, signal?: AbortSignal): Promise<number | null> => {
    signal?.throwIfAborted();
    try {
      const resp = await fetchWithTimeout(
        url,
        { method: "POST", headers, body: JSON.stringify({ content }) },
        timeoutMs, signal,
      );
      if (!resp.ok) { void resp.body?.cancel().catch(() => {}); return null; }
      const json = (await resp.json()) as { tokens?: unknown };
      if (!Array.isArray(json.tokens)) return null;
      return json.tokens.length;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  };

  // Проба: если эндпоинт не отвечает — остаёмся на приблизительной оценке.
  const probe = await request("harness-tokenizer-probe");
  if (probe === null) return heuristicCounter();

  // Реальный запрос с messages и tools: input_tokens либо apply-template.
  // Исходный код Jinja из /props намеренно НЕ токенизируется.
  const templateTokens = await measureTemplateOverhead(root, headers, request, timeoutMs);

  const memo = new Map<string, number>();
  return {
    kind: "server",
    templateTokens,
    async count(text: string, signal?: AbortSignal): Promise<number> {
      signal?.throwIfAborted();
      // Do not retain serialized history as Map keys after compaction.
      const key = createHash("sha256").update(text).digest("hex");
      const hit = memo.get(key);
      if (hit !== undefined) { memo.delete(key); memo.set(key, hit); return hit; }
      const n = await request(text, signal);
      if (n === null) return estimateTokens(text); // a transient estimate is not memoized
      if (memo.size >= 4096) memo.delete(memo.keys().next().value!);
      memo.set(key, n);
      return n;
    },
  };
}