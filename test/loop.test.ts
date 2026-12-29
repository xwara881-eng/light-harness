import test from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "../src/agent/loop.ts";
import type { AgentEvent } from "../src/agent/loop.ts";
import { builtinTools } from "../src/tools/registry.ts";
import { runShellTool } from "../src/tools/shell.ts";
import type { Tool } from "../src/types.ts";
import {
  createMockProvider,
  textResponse,
  toolCallResponse,
} from "../src/llm/mock.ts";
import type { ProviderResponse } from "../src/types.ts";

function makeAgent(responses: ProviderResponse[], cwd?: string) {
  const provider = createMockProvider(responses);
  const events: AgentEvent[] = [];
  const agent = new Agent(provider, builtinTools(), {
    cwd: cwd ?? mkdtempSync(path.join(tmpdir(), "harness-test-")),
    maxSteps: 8,
    onEvent: (e) => events.push(e),
  });
  return { agent, provider, events };
}

test("reasoning провайдера — служебное событие, в историю не попадает", async () => {
  const { agent, events } = makeAgent([
    { content: "готово", tool_calls: [], reasoning: "подумаю..." },
  ]);
  const answer = await agent.send("задача");
  assert.equal(answer, "готово");
  assert.ok(
    events.some((e) => e.type === "reasoning" && e.text === "подумаю..."),
    "reasoning должен дойти как служебное событие",
  );
  assert.equal(
    JSON.stringify(agent.history).includes("подумаю"),
    false,
    "reasoning не попадает в историю диалога",
  );
});

test("полный сценарий: write_file → read_file → финальный текст", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  const { agent } = makeAgent(
    [
      toolCallResponse(
        "write_file",
        { path: "t.txt", content: "привет" },
        "c1",
      ),
      toolCallResponse("read_file", { path: "t.txt" }, "c2"),
      textResponse("Файл прочитан, всё хорошо."),
    ],
    cwd,
  );
  const answer = await agent.send("создай и прочитай t.txt");
  assert.equal(answer, "Файл прочитан, всё хорошо.");
  assert.equal(readFileSync(path.join(cwd, "t.txt"), "utf8"), "привет");
  // история: system, user, assistant(tool_call), tool, assistant(tool_call), tool, assistant
  const roles = agent.history.map((m) => m.role);
  assert.deepEqual(roles, [
    "system",
    "user",
    "assistant",
    "tool",
    "assistant",
    "tool",
    "assistant",
  ]);
});

test("confirm=false: инструмент не выполняется, результат — отмена", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  const { agent } = makeAgent(
    [
      toolCallResponse(
        "write_file",
        { path: "shell-marker.txt", content: "x" },
        "c1",
      ),
      toolCallResponse("run_shell", { command: "echo hi" }, "c2"),
      textResponse("Понял, команда не выполнена."),
    ],
    cwd,
  );
  let confirmedCount = 0;
  agent.opts.confirm = async (name) => {
    confirmedCount++;
    return name !== "run_shell" ? true : false; // y/N в тестах всегда «N»
  };
  const answer = await agent.send("запусти echo hi");
  assert.equal(answer, "Понял, команда не выполнена.");
  assert.equal(confirmedCount, 2); // оба вызова прошли через гейт
  const shellMsg = agent.history.filter((m) => m.role === "tool").at(-1)!;
  assert.ok(shellMsg.content?.includes("отменён пользователем"));
});

test("confirm=true: инструмент выполняется как обычно", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  const { agent } = makeAgent(
    [
      toolCallResponse(
        "write_file",
        { path: "ok.txt", content: "данные" },
        "c1",
      ),
      textResponse("Готово."),
    ],
    cwd,
  );
  const asked: string[] = [];
  agent.opts.confirm = async (name) => {
    asked.push(name);
    return true;
  };
  await agent.send("создай файл");
  assert.deepEqual(asked, ["write_file"]);
  assert.equal(readFileSync(path.join(cwd, "ok.txt"), "utf8"), "данные");
});

