// Реестр инструментов: сборка встроенного набора и спеков для провайдера.

import type { Tool, ToolSpec } from "../types.ts";
import { editFileTool, readFileTool, writeFileTool } from "./fs.ts";
import { runShellTool } from "./shell.ts";
import { webSearchTool } from "./web.ts";

export function builtinTools(): Tool[] {
  // Ровно 5 инструментов: меньше инструментов — меньше контекста и меньше
  // соблазна для локальной модели ошибиться. Код list_dir/search_files
  // сохранён в fs.ts/search.ts, но в реестр намеренно не включён.
  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    runShellTool,
    webSearchTool,
  ];
}

export function toolSpecs(tools: Tool[]): ToolSpec[] {
  return tools.map((t) => t.spec);
}

export function findTool(tools: Tool[], name: string): Tool | undefined {
  return tools.find((t) => t.spec.name === name);
}
