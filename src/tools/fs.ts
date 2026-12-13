// Файловые инструменты, confined в рабочую область (cwd).
// Все пути разрешаются от cwd; выход за пределы — ошибка.
// Защита от symlinks: путь проверяется и лексически, и по реальному пути
// (deepest существующий предок разрешается через realpath), поэтому ссылка
// внутри workspace, ведущая наружу, отклоняется.

import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Tool, ToolContext } from "../types.ts";

const DEFAULT_READ_LIMIT = 150; // строк по умолчанию
// Лимит результата согласован с обрезкой tool-результатов в цикле агента
// (MAX_TOOL_RESULT_CHARS = 4000): read_file сам укладывается в бюджет,
// поэтому хвостовая подсказка «продолжай с offset=N» не обрезается.
const RESULT_LIMIT = 4000; // символов на read_file (вместе с подсказкой)
const HINT_RESERVE = 120; // запас под строку-подсказку

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "" || path.isAbsolute(rel)) return false;
  // Сегментная проверка (L31): ".." как имя файла — не выход за корень.
  return !rel.split(/[\\/]/).some((s) => s === "..");
}

/**
 * Реальный путь abs: deepest существующий предок разрешается через realpath
 * (это разворачивает ВСЮ цепочку ссылок, включая промежуточные junction),
 * к нему приклеиваются несуществующие хвосты. Битую ссылку считаем
 * подозрительной и отклоняем — куда она должна вести, неизвестно.
 */
async function resolveRealPath(abs: string): Promise<string> {
  let cur = abs;
  const missing: string[] = [];
  for (;;) {
    try {
      await fs.lstat(cur);
      break;
    } catch {
      // не существует — поднимаемся к предку
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs; // ничего не существует — остаётся лексическая проверка
    missing.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    const real = await fs.realpath(cur);
    return path.join(real, ...missing);
  } catch {
    throw new Error(`подозрительная символическая ссылка: ${abs}`);
  }
}

export async function safePath(ctx: ToolContext, p: unknown): Promise<string> {
  if (typeof p !== "string" || !p.trim())
    throw new Error("нужен непустой путь");
  const root = path.resolve(ctx.cwd);
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  // Побайтово-сегментная проверка (L31): ".." как сегмент — выход наружу;
  // имя вроде "..notes" сегментом ".." НЕ является и внутри проекта разрешено.
  const segments = rel.split(/[\\/]/).filter((s) => s !== "");
  if (segments.includes("..") || path.isAbsolute(rel)) {
    // Сообщение должно быть действенным для модели: назвать рабочую область
    // и показать формулу правильного относительного пути — иначе слабые
    // модели зацикливаются на абсолютных путях вне workspace.
    throw new Error(
      `путь вне рабочей области: ${p}. Рабочая область: ${root}. ` +
        `Укажи относительный путь от неё, например "notes.md" или "src\\notes.md".`,
    );
  }
  // Symlink-защита: реальный путь (включая всех предков) должен остаться в workspace.
  let rootReal = root;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    // workspace не существует — mkdir создаст его позже; лексической проверки достаточно
  }
  const realAbs = await resolveRealPath(abs);
  if (!isInside(rootReal, realAbs) && realAbs !== rootReal) {
    throw new Error(
      `путь вне рабочей области (символическая ссылка?): ${p}. Рабочая область: ${root}. ` +
        `Укажи относительный путь внутри неё.`,
    );
  }
  return realAbs;
}

const MAX_BYTES = 16 * 1024 * 1024;