test("неизвестный инструмент — ошибка возвращается модели, цикл продолжается", async () => {
  const { agent } = makeAgent([
    toolCallResponse("teleport", { where: "moon" }, "c1"),
    textResponse("Понял, такого инструмента нет."),
  ]);
  const answer = await agent.send("телепортируйся");
  assert.equal(answer, "Понял, такого инструмента нет.");
  const toolMsg = agent.history.find((m) => m.role === "tool");
  assert.ok(toolMsg?.content?.includes("Неизвестный инструмент"));
});

test("само-ретрай: битые аргументы → исправленный вызов", async () => {
  const { agent, events } = makeAgent([
    toolCallResponse("read_file", "сломанный json без скобок", "c1"),
    toolCallResponse("read_file", { path: "нет-такого.txt" }, "c2"),
    textResponse("Файла нет."),
  ]);
  const answer = await agent.send(" прочитай файл");
  assert.equal(answer, "Файла нет.");
  assert.ok(
    events.some((e) => e.type === "tool_parse_error" && e.name === "read_file"),
  );
  // первая tool-сообщение — подсказка о разборе, вторая — ошибка файла
  const toolMsgs = agent.history.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 2);
  assert.ok(toolMsgs[0].content?.includes("Вызови инструмент заново"));
  assert.ok(toolMsgs[1].content?.includes("Ошибка инструмента"));
});

test("битые аргументы подряд: ретраи не сбрасываются, лимит срабатывает после 3 вызовов", async () => {
  let calls = 0;
  const provider = {
    name: "mock-always-broken",
    async chat(): Promise<ProviderResponse> {
      calls++;
      return {
        content: null,
        tool_calls: [
          {
            id: `c_bad_${calls}`,
            name: "read_file",
            arguments: "сломанный json без всяких скобок",
          },
        ],
      };
    },
  };
  const agent = new Agent(provider, builtinTools(), {
    cwd: mkdtempSync(path.join(tmpdir(), "harness-test-")),
  });
  const answer = await agent.send("прочитай файл");
  // 1-й и 2-й вызовы — ретраи (MAX_PARSE_RETRIES=2), на 3-й счётчик превышает лимит
  assert.equal(calls, 3);
  assert.ok(answer.startsWith("[harness]"));
  assert.ok(answer.includes("несколько раз"));
});

test("лимит шагов срабатывает на зациклившемся вызове", async () => {
  const { agent } = makeAgent([
    toolCallResponse("read_file", { path: "нет-такого-1.txt" }, "c1"),
    toolCallResponse("read_file", { path: "нет-такого-2.txt" }, "c2"),
    toolCallResponse("read_file", { path: "нет-такого-3.txt" }, "c3"),
    toolCallResponse("read_file", { path: "нет-такого-4.txt" }, "c4"),
    toolCallResponse("read_file", { path: "нет-такого-5.txt" }, "c5"),
    toolCallResponse("read_file", { path: "нет-такого-6.txt" }, "c6"),
    toolCallResponse("read_file", { path: "нет-такого-7.txt" }, "c7"),
    toolCallResponse("read_file", { path: "нет-такого-8.txt" }, "c8"),
  ]);
  const answer = await agent.send("ну и зациклись");
  assert.ok(answer.startsWith("[harness] Остановлен"));
  assert.ok(answer.includes("лимит шагов"));
});

test("защита от цикла: одинаковые вызовы с тем же результатом не выполняются бесконечно", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  let runs = 0;
  const probe: Tool = {
    spec: {
      name: "probe",
      description: "тест цикла",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      runs++;
      return "один и тот же результат";
    },
  };
  const provider = createMockProvider([
    toolCallResponse("probe", { a: 1 }, "c1"),
    toolCallResponse("probe", { a: 1 }, "c2"),
    toolCallResponse("probe", { a: 1 }, "c3"),
    toolCallResponse("probe", { a: 1 }, "c4"),
    textResponse("ок"),
  ]);
  const agent = new Agent(provider, [probe], { cwd, maxSteps: 10 });
  const answer = await agent.send("зациклись");
  assert.equal(runs, 2, "третий одинаковый вызов выполняться не должен");
  assert.ok(
    answer.includes("цикл"),
    `ожидался stop по циклу, получено: ${answer}`,
  );
  // история валидна: все вызовы шага получили tool-результаты
  const callIds = agent.history.flatMap((m) =>
    m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : [],
  );
  const resultIds = agent.history
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  assert.deepEqual(resultIds, callIds);
});

