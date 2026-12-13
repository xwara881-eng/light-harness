// Поиск файлов по glob-пути внутри workspace. Обход без зависимостей,
// ограничен по числу проверенных файлов и совпадений.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { Tool, ToolContext } from "../types.ts";

const MAX_SCANNED = 20_000;
const MAX_RESULTS = 200;
const RESULT_LIMIT = 6_000;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".strata"]);

function globRegex(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") {
        i++;
        out += "(?:.*/)?";
      } else out += ".*";
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(out + "$");
}

export const globFilesTool: Tool = {
  spec: {
    name: "glob_files",
    description: "Find workspace files by glob path, for example src/**/*.ts or **/*test*.ts. Skips dependency and build folders.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Workspace-relative glob: *, ** and ? are supported" },
      },
      required: ["pattern"],
    },
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const raw = args["pattern"];
    if (typeof raw !== "string" || !raw.trim()) throw new Error("нужен glob pattern");
    if (raw.length > 500) throw new Error("glob pattern слишком длинный (максимум 500 символов)");
    const pattern = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (path.posix.isAbsolute(pattern) || pattern.split("/").includes("..") || /^[a-z]:/i.test(pattern)) {
      throw new Error("glob pattern должен оставаться внутри workspace");
    }
    const matcher = globRegex(pattern);
    const root = path.resolve(ctx.cwd);
    const matches: string[] = [];
    let scanned = 0;

    async function walk(dir: string, relative: string): Promise<void> {
      if (scanned >= MAX_SCANNED || matches.length >= MAX_RESULTS) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scanned >= MAX_SCANNED || matches.length >= MAX_RESULTS) return;
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        scanned++;
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
        else if (entry.isFile() && matcher.test(rel)) matches.push(rel);
      }
    }

    await walk(root, "");
    if (!matches.length) return `glob «${pattern}»: совпадений нет (проверено ${scanned} записей)`;
    const result = matches.join("\n");
    const suffix = `\n…[показано ${matches.length}${scanned >= MAX_SCANNED ? `; проверено максимум ${MAX_SCANNED}` : matches.length >= MAX_RESULTS ? `; лимит ${MAX_RESULTS}` : ""}]`;
    return result.length <= RESULT_LIMIT ? result : result.slice(0, RESULT_LIMIT - suffix.length) + suffix;
  },
};
