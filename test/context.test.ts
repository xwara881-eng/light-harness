import test from "node:test";
import assert from "node:assert/strict";
import {
  ROLE_OVERHEAD_TOKENS,
  COMPACTED_BOUNDARY,
  TEMPLATE_BASE_TOKENS,
  ContextOverflowError,
  compactHistory,
  historyChars,
  serializeMessage,
  wireTool,
} from "../src/agent/context.ts";
import type { TokenCounter } from "../src/agent/tokens.ts";
import type { ChatMessage, ToolCall } from "../src/types.ts";

/** Счётчик «токен = символ»: точный и предсказуемый для тестов. */
function charCounter(): TokenCounter {
  return {
    kind: "heuristic",
    async count(text: string): Promise<number> {
      return text.length;
    },
  };
}

async function totalTokens(
  msgs: ChatMessage[],
  counter: TokenCounter,
): Promise<number> {
  let t = 0;
  for (const m of msgs)
    t += (await counter.count(serializeMessage(m))) + ROLE_OVERHEAD_TOKENS;
  return t;
}

function assistantToolCall(id: string, path: string): ChatMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, name: "read_file", arguments: `{ "path": "${path}" }` }],
  };
}

function buildHistory(): ChatMessage[] {
  return [
    { role: "system", content: "SYS" },
    { role: "user", content: "исходная задача" },
    assistantToolCall("c1", "a.txt"),
    {
      role: "tool",
      tool_call_id: "c1",
      name: "read_file",
      content: "x".repeat(4000),
    },
    { role: "user", content: "второй вопрос" },
    assistantToolCall("c2", "b.txt"),
    {
      role: "tool",
      tool_call_id: "c2",
      name: "read_file",
      content: "y".repeat(4000),
    },
    { role: "user", content: "третий вопрос" },
    assistantToolCall("c3", "c.txt"),
    {
      role: "tool",
      tool_call_id: "c3",
      name: "read_file",
      content: "z".repeat(4000),
    },
    { role: "user", content: "последний запрос" },
  ];
}

test("historyChars считает символы истории", () => {
  const h: ChatMessage[] = [
    { role: "user", content: "abc" },
    { role: "assistant", content: "de" },
  ];
  assert.equal(historyChars(h), 5);
});

test("бюджет не задан — история не ограничивается искусственно", async () => {
  const h = buildHistory();
  const counter = charCounter();
  const out = await compactHistory(
    h,
    { totalTokens: 0, reserveTokens: 0, toolsTokens: 0 },
    counter,
  );
  assert.equal(out, h);
});

test("если всё влезает — история не трогается (KV-кеш сохраняется)", async () => {
  const h = buildHistory();
  const counter = charCounter();
  const full = await totalTokens(h, counter);
  const out = await compactHistory(
    h,
    {
      totalTokens: full + TEMPLATE_BASE_TOKENS + 10,
      reserveTokens: 0,
      toolsTokens: 0,
    },
    counter,
  );
  assert.equal(out, h, "тот же массив — ни одно сообщение не переписано");
});

test("фаза 1: сначала сокращаются старые результаты инструментов, свежие целы", async () => {
  const h = buildHistory();
  const counter = charCounter();
  const full = await totalTokens(h, counter);
  // бюджет так, чтобы сокращения одного самого старого tool-результата хватило
  const stubLen = `[результат сокращён при компактизации: 4000 симв.]`.length;
  const saved = 4000 - stubLen;
  const budgetTokens = full - saved + 10 + TEMPLATE_BASE_TOKENS; // reserve=0, tools=0
  const out = await compactHistory(
    h,
    { totalTokens: budgetTokens, reserveTokens: 0, toolsTokens: 0 },
    counter,
  );
  const c1 = out.find((m) => m.tool_call_id === "c1");
  const c2 = out.find((m) => m.tool_call_id === "c2");
  const c3 = out.find((m) => m.tool_call_id === "c3");
  assert.ok(
    c1?.content?.includes("сокращён при компактизации"),
    "старый результат сокращён",
  );
  assert.equal(c2?.content?.length, 4000, "средний результат не тронут");
  assert.equal(c3?.content?.length, 4000, "свежий результат не тронут");
  // ходы не удалялись
  assert.equal(out.filter((m) => m.role === "user").length, 4);
});