test("защита от цикла не мешает разным аргументам", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  const provider = createMockProvider([
    toolCallResponse("read_file", { path: "a.txt" }, "c1"),
    toolCallResponse("read_file", { path: "b.txt" }, "c2"),
    textResponse("прочитал оба"),
  ]);
  const agent = new Agent(provider, builtinTools(), { cwd });
  const answer = await agent.send("прочитай два файла");
  assert.equal(answer, "прочитал оба");
  const errs = agent.history.filter(
    (m) => m.role === "tool" && m.content?.includes("Ошибка инструмента"),
  );
  assert.equal(errs.length, 2, "оба разных вызова должны были выполниться");
});

test("отмена по AbortSignal", async () => {
  const controller = new AbortController();
  controller.abort();
  const provider = createMockProvider([textResponse("не должно дойти")]);
  const agent = new Agent(provider, builtinTools(), {
    signal: controller.signal,
  });
  await assert.rejects(
    () => agent.send("привет"),
    (err: Error) => err.name === "AbortError",
  );
});

test("результат инструмента длиннее 4000 символов обрезается с маркером", async () => {
  const longTool: Tool = {
    spec: {
      name: "long_tool",
      description: "тестовый طويلый результат",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      return "x".repeat(12_000);
    },
  };
  const provider = createMockProvider([
    toolCallResponse("long_tool", {}, "c1"),
    textResponse("ок"),
  ]);
  const agent = new Agent(provider, [longTool], {
    cwd: mkdtempSync(path.join(tmpdir(), "harness-test-")),
  });
  await agent.send("вызови длинный инструмент");
  const toolMsg = agent.history.find((m) => m.role === "tool");
  assert.ok(toolMsg);
  assert.ok(
    toolMsg.content!.length <= 4000 + 80,
    "в история не должен попасть весь результат",
  );
  assert.ok(toolMsg.content!.includes("результат обрезан"));
  assert.ok(toolMsg.content!.includes("12000"));
});

test("короткий результат инструмента не обрезается", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  const { agent } = makeAgent(
    [
      toolCallResponse(
        "write_file",
        { path: "s.txt", content: "маленький" },
        "c1",
      ),
      textResponse("ок"),
    ],
    cwd,
  );
  await agent.send("запиши");
  const toolMsg = agent.history.find((m) => m.role === "tool");
  assert.ok(toolMsg);
  assert.ok(!toolMsg.content!.includes("обрезан"));
});

