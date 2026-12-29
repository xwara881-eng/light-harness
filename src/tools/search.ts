// Поиск подстрок по файлам рабочей области. Без зависимостей: свой обход.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { Tool, ToolContext } from "../types.ts";
import { safePath, readBoundedText } from "./fs.ts";

const MAX_FILES = 2000;
const MAX_HITS = 100;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const LINE_LIMIT = 300; // символов строки в выдаче

export const searchFilesTool: Tool = {
  spec: {
    name: "search_files",
    description: "Ищет подстроку (регистронезависимо) по текстовым файлам рабочей области.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Искомая подстрока" },
        path: { type: "string", description: "Папка поиска (по умолчанию корень)" },
      },
      required: ["query"],
    },
  },
  async execute(args, ctx) {
    const query = args["query"];
    if (typeof query !== "string" || !query) throw new Error("нужен непустой query");
    const root = await safePath(ctx, typeof args["path"] === "string" ? args["path"] : ".");
    const needle = query.toLowerCase();
    const skip = new Set(["node_modules", ".git", "dist"]);
    const files: string[] = [];
    let incomplete = false;
    let skipped = 0;
    let visited = 0;

    async function walk(dir: string): Promise<void> {
      ctx.signal?.throwIfAborted();
      if (files.length >= MAX_FILES || visited >= 20_000) { incomplete = true; return; }
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch { incomplete = true; return; }
      for (const e of entries) {
        ctx.signal?.throwIfAborted();
      if (files.length >= MAX_FILES || visited >= 20_000) { incomplete = true; return; }
        visited++;
        if (skip.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) await walk(abs);
        else if (e.isFile()) files.push(abs);
      }
    }
    await walk(root);

    const hits: string[] = [];
    let scannedBytes = 0;
    for (const file of files) {
      ctx.signal?.throwIfAborted();
      if (hits.length >= MAX_HITS || scannedBytes >= MAX_SCAN_BYTES) { incomplete = true; break; }
      let text: string;
      try {
        await safePath(ctx, file);
        const allowance = Math.min(MAX_FILE_BYTES, MAX_SCAN_BYTES - scannedBytes);
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size > allowance) { skipped++; continue; }
        scannedBytes += stat.size; // charge failed/binary reads too
        const read = await readBoundedText(file, ctx.signal, allowance);
        text = read.text;
        scannedBytes += Math.max(0, read.bytes - stat.size);
      } catch {
        ctx.signal?.throwIfAborted();
        skipped++;
        continue;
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
    const body = hits.length ? hits.join("\n") : `ничего не найдено по «${query}»`;
    const partial = skipped || incomplete || body.length > 3900;
    if (!partial) return body;
    const note = `\n…[поиск неполный: пропущено файлов ${skipped}; ограничения размера, доступа или числа записей; уточни путь/запрос]`;
    return body.slice(0, 4000 - note.length) + note;
  },
};