test("фаза 2: если сокращений не хватает — удаляются старые ходы", async () => {
  const h = buildHistory();
  const counter = charCounter();
  // бюджет заведомо мал: даже с сокращениями не влезает
  const out = await compactHistory(
    h,
    { totalTokens: 200 + (await totalTokens([{role:"assistant",content:COMPACTED_BOUNDARY}],counter)), reserveTokens: 0, toolsTokens: 0 },
    counter,
  );
  // исходная задача (первое user) и последний запрос сохранены
  assert.equal(out[0]!.role, "system");
  assert.ok(
    out.some((m) => m.role === "user" && m.content === "исходная задача"),
  );
  assert.equal(out.at(-1)!.content, "последний запрос");
  // старые блоки удалены, «второй вопрос» пропал
  assert.ok(!out.some((m) => m.content === "второй вопрос"));
  // целостность tool_calls/tool: у каждого tool-результата есть свой вызов
  const callIds = new Set(
    out.flatMap((m) =>
      m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : [],
    ),
  );
  for (const m of out.filter((m) => m.role === "tool")) {
    assert.ok(
      callIds.has(m.tool_call_id!),
      `осиротевший tool-ответ: ${m.tool_call_id}`,
    );
  }
});

test("если не влезает даже после компактизации — ContextOverflowError", async () => {
  const h: ChatMessage[] = [
    { role: "system", content: "S" },
    { role: "user", content: "U" },
    { role: "assistant", content: "очень длинный".repeat(500) },
  ];
  const counter = charCounter();
  await assert.rejects(
    () =>
      compactHistory(
        h,
        { totalTokens: 10, reserveTokens: 0, toolsTokens: 0 },
        counter,
      ),
    ContextOverflowError,
  );
});

test("компактизация сокращает аргументы старых завершённых tool-групп", async () => {
  const big = "x".repeat(5000);
  const h: ChatMessage[] = [
    { role: "system", content: "S" },
    { role: "user", content: "исходная задача" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "a1",
          name: "write_file",
          arguments: `{"path":"a.txt","content":"${big}"}`,
        },
      ],
    },
    { role: "tool", tool_call_id: "a1", content: "записано" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "a2",
          name: "write_file",
          arguments: `{"path":"b.txt","content":"${big}"}`,
        },
      ],
    },
    { role: "tool", tool_call_id: "a2", content: "записано" },
    { role: "user", content: "новый запрос" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "a3", name: "read_file", arguments: `{"path":"b.txt"}` },
      ],
    },
    { role: "tool", tool_call_id: "a3", content: "содержимое" },
  ];
  const counter = charCounter();
  const t0 = await totalTokens(h, counter);
  // Бюджет между T0−5000 и T0: после сокращения аргументов старой группы
  // история влезает, фаза удаления блоков не нужна.
  const usable = t0 - 3000;
  const out = await compactHistory(
    h,
    {
      totalTokens: usable,
      reserveTokens: 0,
      toolsTokens: 0,
      templateTokens: 0,
    },
    counter,
  );
  assert.ok(
    (await totalTokens(out, counter)) <= usable,
    "после компактизации должно влезать",
  );
  // Голова и исходная задача сохранены, ничего не удалено.
  assert.equal(out.length, h.length);
  assert.equal(out[0]!.role, "system");
  assert.equal(out[1]!.content, "исходная задача");
  // Старая группа сокращена, свежие — целы.
  const a1 = out.find((m) => m.tool_calls?.some((tc) => tc.id === "a1"))!;
  const a2 = out.find((m) => m.tool_calls?.some((tc) => tc.id === "a2"))!;
  assert.ok(String(a1.tool_calls![0]!.arguments).includes("_shortened"));
  assert.ok(String(a1.tool_calls![0]!.arguments).length < 200);
  assert.ok(
    String(a2.tool_calls![0]!.arguments).length > 5000,
    "свежие аргументы не трогаем",
  );
  // Валидность истории: каждому tool_call соответствует tool-результат.
  const ids = out
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.tool_calls ?? [])
    .map((tc) => tc.id);
  const results = out
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  assert.deepEqual([...ids].sort(), [...results].sort());
});

