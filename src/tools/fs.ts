// Файловые инструменты, confined в рабочую область (cwd).
// Все пути разрешаются от cwd; выход за пределы — ошибка.
// Защита от symlinks: путь проверяется и лексически, и по реальному пути
// (deepest существующий предок разрешается через realpath), поэтому ссылка
// внутри workspace, ведущая наружу, отклоняется.

import { constants, promises as fs } from "node:fs";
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
  if (typeof p !== "string" || !p.trim()) throw new Error("нужен непустой путь");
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
  return abs;
}

export const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;

/** Read bounded regular UTF-8 files only, even if a file grows after stat. */
export async function readBoundedText(abs: string, signal?: AbortSignal, maxBytes = MAX_TEXT_FILE_BYTES): Promise<{text: string; bytes: number}> {
  const tooLarge = () => new Error(`Файл больше ${Math.floor(maxBytes / (1024*1024))} МиБ; используй ограниченное чтение другим инструментом.`);
  signal?.throwIfAborted();
  const initial = await fs.stat(abs);
  if (!initial.isFile()) throw new Error("ожидался обычный текстовый файл");
  if (initial.size > maxBytes) throw tooLarge();
  const handle = await fs.open(abs, constants.O_RDONLY | (process.platform !== "win32" ? constants.O_NONBLOCK : 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile()) throw new Error("ожидался обычный текстовый файл");
    if (actual.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      signal?.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge();
      const part = chunk.subarray(0, bytesRead);
      if (part.includes(0)) throw new Error("ожидался текстовый UTF-8 файл, обнаружены бинарные данные");
      chunks.push(part);
    }
    signal?.throwIfAborted();
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, total)); }
    catch { throw new Error("ожидался текстовый UTF-8 файл, кодировка не поддерживается"); }
    return {text, bytes:total};
  } finally { await handle.close(); }
}

export const readFileTool: Tool = {
  spec: {
    name: "read_file",
    description: "Read file lines.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path" },
        offset: { type: "number", description: "First line, default 1" },
        limit: { type: "number", description: "Max lines, default 150" },
        charOffset: { type: "number", description: "Character offset into first line, default 0" },
      },
      required: ["path"],
    },
  },
  async execute(args, ctx) {
    const abs = await safePath(ctx, args["path"]);
    const { text } = await readBoundedText(abs, ctx.signal).catch(error => {
      if (error?.code !== "ENOENT") throw error;
      throw new Error(`Файл не найден (ENOENT): ${args.path}. Проверь путь через list_dir или попроси пользователя указать его.`);
    });
    if (!text) return "(пустой файл)";
    const lines = text.split("\n");
    const offsetRaw = args["offset"];
    const limitRaw = args["limit"];
    const charOffsetRaw = args["charOffset"];
    const offset = typeof offsetRaw === "number" && Number.isFinite(offsetRaw) ? Math.max(1, Math.floor(offsetRaw)) : 1;
    const limit = typeof limitRaw === "number" && Number.isFinite(limitRaw) ? Math.max(1, Math.floor(limitRaw)) : DEFAULT_READ_LIMIT;
    const charOffset =
      typeof charOffsetRaw === "number" && Number.isFinite(charOffsetRaw)
        ? Math.max(0, Math.floor(charOffsetRaw))
        : 0;
    const start = offset - 1;
    if (start >= lines.length) {
      throw new Error(`offset ${offset} за пределами файла: в нём ${lines.length} строк(и)`);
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
    let first = firstFull.slice(charOffset);
    let truncatedFirst = false;
    if (first.length > budget) {
      first = first.slice(0, budget);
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
      hints.push(`файл длиннее: всего ${lines.length} строк; продолжай с offset=${end + 1}`);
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
    description: "Create a file or replace it entirely.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path" },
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
    await fs.mkdir(path.dirname(abs), { recursive: true });
    ctx.signal?.throwIfAborted();
    await fs.writeFile(abs, content, "utf8");
    return `записано ${content.length} символов в ${args["path"]}`;
  },
};

export const editFileTool: Tool = {
  spec: {
    name: "edit_file",
    description: "Replace only the requested unique fragment.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path" },
        old_text: { type: "string" },
        new_text: { type: "string" },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  async execute(args, ctx) {
    const abs = await safePath(ctx, args["path"]);
    const oldText = args["old_text"];
    const newText = args["new_text"];
    if (typeof oldText !== "string" || !oldText) throw new Error("нужен непустой old_text");
    if (typeof newText !== "string") throw new Error("нужен строковый new_text");
    const { text } = await readBoundedText(abs, ctx.signal);
    let count = 0;
    let idx = text.indexOf(oldText);
    while (idx !== -1) {
      count++;
      idx = text.indexOf(oldText, idx + oldText.length);
    }
    if (count === 0) {
      throw new Error(`old_text не найден в файле ${args["path"]} — проверь, что фрагмент скопирован точно`);
    }
    if (count > 1) {
      throw new Error(`old_text встречается в файле ${args["path"]} ${count} раз — расширь фрагмент контекстом, чтобы он был уникален`);
    }
    // Функция-replacer: newText вставляется дословно, без интерпретации
    // спецпоследовательностей $&, $1, $`, $' и $$ в String.replace.
    ctx.signal?.throwIfAborted();
    await fs.writeFile(abs, text.replace(oldText, () => newText), "utf8");
    return `изменено: ${args["path"]} (заменено 1 вхождение)`;
  },
};

export const listDirTool: Tool = {
  spec: {
    name: "list_dir",
    description: "List workspace files recursively (up to 500 entries). Use once to locate a missing file instead of guessing paths.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Папка относительно рабочей области (по умолчанию корень)" } },
    },
  },
  async execute(args, ctx) {
    const abs = await safePath(ctx, typeof args["path"] === "string" && args["path"].trim() ? args["path"] : ".");
    const out: string[] = [];
    const skip = new Set(["node_modules", ".git", "dist", ".strata"]);
    async function walk(dir: string, prefix: string, depth: number): Promise<void> {
      if (out.length >= 500 || depth > 6) return;
      let entries;
      try {
        ctx.signal?.throwIfAborted();
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (depth === 0 || ctx.signal?.aborted) throw error;
        return;
      }
      for (const e of entries) {
        if (out.length >= 500) return;
        if (skip.has(e.name)) continue;
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
          out.push(`${rel}/`);
          await walk(path.join(dir, e.name), rel, depth + 1);
        } else {
          out.push(rel);
        }
      }
    }
    await walk(abs, "", 0);
    return out.length ? out.join("\n") : "(папка пуста)";
  },
};
