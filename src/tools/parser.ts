// Толерантный парсер tool-calls — ядро надёжности харнесса.
// Локальные модели выдают аргументы по-разному: строгий JSON, JSON внутри
// ```json-блока, объект с мусором вокруг, незакрытые скобки, хвостовые запятые,
// сырые переносы строк внутри строк. Воронка ниже идёт от строгого к мягоку;
// первое срабатывание побеждает. Ничего не упало — вызов считается провальным,
// и цикл агента отправляет модели объяснение, чтобы она перегенерировала вызов.

export type ParseOk = { ok: true; args: Record<string, unknown>; repaired: boolean };
export type ParseFail = { ok: false; error: string };
export type ParseResult = ParseOk | ParseFail;

/** Разбирает аргументы tool-call (строку JSON или уже объект). */
export function parseToolArgs(raw: unknown): ParseResult {
  if (raw == null) return { ok: true, args: {}, repaired: false };
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ok: true, args: raw as Record<string, unknown>, repaired: false };
  }
  const text = String(raw).trim();
  if (!text) return { ok: true, args: {}, repaired: false };

  // 1) строгий JSON
  const strict = tryParseObject(text);
  if (strict) return { ok: true, args: strict, repaired: false };

  // 2) ```json … ``` блок
  const fenced = extractFence(text);
  if (fenced) {
    const p = tryParseObject(fenced) ?? tryParseObject(repairJson(fenced));
    if (p) return { ok: true, args: p, repaired: true };
  }

  // 3) сбалансированный объект где угодно в тексте (мусор вокруг)
  const balanced = extractBalancedObject(text);
  if (balanced) {
    const p = tryParseObject(balanced) ?? tryParseObject(repairJson(balanced));
    if (p) return { ok: true, args: p, repaired: true };
  }

  // 4) ремонт всего текста
  const repaired = tryParseObject(repairJson(text));
  if (repaired) return { ok: true, args: repaired, repaired: true };

  return { ok: false, error: `не удалось разобрать аргументы: ${summarize(text)}` };
}

/**
 * Компактный явный маркер текстового tool-вызова. Вызовы принимаются только
 * со строки, начинающейся с этого маркера, — иначе произвольный JSON в ответе
 * модели (примеры, цитаты, данные) ошибочно принимался бы за команды.
 */
export const TEXT_TOOL_MARKER = "TOOL:";

/**
 * Разбирает текстовые tool-вызовы вида `TOOL:{"name": "...", "arguments": {...}}`.
 * Нативные tool_calls остаются основным каналом; этот — запасной для моделей
 * без поддержки function calling. Примеры JSON в тексте игнорируются.
 */
export function parseTextToolCalls(content: string | null): Array<{ name: string; arguments: unknown }> {
  if (!content) return [];
  const out: Array<{ name: string; arguments: unknown }> = [];
  const seen = new Set<string>();
  let fence: { marker: string; count: number } | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (boundary) {
      const marker = boundary[1]![0]!, count = boundary[1]!.length;
      if (!fence) fence = { marker, count };
      else if (fence.marker === marker && count >= fence.count && !boundary[2]!.trim()) fence = undefined;
      continue;
    }
    if (fence || /^(?: {4}|\t)/.test(rawLine)) continue;
    const line = rawLine.trim();
    if (!line.startsWith(TEXT_TOOL_MARKER)) continue;
    const rest = line.slice(TEXT_TOOL_MARKER.length).trim();
    if (!rest) continue;
    const obj = tryParseObject(rest) ?? tryParseObject(repairJson(rest));
    if (!obj) continue; // битый маркерный вызов — пропускаем, не угадываем
    const name = obj["name"];
    if (typeof name !== "string" || !name) continue;
    const args = obj["arguments"] ?? obj["parameters"] ?? obj["args"] ?? {};
    const key = `${name}:${JSON.stringify(args)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, arguments: args });
  }
  return out;
}

/** Текст tool-result'а, объясняющий модели, как исправить вызов (self-retry). */
export function repairHint(name: string, error: string): string {
  return (
    `[harness] Ошибка разбора аргумента инструмента "${name}": ${error}. ` +
    `Вызови инструмент заново, передав аргументы одним корректным JSON-объектом ` +
    `без markdown и пояснений.`
  );
}

// ---------- внутренности ----------

function tryParseObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    return null;
  } catch {
    return null;
  }
}

function extractFence(text: string): string | null {
  const m = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text);
  return m && m[1] ? m[1].trim() : null;
}

/** Первый сбалансированный {…} в тексте (учитывает строки и экранирование). */
function extractBalancedObject(text: string): string | null {
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (inStr) {
      if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) return text.slice(start, i + 1);
      if (depth < 0) return null;
    }
  }
  return null;
}

/**
 * Ремонт: сырые control-символы в строках, хвостовые запятые (только вне строк),
 * баланс скобок. Оборотванную строку НЕ закрываем и значения не угадываем:
 * такой ремонт возвращает текст как есть, разбор падает, цикл отправляет
 * модели self-retry с объяснением ошибки.
 */
export function repairJson(text: string): string {
  const t = escapeRawControlChars(text);
  return balanceBraces(removeTrailingCommas(t));
}

/** Убирает запятые перед } или ] только вне строковых литералов. */
function removeTrailingCommas(text: string): string {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (esc) {
      out += ch;
      esc = false;
      continue;
    }
    if (inStr && ch === "\\") {
      out += ch;
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      out += ch;
      continue;
    }
    if (ch === "," && !inStr) {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      const next = text[j];
      if (next === "}" || next === "]") continue; // хвостовая запятая — пропускаем
    }
    out += ch;
  }
  return out;
}

function escapeRawControlChars(text: string): string {
  let out = "";
  let inStr = false;
  let esc = false;
  for (const ch of text) {
    if (esc) {
      out += ch;
      esc = false;
      continue;
    }
    if (inStr && ch === "\\") {
      out += ch;
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      out += ch;
      continue;
    }
    if (inStr) {
      if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function balanceBraces(text: string): string {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (const ch of text) {
    if (esc) {
      esc = false;
      continue;
    }
    if (inStr) {
      if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      const open = stack.pop();
      if (!open) return text; // лишняя закрывающая скобка — ремонт не помогает
      if ((open === "{") !== (ch === "}")) return text; // перепутанные типы
    }
  }
  // Оборванную строку не закрываем: это угадывание содержимого аргумента.
  // Отдаём текст как есть — JSON.parse упадёт, парсер вернёт ошибку,
  // цикл агента отправит модели self-retry.
  if (inStr) return text;
  let t = text;
  while (stack.length) t += stack.pop() === "{" ? "}" : "]";
  return t;
}

function summarize(text: string): string {
  const head = text.slice(0, 120).replace(/\s+/g, " ");
  return text.length > 120 ? `${head}… (${text.length} симв.)` : head;
}