test("templateTokens бюджета заменяют константку TEMPLATE_BASE_TOKENS", async () => {
  const h: ChatMessage[] = [
    { role: "system", content: "S" },
    { role: "user", content: "U" },
    { role: "assistant", content: "x".repeat(200) },
  ];
  const counter = charCounter();
  // С маленьким templateTokens всё влезает…
  const ok = await compactHistory(
    h,
    { totalTokens: 400, reserveTokens: 0, toolsTokens: 0, templateTokens: 10 },
    counter,
  );
  assert.equal(ok, h);
  // …а с огромным — уже нет (та же история, другой бюджет).
  await assert.rejects(
    () =>
      compactHistory(
        h,
        {
          totalTokens: 400,
          reserveTokens: 0,
          toolsTokens: 0,
          templateTokens: 500,
        },
        counter,
      ),
    ContextOverflowError,
  );
});

test("агент компактизуем историю под contextTokens перед запросом", async () => {
  const { Agent, DEFAULT_SYSTEM_PROMPT } = await import("../src/agent/loop.ts");
  let lastHistory: ChatMessage[] = [];
  const provider = {
    name: "mock",
    async chat(messages: ChatMessage[]) {
      lastHistory = [...messages]; // копия: агент мутирует историю после ответа
      return { content: "ок", tool_calls: [] };
    },
  };
  const agent = new Agent(provider, [], {
    contextTokens: 4000,
    tokenCounter: charCounter(),
  });
  // нагоняем большую историю вручную
  for (let i = 0; i < 20; i++) {
    agent.history.push({ role: "user", content: `v${i} `.repeat(100) });
    agent.history.push({ role: "assistant", content: `a${i} `.repeat(100) });
  }
  await agent.send("ещё вопрос");
  // провайдер получил компактную историю: system, исходная задача и хвост
  assert.ok(
    lastHistory.length < 10,
    `история не компактизована: ${lastHistory.length} сообщений`,
  );
  assert.equal(lastHistory[0]!.role, "system");
  assert.ok(lastHistory.some((m) => m.content === DEFAULT_SYSTEM_PROMPT));
  assert.equal(lastHistory.at(-1)!.content, "ещё вопрос");
});