async function snapshot(file: string) {
  try {
    const s = await fs.stat(file, { bigint: true });
    if (!s.isFile() || s.size > MAX_BYTES)
      throw new Error("Нужен обычный файл до 16 МиБ");
    return {
      id: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`,
      mode: Number(s.mode & 0o777n),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function readText(file: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const before = await snapshot(file);
  if (!before) throw new Error(`ENOENT: файл не найден: ${file}`);
  const bytes = await fs.readFile(file, { signal });
  if (bytes.includes(0)) throw new Error("Бинарный файл не поддерживается");
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  return { before, text };
}

async function commit(
  file: string,
  text: string,
  before: Awaited<ReturnType<typeof snapshot>>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (Buffer.byteLength(text) > MAX_BYTES)
    throw new Error("Результат больше 16 МиБ");
  const tmp = path.join(path.dirname(file), `.harness-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, text, {
      flag: "wx",
      signal,
      mode: 0o600,
      flush: true,
    });
    if (before) await fs.chmod(tmp, before.mode);
    if ((await snapshot(file))?.id !== before?.id)
      throw new Error("Файл изменён извне, перечитайте его");
    signal?.throwIfAborted();
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

export const readFileTool: Tool = {
  spec: {
    name: "read_file",
    description: "Read text lines from a file in the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the workspace",
        },
        offset: {
          type: "number",
          description: "First line to read, 1-based (default 1)",
        },
        limit: {
          type: "number",
          description: "Max lines to return (default 150)",
        },
        charOffset: {
          type: "number",
          description:
            "Start position within the first line (default 0); use to continue a truncated long line",
        },
      },
      required: ["path"],
    },
  },
  async execute(args, ctx) {
    const abs = await safePath(ctx, args["path"]);
    const { text } = await readText(abs, ctx.signal);
    if (!text) return "(пустой файл)";
    const lines = text.split("\n");
    const offsetRaw = args["offset"];
    const limitRaw = args["limit"];
    const charOffsetRaw = args["charOffset"];
    const offset =
      typeof offsetRaw === "number" && Number.isFinite(offsetRaw)
        ? Math.max(1, Math.floor(offsetRaw))
        : 1;
    const limit =
      typeof limitRaw === "number" && Number.isFinite(limitRaw)
        ? Math.max(1, Math.floor(limitRaw))
        : DEFAULT_READ_LIMIT;
    const charOffset =
      typeof charOffsetRaw === "number" && Number.isFinite(charOffsetRaw)
        ? Math.max(0, Math.floor(charOffsetRaw))
        : 0;
    const start = offset - 1;
    if (start >= lines.length) {
      throw new Error(
        `offset ${offset} за пределами файла: в нём ${lines.length} строк(и)`,
      );
    }
    const firstFull = lines[start]!;
    if (charOffset > firstFull.length) {
      throw new Error(
        `charOffset ${charOffset} за пределами строки ${offset}: в строке ${firstFull.length} символов`,
      );
    }
    // Пустые строки сохраняются: строки собираются в массив и объединяются
    // через \n, а не «приклеиваются с проверкой непустоты» — иначе ведущие
    // пустые строки терялись бы.
    const budget = RESULT_LIMIT - HINT_RESERVE;
    const picked: string[] = [];
    // Первая строка: может начинаться с charOffset и обрезаться, если сама
    // длиннее бюджета — тогда продолжение выдаётся подсказкой charOffset.
    if (charOffset > 0 && /[\uDC00-\uDFFF]/.test(firstFull[charOffset] ?? ""))
      throw new Error("charOffset внутри символа");
    let first = firstFull.slice(charOffset);
    let truncatedFirst = false;
    if (first.length > budget) {
      first = first.slice(
        0,
        /[\uD800-\uDBFF]/.test(first[budget - 1]!) ? budget - 1 : budget,
      );
      truncatedFirst = true;
    }
    picked.push(first);
    let used = first.length;
    // Дальше — только ЦЕЛЫЕ строки, пока влезает в бюджет вместе с подсказкой.
    let end = start + 1; // эксклюзивный индекс первой непрочитанной строки
    while (end < lines.length && end - start < limit) {
      const line = lines[end]!;
      if (used + 1 + line.length > budget) break;
      picked.push(line);
      used += 1 + line.length;
      end++;
    }
    let result = picked.join("\n");
    // Подсказки продолжения: обрезанная длинная строка продолжается через
    // charOffset, остальные строки — через offset. Информация не теряется.
    const hints: string[] = [];
    if (truncatedFirst) {
      hints.push(
        `строка ${offset} длиннее: показаны первые ${first.length} из ${firstFull.length - charOffset}; продолжить строку: offset=${offset}, charOffset=${charOffset + first.length}`,
      );
    }
    if (end < lines.length) {
      hints.push(
        `файл длиннее: всего ${lines.length} строк; продолжай с offset=${end + 1}`,
      );
    }
    if (hints.length) {
      let hint = `\n…[${hints.join("; ")}]`;
      if (result.length + hint.length > RESULT_LIMIT) {
        hint = truncatedFirst
          ? `\n…[продолжи строку: offset=${offset}, charOffset=${charOffset + first.length}]`
          : `\n…[продолжай с offset=${end + 1}]`;
      }
      result += hint;
    }
    return result;
  },
};

export const writeFileTool: Tool = {
  spec: {
    name: "write_file",
    description:
      "Create or overwrite a text file, creating parent folders as needed.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the workspace",
        },
        content: { type: "string", description: "Full file contents" },
      },
      required: ["path", "content"],
    },
  },
  async execute(args, ctx) {
    const abs = await safePath(ctx, args["path"]);
    const content = args["content"];
    if (typeof content !== "string") throw new Error("нужен строковый content");
    ctx.signal?.throwIfAborted();
    const before = await snapshot(abs);
    ctx.signal?.throwIfAborted();
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await commit(
      before ? await fs.realpath(abs) : abs,
      content,
      before,
      ctx.signal,
    );
    return `записано ${content.length} символов в ${args["path"]}`;
  },
};

export const editFileTool: Tool = {
  spec: {
    name: "edit_file",
    description:
      "Replace one occurrence of old_text with new_text in a file. Fails if old_text is missing or not unique.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the workspace",
        },
        old_text: { type: "string", description: "Exact fragment to find" },
        new_text: { type: "string", description: "Replacement fragment" },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  async execute(args, ctx) {
    const abs = await safePath(ctx, args["path"]);
    const oldText = args["old_text"];
    const newText = args["new_text"];
    if (typeof oldText !== "string" || !oldText)
      throw new Error("нужен непустой old_text");
    if (typeof newText !== "string")
      throw new Error("нужен строковый new_text");
    const { text, before } = await readText(abs, ctx.signal);
    let count = 0;
    let idx = text.indexOf(oldText);
    while (idx !== -1) {
      count++;
      idx = text.indexOf(oldText, idx + 1);
    }
    if (count === 0) {
      throw new Error(
        `old_text не найден в файле ${args["path"]} — проверь, что фрагмент скопирован точно`,
      );
    }
    if (count > 1) {
      throw new Error(
        `old_text встречается в файле ${args["path"]} ${count} раз — расширь фрагмент контекстом, чтобы он был уникален`,
      );
    }
    // Функция-replacer: newText вставляется дословно, без интерпретации
    // спецпоследовательностей $&, $1, $`, $' и $$ в String.replace.
    await commit(
      await fs.realpath(abs),
      text.replace(oldText, () => newText),
      before,
      ctx.signal,
    );
    return `изменено: ${args["path"]} (заменено 1 вхождение)`;
  },
};
