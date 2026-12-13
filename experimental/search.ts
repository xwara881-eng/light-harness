// Поиск подстрок по файлам рабочей области. Без зависимостей: свой обход.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { Tool } from "../src/types.ts";
import { safePath } from "../src/tools/fs.ts";

// Экспериментальные инструменты: не входят в реестр и архив приложения.
export const listDirTool: Tool = {
  spec: {
    name: "list_dir",
    description: "Список файлов рабочей области (рекурсивно, до 500 записей).",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
  async execute(args, ctx) {
    const abs = await safePath(
      ctx,
      typeof args["path"] === "string" ? args["path"] : ".",
    );
    const out: string[] = [];
    const skip = new Set(["node_modules", ".git", "dist", ".strata"]);
    async function walk(
      dir: string,
      prefix: string,
      depth: number,
    ): Promise<void> {
      if (out.length >= 500 || depth > 6) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= 500) return;
        if (skip.has(e.name)) continue;
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        out.push(e.isDirectory() ? `${rel}/` : rel);
        if (e.isDirectory()) await walk(path.join(dir, e.name), rel, depth + 1);
      }
    }
    await walk(abs, "", 0);
    return out.length ? out.join("\n") : "(папка пуста)";
  },
};

const MAX_FILES = 2000;
const MAX_HITS = 100;
const LINE_LIMIT = 300; // символов строки в выдаче

export const searchFilesTool: Tool = {
  spec: {
    name: "search_files",
    description:
      "Ищет подстроку (регистронезависимо) по текстовым файлам рабочей области.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Искомая подстрока" },
        path: {
          type: "string",
          description: "Папка поиска (по умолчанию корень)",
        },
      },
      required: ["query"],
    },
  },
  async execute(args, ctx) {
    const query = args["query"];
    if (typeof query !== "string" || !query)
      throw new Error("нужен непустой query");
    const root = await safePath(
      ctx,
      typeof args["path"] === "string" ? args["path"] : ".",
    );
    const needle = query.toLowerCase();
    const skip = new Set(["node_modules", ".git", "dist"]);
    const files: string[] = [];

    async function walk(dir: string): Promise<void> {
      if (files.length >= MAX_FILES) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (files.length >= MAX_FILES) return;
        if (skip.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) await walk(abs);
        else if (e.isFile()) files.push(abs);
      }
    }
    await walk(root);

    const hits: string[] = [];
    for (const file of files) {
      if (hits.length >= MAX_HITS) break;
      let text: string;
      try {
        const buf = await fs.readFile(file);
        text = buf.toString("utf8");
      } catch {
        continue; // бинарники/ошибки доступа пропускаем
      }
      if (!text.toLowerCase().includes(needle)) continue;
      const lines = text.split(/\r?\n/);
      lines.forEach((line, i) => {
        if (hits.length < MAX_HITS && line.toLowerCase().includes(needle)) {
          const rel = path.relative(ctx.cwd, file).replaceAll("\\", "/");
          hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, LINE_LIMIT)}`);
        }
      });
    }
    return hits.length ? hits.join("\n") : `ничего не найдено по «${query}»`;
  },
};
