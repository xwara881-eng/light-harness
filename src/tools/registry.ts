// Реестр инструментов: сборка встроенного набора и спеков для провайдера.

import type { Tool, ToolSpec } from "../types.ts";
import { editFileTool, listDirTool, readFileTool, writeFileTool } from "./fs.ts";
import { globFilesTool } from "./glob.ts";
import { searchFilesTool } from "./search.ts";
import { MODE_TOOL_NAMES, type AgentMode } from "../agent/modes.ts";
import { runShellTool } from "./shell.ts";
import { webSearchTool } from "./web.ts";

export function builtinTools(webTool = webSearchTool): Tool[] {
  // Ровно 5 инструментов: меньше инструментов — меньше контекста и меньше
  // соблазна для локальной модели ошибиться. Код list_dir/search_files
  // сохранён в fs.ts/search.ts, но в реестр намеренно не включён.
  return [readFileTool, writeFileTool, editFileTool, runShellTool, webTool];
}

export function modeTools(mode: AgentMode, webTool = webSearchTool): Tool[] {
  return [...builtinTools(webTool), globFilesTool, searchFilesTool, listDirTool]
    .filter((tool) => MODE_TOOL_NAMES[mode].includes(tool.spec.name));
}

export function toolSpecs(tools: Tool[]): ToolSpec[] {
  return tools.map((t) => t.spec);
}

export function findTool(tools: Tool[], name: string): Tool | undefined {
  return tools.find((t) => t.spec.name === name);
}