function processExists(pid: number): boolean {
  try {
    const cmd =
      process.platform === "win32"
        ? `tasklist /FI "PID eq ${pid}" /NH`
        : `ps -p ${pid} -o pid=`;
    const out = execSync(cmd, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    return out.includes(String(pid));
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test("usage сервера становится событием: токены, заполнение контекста, время", async () => {
  const { agent, events } = makeAgent([
    {
      content: "ок",
      tool_calls: [],
      usage: { promptTokens: 100, completionTokens: 10 },
    },
  ]);
  agent.opts.contextTokens = 1000;
  await agent.send("привет");
  const usage = events.find((e) => e.type === "usage");
  assert.ok(usage, "событие usage должно быть emitted");
  if (usage && usage.type === "usage") {
    assert.equal(usage.promptTokens, 100);
    assert.equal(usage.completionTokens, 10);
    assert.equal(usage.contextFill, 0.1);
    assert.ok(usage.elapsedMs >= 0);
  }
});

test("без usage события нет", async () => {
  const { agent, events } = makeAgent([textResponse("ок")]);
  await agent.send("привет");
  assert.equal(
    events.some((e) => e.type === "usage"),
    false,
  );
});

test("finish_reason=length: оборванный tool-call не выполняется", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  let executed = false;
  const probeTool: Tool = {
    spec: {
      name: "probe",
      description: "тест",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      executed = true;
      return "ok";
    },
  };
  const provider = createMockProvider([
    {
      content: "Сейчас вызову",
      tool_calls: [{ id: "c1", name: "probe", arguments: '{"path": "te' }],
      finishReason: "length",
    },
    textResponse("готово"),
  ]);
  const agent = new Agent(provider, [probeTool], { cwd });
  const answer = await agent.send("вызови");
  assert.equal(executed, false, "обрывающий tool-call выполняться не должен");
  assert.ok(answer.startsWith("[harness]"));
  assert.ok(answer.includes("length"));
  // история валидна: assistant без tool_calls, осиротевших tool-результатов нет
  const last = agent.history.at(-1)!;
  assert.equal(last.role, "assistant");
  assert.equal(last.tool_calls, undefined);
  assert.equal(agent.history.filter((m) => m.role === "tool").length, 0);
});

test("исчерпан self-retry: все оставшиеся вызовы пачки получили tool-результаты", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  let executed = 0;
  const probeTool: Tool = {
    spec: {
      name: "probe",
      description: "тест",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      executed++;
      return "ok";
    },
  };
  // Три неразобраных вызова подряд: self-retry исчерпывается на третьем.
  const provider = createMockProvider([
    {
      content: null,
      tool_calls: [
        { id: "a1", name: "probe", arguments: "не json" },
        { id: "a2", name: "probe", arguments: "тоже не json" },
        { id: "a3", name: "probe", arguments: "и этот не json" },
      ],
    },
  ]);
  const agent = new Agent(provider, [probeTool], { cwd });
  const answer = await agent.send("вызови трижды");
  assert.ok(answer.startsWith("[harness]"));
  assert.equal(executed, 0);
  // История валидна: у каждого tool_call ровно один tool-результат.
  const assistant = agent.history.find(
    (m) => m.role === "assistant" && m.tool_calls,
  );
  assert.ok(assistant, "assistant с вызовами должен остаться в истории");
  const toolResults = agent.history.filter((m) => m.role === "tool");
  assert.equal(toolResults.length, assistant!.tool_calls!.length);
  for (const tc of assistant!.tool_calls!) {
    assert.ok(
      toolResults.some((m) => m.tool_call_id === tc.id),
      `нет результата для ${tc.id}`,
    );
  }
});

test("anti-loop сбрасывается на новый запрос: легитимные повторы не блокируются", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  let runs = 0;
  const probeTool: Tool = {
    spec: {
      name: "probe",
      description: "тест",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      runs++;
      return "одинаковый результат";
    },
  };
  // В каждом запросе модель повторяет один и тот же вызов трижды;
  // третий вызов срабатывает на anti-loop, запрос завершается сообщением о цикле.
  const provider = createMockProvider([
    toolCallResponse("probe", {}, "r1"),
    toolCallResponse("probe", {}, "r2"),
    toolCallResponse("probe", {}, "r3"),
    toolCallResponse("probe", {}, "r4"),
    toolCallResponse("probe", {}, "r5"),
    toolCallResponse("probe", {}, "r6"),
  ]);
  const agent = new Agent(provider, [probeTool], { cwd });
  const first = await agent.send("первый запрос");
  assert.equal(
    runs,
    2,
    "внутри запроса цикл останавливается после двух одинаковых вызовов",
  );
  assert.ok(first.includes("цикл"));
  const second = await agent.send("второй запрос");
  // Без сброса на новый запрос счётчик остался бы равным 2 и вызовы
  // второго запроса были бы заблокированы сразу.
  assert.equal(runs, 4, "новый запрос должен снова дать два легитимных вызова");
  assert.ok(second.includes("цикл"));
});