test("L17: после компактизации агент продолжает задачу — пары целы, задача сохранена", async () => {
  const { Agent, DEFAULT_SYSTEM_PROMPT } = await import("../src/agent/loop.ts");
  const { toolSpecs } = await import("../src/tools/registry.ts");
  const counter = charCounter();

  const OLD_TASK = "изучи старый файл и запомни вывод";
  const TASK = "исследуй текущий файл и ответь на вопрос";
  const R1 = "A".repeat(800); // результат первого шага — крупный
  const R2 = "B".repeat(60); // результат второго шага — мелкий
  const histories: ChatMessage[][] = [];
  let toolExecutions = 0;
  const provider = {
    name: "mock",
    async chat(
      messages: ChatMessage[],
    ): Promise<{ content: string | null; tool_calls: ToolCall[] }> {
      histories.push([...messages]);
      if (histories.length === 1 || histories.length === 3) {
        const old = histories.length === 1;
        return {
          content: null,
          tool_calls: [
            {
              id: old ? "t1" : "t2",
              name: "fake_tool",
              arguments: JSON.stringify({ path: old ? "a.txt" : "b.txt" }),
            },
          ],
        };
      }
      if (histories.length === 2) {
        return { content: "old task done", tool_calls: [] };
      }
      return { content: "задача завершена", tool_calls: [] };
    },
  };
  const tool = {
    spec: {
      name: "fake_tool",
      description: "тестовый инструмент",
      parameters: { type: "object" },
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      toolExecutions++;
      return args["path"] === "a.txt" ? R1 : R2;
    },
  };

  // Детерминированный бюджет (счётчик «токен = символ»): head+блок1 влезает
  // (второй шаг идёт без компакции), head+блок1+блок2 — нет (третий шаг
  // компактизуется, удаляя старый блок). Все размеры — той же сериализацией,
  // что использует compactHistory.
  const size = async (m: ChatMessage): Promise<number> =>
    (await counter.count(serializeMessage(m))) + ROLE_OVERHEAD_TOKENS;
  const head =
    (await size({ role: "system", content: DEFAULT_SYSTEM_PROMPT })) +
    (await size({ role: "user", content: OLD_TASK })) +
    (await size({ role: "user", content: TASK }));
  const currentGroup =
    (await size({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "t2",
          name: "fake_tool",
          arguments: JSON.stringify({ path: "b.txt" }),
        },
      ],
    })) +
    (await size({
      role: "tool",
      tool_call_id: "t2",
      name: "fake_tool",
      content: R2,
    }));
  const toolsTokens = await counter.count(
    JSON.stringify(toolSpecs([tool]).map(wireTool)),
  );
  const reserve = 200;
  const usable = head + currentGroup + await size({role:"assistant",content:COMPACTED_BOUNDARY});
  const contextTokens = usable + reserve + toolsTokens + TEMPLATE_BASE_TOKENS;

  const agent = new Agent(provider, [tool], {
    contextTokens: 100000,
    tokenCounter: counter,
    generationReserve: reserve,
  });
  assert.equal(await agent.send(OLD_TASK), "old task done");
  agent.opts.contextTokens = contextTokens;
  const answer = await agent.send(TASK);

  // Задача завершена: агент дошёл до текстового ответа после двух шагов.
  assert.equal(answer, "задача завершена");
  assert.equal(toolExecutions, 2);
  assert.equal(histories.length, 4, "четыре запроса к провайдеру");

  // Третий запрос получил компактную историю: старый блок удалён.
  const h = histories[2]!;
  assert.ok(
    h.length < 6,
    `старый блок должен быть удалён: ${h.length} сообщений`,
  );
  assert.ok(
    !h.some((m) => m.content === R1),
    "старый результат инструмента удалён",
  );
  // Исходная задача сохранена (голова истории).
  assert.equal(h[0]!.role, "system");
  assert.ok(
    h.some((m) => m.role === "user" && m.content === OLD_TASK),
    "первая задача сохранена",
  );
  assert.ok(
    h.some((m) => m.role === "user" && m.content === TASK),
    "текущая задача на месте",
  );
  // Целостность пар: каждый tool_call имеет результат и наоборот.
  const completedHistory = histories[3]!;
  const callIds: string[] = [];
  const resultIds: string[] = [];
  for (const m of completedHistory) {
    if (m.role === "assistant" && m.tool_calls)
      for (const tc of m.tool_calls) callIds.push(tc.id);
    if (m.role === "tool" && m.tool_call_id) resultIds.push(m.tool_call_id);
  }
  assert.deepEqual(
    callIds.slice().sort(),
    resultIds.slice().sort(),
    "пары tool_calls ↔ tool целы",
  );
  // Хвост — свежая цепочка с результатом: модель может продолжить с ней.
  assert.equal(completedHistory.at(-1)!.role, "tool");
  assert.ok(
    completedHistory.at(-1)!.content === R2,
    "свежий результат на месте",
  );
  // Статистика компактизации зафиксирована.
  assert.ok(
    agent.compactionStats.droppedBlocks >= 1,
    "удалённые блоки учтены в статистике",
  );
});

test("compaction preserves an assistant boundary between retained original and latest users", async () => {
  const h:ChatMessage[]=[
    {role:"system",content:"SYS"},
    {role:"user",content:"FIRST"},
    {role:"assistant",content:"x".repeat(5000)},
    {role:"user",content:"SECOND"},
    {role:"assistant",content:"y".repeat(5000)},
    {role:"user",content:"LATEST"},
  ];
  const c=charCounter();
  const result=await compactHistory(h,{totalTokens:220,reserveTokens:0,toolsTokens:0,templateTokens:0},c);
  assert.deepEqual(result.map(m=>m.role),["system","user","assistant","user"]);
  assert.equal(result[1]?.content,"FIRST");
  assert.equal(result.at(-1)?.content,"LATEST");
  assert.ok((await totalTokens(result,c))<=220);
  await assert.rejects(()=>compactHistory(h,{totalTokens:150,reserveTokens:0,toolsTokens:0,templateTokens:0},c),ContextOverflowError);
});
