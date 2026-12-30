// Реестр инструментов: сборка встроенного набора и спеков для провайдера.

import type { Tool, ToolSpec } from "../types.ts";
import { editFileTool, listDirTool, readFileTool, writeFileTool } from "./fs.ts";
import { globFilesTool } from "./glob.ts";
import { searchFilesTool } from "./search.ts";
import { MODE_TOOL_NAMES, type AgentMode } from "../agent/modes.ts";
import { runShellTool } from "./shell.ts";
import { webSearchTool } from "./web.ts";
import { calculateTool } from "./calculate.ts";

export function builtinTools(webTool = webSearchTool): Tool[] {
  // Базовый набор для прямых вызовов API. CLI и TUI выбирают инструменты через modeTools.
  return [readFileTool, writeFileTool, editFileTool, runShellTool, webTool];
}

export function modeTools(mode: AgentMode, webTool = webSearchTool): Tool[] {
  return [...builtinTools(webTool), globFilesTool, searchFilesTool, listDirTool, calculateTool]
    .filter((tool) => MODE_TOOL_NAMES[mode].includes(tool.spec.name));
}

export function toolSpecs(tools: Tool[]): ToolSpec[] {
  return tools.map((t) => t.spec);
}

export function findTool(tools: Tool[], name: string): Tool | undefined {
  return tools.find((t) => t.spec.name === name);
}