test("контекст переполнен: понятная ошибка вместо отправки переполненного контекста", async () => {
  let providerCalled = false;
  const provider = {
    name: "mock",
    async chat() {
      providerCalled = true;
      return { content: "ок", tool_calls: [] };
    },
  };
  const agent = new Agent(provider, [], {
    contextTokens: 300,
    tokenCounter: {
      kind: "heuristic" as const,
      async count(t: string) {
        return t.length;
      },
    },
  });
  // Огромное первое user-сообщение — его нельзя ни удалить, ни сократить.
  agent.history.push({ role: "user", content: "x".repeat(5000) });
  const answer = await agent.send("задача");
  assert.ok(answer.includes("Контекст переполнен"), answer);
  assert.equal(
    providerCalled,
    false,
    "переполненный контекст не должен уходить провайдеру",
  );
});

test("finish_reason=length: оборванный текстовый TOOL:-вызов не выполняется", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  let executed = false;
  const probeTool: Tool = {
    spec: {
      name: "probe",
      description: "тест",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      executed = true;
      return "ok";
    },
  };
  const provider = createMockProvider([
    {
      content: 'Сейчас вызову probe:\nTOOL:{"name":"probe","arguments":{}}',
      tool_calls: [],
      finishReason: "length",
    },
    textResponse("готово"),
  ]);
  const agent = new Agent(provider, [probeTool], { cwd });
  const answer = await agent.send("вызови");
  assert.equal(
    executed,
    false,
    "обрывающий текстовый вызов выполняться не должен",
  );
  assert.ok(answer.startsWith("[harness]"));
  assert.ok(answer.includes("length"));
  assert.equal(agent.history.filter((m) => m.role === "tool").length, 0);
});

test("Ctrl+C во время инструмента: история валидна, отменённый вызов получил результат", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  const hangTool: Tool = {
    spec: {
      name: "hang",
      description: "долго ждёт",
      parameters: { type: "object", properties: {} },
    },
    execute(_args, ctx) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve("готово"), 5000);
        ctx.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            const e = new Error("операция отменена");
            e.name = "AbortError";
            reject(e);
          },
          { once: true },
        );
      });
    },
  };
  const controller = new AbortController();
  const provider = createMockProvider([
    toolCallResponse("hang", {}, "c1"),
    textResponse("ок"),
  ]);
  const agent = new Agent(provider, [hangTool], {
    cwd,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(
    () => agent.send("зависни"),
    (e: Error) => e.name === "AbortError",
  );
  // история валидна: у каждого assistant.tool_call есть ровно свой tool-результат
  const callIds = agent.history.flatMap((m) =>
    m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : [],
  );
  const resultIds = agent.history
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  assert.deepEqual(resultIds, callIds);
  const last = agent.history.at(-1)!;
  assert.equal(last.role, "tool");
  assert.ok(last.content?.includes("отменена"));
  assert.equal(
    provider.calls,
    1,
    "после отмены не должно быть новых запросов к модели",
  );
});

test("run_shell: отмена по AbortSignal убивает процесс, фона не остаётся", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  writeFileSync(
    path.join(cwd, "slow.js"),
    'require("fs").writeFileSync("pid.txt", String(process.pid)); setInterval(() => {}, 1000);',
    "utf8",
  );
  const ac = new AbortController();
  const p = runShellTool.execute(
    { command: "node slow.js" },
    { cwd, signal: ac.signal },
  );
  const pidFile = path.join(cwd, "pid.txt");
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(50);
  assert.ok(existsSync(pidFile), "скрипт должен успеть стартовать");
  const pid = Number(readFileSync(pidFile, "utf8"));
  ac.abort();
  await assert.rejects(p, (e: Error) => e.name === "AbortError");
  await sleep(700);
  assert.ok(
    !processExists(pid),
    `процесс ${pid} должен быть убит после отмены`,
  );
});

