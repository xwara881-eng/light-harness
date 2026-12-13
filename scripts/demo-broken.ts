// Демо-сценарий: модель намеренно выдаёт битые tool-вызовы и текстовые
// вызовы с маркером TOOL:; харнесс чинит их воронкой разбора, не выполняет
// JSON-примеры из прозы и рвёт циклы одинаковых вызовов.
// Запуск: npm run demo

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "../src/agent/loop.ts";
import { builtinTools } from "../src/tools/registry.ts";
import {
  createMockProvider,
  textResponse,
  toolCallResponse,
} from "../src/llm/mock.ts";

const cwd = mkdtempSync(path.join(tmpdir(), "harness-demo-"));
const provider = createMockProvider([
  // 1) аргументы — не JSON вовсе → само-ретрай
  toolCallResponse("write_file", "путь - t.txt контент - привет", "c1"),
  // 2) JSON с хвостовой запятой и незакрытой скобкой → воронка чинит
  toolCallResponse(
    "write_file",
    '{"path": "t.txt", "content": "привет, мир"',
    "c2",
  ),
  // 3) чтение через ```json-блок с мусором вокруг
  toolCallResponse(
    "read_file",
    'Готово!\n```json\n{"path": "t.txt",}\n```\nНадеюсь, так верно.',
    "c3",
  ),
  // 4) текстовый вызов с явным маркером TOOL: (запасной канал)
  {
    content:
      'Прочитал. Повторю чтение маркером:\nTOOL:{"name":"read_file","arguments":{"path":"t.txt","offset":1,"limit":5}}',
    tool_calls: [],
  },
  // 5) финальный ответ
  textResponse(
    "Готово: файл записан и прочитан. Битые вызовы харнесс починил сам.",
  ),
]);

const agent = new Agent(provider, builtinTools(), {
  cwd,
  onEvent: (e) => {
    if (e.type === "tool_parse_error")
      console.log(`⚠ PARSE FAIL: ${e.name} — ${e.error}`);
    else if (e.type === "tool_call")
      console.log(`⚙ вызов: ${e.name}(${JSON.stringify(e.arguments)})`);
    else if (e.type === "tool_result")
      console.log(`${e.ok ? "↳" : "✗"} результат: ${e.result.slice(0, 100)}`);
    else if (e.type === "text_delta") process.stdout.write(e.text);
  },
});

console.log(`демо-каталог: ${cwd}\n`);
const answer = await agent.send(
  "создай файл t.txt с текстом «привет, мир» и прочитай его",
);
console.log(`\n\nитог: ${answer}`);

// Сценарий 2: защита от цикла — модель зациклилась на одинаковом вызове.
console.log("\n--- сценарий 2: зациклившийся вызов ---");
const loopProvider = createMockProvider([
  toolCallResponse("read_file", { path: "нет-такого.txt" }, "l1"),
  toolCallResponse("read_file", { path: "нет-такого.txt" }, "l2"),
  toolCallResponse("read_file", { path: "нет-такого.txt" }, "l3"),
  textResponse("ок"),
]);
const loopAgent = new Agent(loopProvider, builtinTools(), { cwd });
const loopAnswer = await loopAgent.send("найди файл");
console.log(`итог: ${loopAnswer}`);