test("таймаут инструмента в цикле не оставляет фоновых процессов", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "harness-test-"));
  writeFileSync(
    path.join(cwd, "slow.js"),
    'require("fs").writeFileSync("pid.txt", String(process.pid)); setInterval(() => {}, 1000);',
    "utf8",
  );
  const provider = createMockProvider([
    toolCallResponse("run_shell", { command: "node slow.js" }, "c1"),
    textResponse("команда не выполнена"),
  ]);
  const agent = new Agent(provider, builtinTools(), {
    cwd,
    toolTimeoutMs: 800,
  });
  const pidFile = path.join(cwd, "pid.txt");
  const answerPromise = agent.send("запусти долговую команду");
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(20);
  await answerPromise;
  assert.ok(existsSync(pidFile), "скрипт должен успеть стартовать");
  const pid = Number(readFileSync(pidFile, "utf8"));
  await sleep(700);
  assert.ok(!processExists(pid), `процесс ${pid} должен быть убит по таймауту`);
  const toolMsg = agent.history.find((m) => m.role === "tool");
  assert.ok(
    toolMsg?.content?.includes("не ответил"),
    "модель должна получить понятную ошибку таймаута",
  );
});

test("стриминг дельт доходит до onEvent", async () => {
  const { agent, events } = makeAgent([textResponse("привет мир")]);
  await agent.send("hello");
  const deltas = events
    .filter((e) => e.type === "text_delta")
    .map((e) => (e.type === "text_delta" ? e.text : ""));
  assert.equal(deltas.join(""), "привет мир");
});

test("server IDs reused across batches and turns remain unique in wire history", async () => {
  const {agent}=makeAgent([
    toolCallResponse("read_file",{path:"a"},"same"),
    toolCallResponse("read_file",{path:"b"},"same"),
    textResponse("ok"),
    toolCallResponse("read_file",{path:"c"},"same"),
    textResponse("next"),
  ]);
  assert.equal(await agent.send("first"),"ok");
  assert.equal(await agent.send("second"),"next");
  const ids=agent.history.flatMap(m=>m.tool_calls?.map(c=>c.id)??[]);
  assert.equal(new Set(ids).size,ids.length);
  assert.deepEqual(agent.history.filter(m=>m.role==="tool").map(m=>m.tool_call_id),ids);
});

test("truncated text-only generation is not reported as complete", async () => {
  const {agent}=makeAgent([{content:"partial",tool_calls:[],finishReason:"length"}]);
  const answer=await agent.send("test");
  assert.match(answer,/^\[harness\].*length/);
  assert.equal(agent.history.at(-1)?.content,"partial");
});

test("explicit server rejection with tool calls cannot mutate workspace", async () => {
  const cwd=mkdtempSync(path.join(tmpdir(),"legacy-finish-"));
  const {agent}=makeAgent([{...toolCallResponse("write_file",{path:"leak.txt",content:"x"}),finishReason:"content_filter"}],cwd);
  const answer=await agent.send("test");
  assert.match(answer,/^\[harness\]/);
  assert.equal(existsSync(path.join(cwd,"leak.txt")),false);
});

test("reasoning without final answer is explicitly reported", async () => {
  const empty={content:null,reasoning:"thinking",tool_calls:[]};
  const {agent,provider}=makeAgent([empty,empty]);
  const answer=await agent.send("test");
  assert.match(answer,/^\[harness\]/);
  assert.ok(agent.history.at(-1)?.content?.trim());
  assert.equal(provider.calls,2);
});

test("failed previous turn is closed before a second user prompt", async () => {
  let n=0;
  let observed:string[]=[];
  const provider={name:"probe",async chat(messages: import("../src/types.ts").ChatMessage[]) {
    n++;
    if(n===1) throw new Error("temporary disconnect");
    observed=messages.map(m=>m.role);
    return textResponse("ok");
  }};
  const agent=new Agent(provider,[]);
  await assert.rejects(()=>agent.send("first"),/disconnect/);
  assert.equal(await agent.send("second"),"ok");
  assert.deepEqual(observed,["system","user","assistant","user"]);
});

test("tool_calls finish without any call is not a successful final answer", async () => {
  const {agent}=makeAgent([{content:"I will use a tool",tool_calls:[],finishReason:"tool_calls"}]);
  assert.match(await agent.send("test"),/^\[harness\]/);
});

test("one empty valid answer gets a bounded no-tools synthesis, with no synthetic user turn", async () => {
  const seen:number[]=[];
  const provider={name:"probe",async chat(messages: import("../src/types.ts").ChatMessage[],tools:import("../src/types.ts").ToolSpec[]) {
    seen.push(tools.length);
    assert.equal(messages.filter(m=>m.role==="user").length,1);
    return seen.length===1 ? {content:null,tool_calls:[],finishReason:"stop"} : textResponse("final");
  }};
  const agent=new Agent(provider,builtinTools());
  assert.equal(await agent.send("first"),"final");
  assert.deepEqual(seen,[5,0]);
});

test("no-tools synthesis cannot execute tools offered by the model", async () => {
  const cwd=mkdtempSync(path.join(tmpdir(),"legacy-synthesis-"));
  const {agent,provider}=makeAgent([{content:null,tool_calls:[],finishReason:"stop"},toolCallResponse("write_file",{path:"unexpected",content:"x"})],cwd);
  const answer=await agent.send("test");
  assert.match(answer,/^\[harness\]/);
  assert.equal(provider.calls,2);
  assert.equal(existsSync(path.join(cwd,"unexpected")),false);
});

test("denied identical parsed calls are not re-confirmed in a turn; next turn may ask again", async () => {
  let requested = 0, ran = 0, read = 0;
  const shell:Tool = {
    spec:{name:"run_shell",description:"fixture",parameters:{}},
    async execute(){ran++;return "shell result";},
  };
  const lookup:Tool = {
    spec:{name:"read_file",description:"fixture",parameters:{}},
    async execute(){read++;return "read result";},
  };
  const provider=createMockProvider([
    toolCallResponse("run_shell",{command:"echo fixture",extra:"same"},"denied-1"),
    toolCallResponse("run_shell",'{"extra":"same","command":"echo fixture"}',"denied-2"),
    toolCallResponse("run_shell",{command:"echo fixture",extra:"same"},"denied-3"),
    toolCallResponse("read_file",{path:"fixture"},"read-1"),
    textResponse("done"),
    toolCallResponse("run_shell",{command:"echo fixture",extra:"same"},"next-1"),
    textResponse("next"),
  ]);
  const agent=new Agent(provider,[shell,lookup],{
    confirm:async name=>{
      if(name!=="run_shell") return true;
      requested++;
      return requested===2;
    },
  });
  assert.equal(await agent.send("first"),"done");
  assert.equal(requested,1,"same denied call must not re-prompt");
  assert.equal(ran,0,"refused operation must not execute");
  assert.equal(read,1,"different tools must still work");
  const results=agent.history.filter(m=>m.role==="tool");
  assert.match(results[1]?.content??"",/ранее отклонён/i);
  assert.match(results[2]?.content??"",/ранее отклонён/i);
  assert.equal(await agent.send("explicit next request"),"next");
  assert.equal(requested,2,"new user turn needs fresh confirmation");
  assert.equal(ran,1);
});

test("denial of one shell command is not permission or refusal for a different command", async () => {
  const prompts:string[]=[];
  const executed:string[]=[];
  const shell:Tool={spec:{name:"run_shell",description:"fixture",parameters:{}},async execute(args){
    executed.push(String(args.command));return "ok";
  }};
  const provider=createMockProvider([
    toolCallResponse("run_shell",{command:"a"},"a1"),
    toolCallResponse("run_shell",{command:"b"},"b1"),
    toolCallResponse("run_shell",{command:"a"},"a2"),
    textResponse("done"),
  ]);
  const agent=new Agent(provider,[shell],{confirm:async (_name,args)=>{
    const cmd=(JSON.parse(args) as {command:string}).command; prompts.push(cmd); return cmd==="b";
  }});
  assert.equal(await agent.send("task"),"done");
  assert.deepEqual(prompts,["a","b"]);
  assert.deepEqual(executed,["b"]);
});
