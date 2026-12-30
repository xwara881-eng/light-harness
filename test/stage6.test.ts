import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "../src/agent/loop.ts";
import { createMockProvider, toolCallResponse, textResponse } from "../src/llm/mock.ts";
import { currentSearchArgs, searchFreshness } from "../src/agent/freshness.ts";
import { AGENT_MODES, MODE_MAX_STEPS, systemPromptForMode } from "../src/agent/modes.ts";
import { loadedContextTokens, loadedModelIds, listModels } from "../src/llm/resolve.ts";
import { builtinTools, toolSpecs } from "../src/tools/registry.ts";
import { resolveSettings } from "../src/ui/config.ts";
import type { ChatMessage, ProviderResponse, ToolSpec } from "../src/types.ts";

test("mode defaults to Normal and validates config and environment", () => {
  assert.equal(resolveSettings({}, {}).mode, "normal");
  assert.equal(resolveSettings({ mode: "high" }, { HARNESS_MODE: " Minimal " }).mode, "minimal");
  assert.equal(resolveSettings({ mode: "high" }, { HARNESS_MODE: "invalid" }).mode, "high");
  assert.equal(resolveSettings({}, { HARNESS_MODE: "Chat Plus" }).mode, "chat-plus");
});

test("normal mode does not dispatch a web request for a workspace file, even if the model invents one", async () => {
  const web = builtinTools().find(tool => tool.spec.name === "web_search")!;
  const provider = createMockProvider([toolCallResponse("web_search", { query: "cart.mjs" }), textResponse("ok")]);
  const agent = new Agent(provider, [{ ...web, async execute() { assert.fail("unexpected web request"); } }], { mode: "normal" });
  assert.equal(await agent.send("проверь cart.mjs"), "ok");
  assert.match(agent.history.find(m => m.role === "tool")?.content ?? "", /локальные данные/);
});

test("changing mode replaces the only system message, preserves history and honors the turn boundary", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const requests: ChatMessage[][] = [];
  const agent = new Agent({
    name: "test",
    async chat(messages) {
      requests.push([...messages]);
      await pending;
      return { content: "ok", tool_calls: [] };
    },
  }, builtinTools(), { mode: "normal" });
  const turn = agent.send("first");
  assert.throws(() => agent.setMode("high"), /генерация/);
  release();
  await turn;
  agent.setMode("high");
  await agent.send("second");
  assert.equal(requests[0]![0]!.content, systemPromptForMode("normal"));
  assert.equal(requests[1]![0]!.content, systemPromptForMode("high"));
  assert.equal(requests[1]!.filter((message) => message.role === "system").length, 1);
  assert.deepEqual(requests[1]!.slice(1).map((message) => message.content), ["first", "ok", "second"]);
  agent.reset();
  assert.equal(agent.history[0]!.content, systemPromptForMode("high"));
});

test("small context accounts for an explicit output limit and a rejected first message can be retried", async () => {
  let sent = 0;
  const agent = new Agent({
    name: "test",
    async chat() {
      sent++;
      return { content: "ok", tool_calls: [] };
    },
  }, builtinTools(), { mode: "high", contextTokens: 2200, generationReserve: 900 });
  assert.match(await agent.send("retry this"), /Контекст переполнен/);
  assert.equal(sent, 0);
  assert.equal(agent.history.length, 1);
  agent.setMode("minimal");
  assert.equal(await agent.send("retry this"), "ok");
  assert.equal(sent, 1);
});

for (const mode of AGENT_MODES) {
  if (mode === "chat-plus") continue;
  test(`${mode}: same schemas, compacted history, malformed call recovery, read and edit`, async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "harness-s6-"));
    const file = path.join(cwd, "fixture.txt");
    const call = (id: string, name: string, args: string): ProviderResponse =>
      ({ content: "", tool_calls: [{ id, name, arguments: args }] });
    const responses = [
      call("bad", "read_file", '{"path":'),
      call("read", "read_file", '{"path":"fixture.txt"}'),
      call("edit", "edit_file", '{"path":"fixture.txt","old_text":"before","new_text":"after"}'),
      { content: "done", tool_calls: [] },
    ];
    const tools = builtinTools();
    const errors: string[] = [];
    try {
      await writeFile(file, "before");
      const agent = new Agent({
        name: "test",
        async chat(messages: ChatMessage[], specs: ToolSpec[]) {
          assert.deepEqual(specs, toolSpecs(tools).filter(tool => mode !== "normal" || tool.name !== "web_search"));
          assert.equal(messages.filter((message) => message.role === "system").length, 1);
          assert.equal(messages[0]!.content, systemPromptForMode(mode));
          assert.ok(messages.some((message) => message.role === "user" && message.content === "edit fixture"));
          const callIds = messages.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? []);
          const resultIds = messages.flatMap((message) => message.tool_call_id ? [message.tool_call_id] : []);
          assert.deepEqual(resultIds, callIds);
          return responses.shift()!;
        },
      }, tools, {
        mode, cwd, contextTokens: 4096, generationReserve: 512,
        onEvent: (e) => { if (e.type === "tool_parse_error") errors.push(e.name); },
      });
      agent.history.push({ role: "user", content: "initial task" });
      for (let i = 0; i < 10; i++) agent.history.push({ role: "assistant", content: "old details ".repeat(600) });
      assert.equal(await agent.send("edit fixture"), "done");
      assert.deepEqual(errors, ["read_file"]);
      assert.equal(await readFile(file, "utf8"), "after");
      assert.ok(agent.compactionStats.droppedBlocks > 0);
    } finally {
      await rm(file, { force: true });
      await rmdir(cwd);
    }
  });
}

test("Chat Plus advertises and executes only web_search after a mode switch", async () => {
  let searches = 0;
  let turn = 0;
  const tools = builtinTools().map((tool) => ({
    ...tool,
    async execute() {
      assert.equal(tool.spec.name, "web_search");
      searches++;
      return "verified source";
    },
  }));
  const agent = new Agent({
    name: "test",
    async chat(messages, specs): Promise<ProviderResponse> {
      assert.deepEqual(specs.map((spec) => spec.name), ["web_search"]);
      assert.equal(messages[0]!.content, systemPromptForMode("chat-plus"));
      if (turn++ === 0) {
        return { content: "", tool_calls: [{ id: "forbidden", name: "run_shell", arguments: '{"command":"echo blocked"}' }] };
      }
      if (turn === 2) {
        assert.match(messages.at(-1)!.content ?? "", /Неизвестный инструмент.*web_search/);
        return { content: 'TOOL:{"name":"web_search","arguments":{"query":"release notes"}}', tool_calls: [] };
      }
      assert.equal(messages.at(-1)!.content, "verified source");
      return { content: "answer", tool_calls: [] };
    },
  }, tools, { mode: "high" });
  agent.setMode("chat-plus");
  assert.equal(await agent.send("find official release notes"), "answer");
  assert.equal(searches, 1);
});

test("Chat Plus caps batched web calls and reserves a final answer without tools", async () => {
  let searches = 0;
  let requests = 0;
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  const agent = new Agent({
    name: "test",
    async chat(messages, specs): Promise<ProviderResponse> {
      if (requests++ === 0) {
        assert.equal(specs.length, 1);
        return { content: "", tool_calls: Array.from({ length: 27 }, (_, i) => ({
          id: `call-${i}`, name: "web_search", arguments: JSON.stringify({ query: `search ${i}` }),
        })) };
      }
      assert.deepEqual(specs, []);
      assert.match(messages[0]!.content ?? "", /Web research for this turn is finished/);
      assert.ok(messages.every((message) => message.role !== "tool" && !message.tool_calls));
      assert.match(messages.at(-1)?.content ?? "", /research task[\s\S]*Source excerpts:\s+evidence/);
      return { content: "answer with evidence", tool_calls: [] };
    },
  }, [{ ...web, async execute() { searches++; return "evidence"; } }], { mode: "chat-plus" });
  assert.equal(await agent.send("research task"), "answer with evidence");
  assert.equal(searches, 24);
  assert.equal(requests, 2);
  assert.equal(agent.history.filter((message) => message.role === "tool").length, 27);
  assert.equal(agent.history[0]!.content, systemPromptForMode("chat-plus"));
});

test("mode switch increases sequential calls and keeps the explicit step override", async () => {
  let calls = 0;
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  const read = builtinTools().find((tool) => tool.spec.name === "read_file")!;
  const execute = async () => { calls++; return "source"; };
  const agent = new Agent({ name: "test", async chat(_messages, specs) {
    if (!specs.length || calls === MODE_MAX_STEPS.normal + 1) return { content: "done", tool_calls: [] };
    const name = specs.some((spec) => spec.name === "read_file") ? "read_file" : "web_search";
    return { content: null, tool_calls: [{ name, id: String(calls), arguments: JSON.stringify({ path: `file-${calls}`, query: `topic ${calls}` }) }] };
  } }, [{ ...web, execute }, { ...read, execute }], { mode: "normal" });
  assert.match(await agent.send("task"), /лимит шагов/);
  assert.equal(calls, MODE_MAX_STEPS.normal);
  agent.setMode("high");
  calls = 0;
  assert.equal(await agent.send("task"), "done");
  assert.equal(calls, MODE_MAX_STEPS.normal + 1);
  agent.setMode("chat-plus");
  calls = 0;
  assert.equal(await agent.send("task"), "done");
  assert.equal(calls, 24);
  agent.opts.maxSteps = 3;
  calls = 0;
  assert.equal(await agent.send("task"), "done");
  assert.equal(calls, 2);
});

test("High requires web search when requested and can still use workspace tools after the web limit", async () => {
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  const read = builtinTools().find((tool) => tool.spec.name === "read_file")!;
  const source = "https://example.org/source";
  let requests = 0;
  let searches = 0;
  let reads = 0;
  const localCall = { id: "local", name: "read_file", arguments: '{"path":"fixture.txt"}' };
  const agent = new Agent({
    name: "test",
    async chat(messages, specs, options): Promise<ProviderResponse> {
      switch (requests++) {
        case 0:
          assert.equal(options?.toolChoice, "required");
          assert.deepEqual(specs.map((spec) => spec.name), ["web_search"]);
          assert.match(messages[0]!.content ?? "", /Open useful original pages before quoting them/);
          return { content: "", tool_calls: [localCall, ...Array.from({ length: 27 }, (_, i) => ({
            id: `web-${i}`, name: "web_search", arguments: JSON.stringify({ url: source, focus: `topic ${i}` }),
          }))] };
        case 1:
          assert.deepEqual(specs.map((spec) => spec.name), ["read_file"]);
          assert.equal(reads, 0);
          assert.match(messages.at(-1)?.content ?? "", /Лимит веб-поиска/);
          return { content: "", tool_calls: [localCall] };
        default:
          assert.deepEqual(specs, []);
          assert.equal(messages.at(-1)?.content, "local data");
          return { content: "Данные собраны.", tool_calls: [] };
      }
    },
  }, [
    { ...web, async execute() { searches++; return `Источник: ${source}\nEvidence`; } },
    { ...read, async execute() { reads++; return "local data"; } },
  ], { mode: "high", maxSteps: 3 });
  const answer = await agent.send("Открой https://example.org/source и прочитай fixture.txt.");
  assert.match(answer, /Данные собраны[\s\S]*нет полных ссылок/);
  assert.equal(searches, 24);
  assert.equal(reads, 1);
  assert.equal(requests, 3);
});

test("High adapts a fresh model search to the catalog and respects an offline follow-up", async () => {
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  const read = builtinTools().find((tool) => tool.spec.name === "read_file")!;
  let requests = 0;
  let searches = 0;
  const agent = new Agent({ name: "test", async chat(messages, specs, options): Promise<ProviderResponse> {
    if (requests++ === 0) {
      assert.deepEqual(specs.map((spec) => spec.name), ["web_search"]);
      assert.equal(options?.toolChoice, "required");
      assert.match(messages[0]!.content ?? "", /Research as of \d{4}-\d{2}-\d{2}/);
      return { content: "model ignored required tools", tool_calls: [] };
    }
    if (messages.at(-1)?.role === "tool") return { content: "Готово", tool_calls: [] };
    assert.deepEqual(specs.map((spec) => spec.name), ["read_file"]);
    assert.equal(options?.toolChoice, undefined);
    return { content: "", tool_calls: [{ id: "offline", name: "web_search", arguments: '{"query":"no"}' }] };
  } }, [{ ...web, async execute(args, ctx) {
    searches++;
    assert.deepEqual(args, { source: "models", max_parameters_b: 14, dense_only: true });
    assert.ok(ctx.searchFreshness?.newestFirst);
    return "catalog evidence";
  } }, read], { mode: "high" });
  assert.equal(await agent.send("Самые новые dense модели до 14b"), "Готово");
  assert.equal(await agent.send("Без поиска: поясни критерии."), "Готово");
  assert.equal(searches, 1);
  assert.match(agent.history.at(-2)?.content ?? "", /без веб-поиска/);
});

test("High opens search results when a model keeps refining the query or answers from snippets", async () => {
  const web = builtinTools().find(tool => tool.spec.name === "web_search")!;
  const first = "https://docs.example.org/first";
  const second = "https://docs.example.org/second";
  const executed: string[] = [];
  const confirmed: string[] = [];
  const streamed: string[] = [];
  const calls = ["first query", "redundant query"];
  let requests = 0;
  const agent = new Agent({
    name: "test",
    async chat(_messages, specs, opts) {
      const step = requests++;
      assert.ok(specs.some(spec => spec.name === "web_search"));
      if (step < calls.length) {
        return { content: "", tool_calls: [{ id: `query-${step}`, name: "web_search",
          arguments: { query: calls[step], url: "https://docs.example.org/guessed" } }] };
      }
      const content = step === 2 ? "Premature answer" : `Verified from ${first} and ${second}`;
      opts?.onText?.(content);
      return { content, tool_calls: [] };
    },
  }, [{ ...web, async execute(args) {
    if (args.query) {
      executed.push(String(args.query));
      return `Exa · 3 результатов. Сниппеты помогают выбрать страницу для проверки.\n[внимание]\n1. Unrelated\n   https://irrelevant.org/\n2. First\n   ${first}\n   Snippet\n3. Second\n   ${second}`;
    }
    executed.push(String(args.url));
    return `Источник: ${args.url}\n[внимание]\nСодержание страницы`;
  } }], {
    mode: "high",
    confirm: async (name, args) => { assert.equal(name, "web_search"); confirmed.push(JSON.parse(args).url ?? JSON.parse(args).query); return true; },
    onEvent: event => { if (event.type === "text_delta") streamed.push(event.text); },
  });
  const question = "Найди в интернете ответы и открой 2 первоисточника Example.";
  const answer = await agent.send(question);
  assert.deepEqual(executed, [question, first, second]);
  assert.deepEqual(confirmed, executed);
  assert.deepEqual(streamed, [answer]);
  assert.match(answer, /^Verified from /);
  assert.doesNotMatch(answer, /Проверка источников/);
  assert.ok(!agent.history.some(message => message.content === "Premature answer"));
});

test("Chat Plus reports unreadable pages and does not repeat an automatic open", async () => {
  const web = builtinTools().find(tool => tool.spec.name === "web_search")!;
  const url = "https://docs.example.org/unavailable";
  let requests = 0;
  let opens = 0;
  const agent = new Agent({
    name: "test",
    async chat() {
      if (requests++ === 0) return { content: "", tool_calls: [{ id: "query", name: "web_search", arguments: { query: "topic" } }] };
      return { content: "По найденным сниппетам.", tool_calls: [] };
    },
  }, [{ ...web, async execute(args) {
    if (args.query) return `Exa · 1 результатов. Сниппеты помогают выбрать страницу для проверки.\n[внимание]\n1. Docs\n   ${url}`;
    assert.equal(args.url, url);
    opens++;
    throw new Error("HTTP 403");
  } }], { mode: "chat-plus" });
  const answer = await agent.send("Найди в интернете тему.");
  assert.equal(opens, 1);
  assert.match(answer, /Ни одну страницу не удалось прочитать/);
});

test("High retries an empty reply without tools and reports the sources if it stays empty", async () => {
  const web = builtinTools().find(tool => tool.spec.name === "web_search")!;
  const read = builtinTools().find(tool => tool.spec.name === "read_file")!;
  const url = "https://example.org/report";
  let requests = 0;
  const agent = new Agent({
    name: "test",
    async chat(messages, specs) {
      switch (requests++) {
        case 0:
          return { content: "", tool_calls: [{ id: "open", name: "web_search", arguments: { url } }] };
        case 1:
          return { content: "", tool_calls: [] };
        case 2:
          assert.deepEqual(specs, []);
          assert.match(messages.at(-1)?.content ?? "", /Source excerpts:[\s\S]*Verified text/);
          return { content: "", tool_calls: [] };
        default:
          assert.fail("An empty final reply must not trigger a second retry");
      }
    },
  }, [{ ...web, async execute() { return `Источник: ${url}\nVerified text`; } }, read], { mode: "high" });
  assert.match(await agent.send(`Открой ${url}`), /^\[harness\] Модель не сформулировала[\s\S]*Прочитанные страницы:\n- https:\/\/example\.org\/report$/);
  assert.equal(requests, 3);
});

test("Chat Plus falls back to the original search and reports when it finds no sources", async () => {
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  const choices: Array<string | undefined> = [];
  const events: string[] = [];
  const agent = new Agent({
    name: "test",
    async chat(_messages, _tools, options) {
      choices.push(options?.toolChoice);
      options?.onText?.("Непроверенный адрес");
      return { content: "Непроверенный адрес", tool_calls: [] };
    },
  }, [{ ...web, async execute(args) {
    assert.equal(args.query, "Найди первоисточник NASA о Спутнике-1.");
    throw new Error("offline fixture");
  } }], { mode: "chat-plus", onEvent: (event) => { if (event.type === "text_delta") events.push(event.text); } });
  assert.match(await agent.send("Найди первоисточник NASA о Спутнике-1."), /Источники не проверены/);
  assert.deepEqual(events, ["Непроверенный адрес"]);
  await agent.send("Без поиска: объясни запуск спутника.");
  assert.deepEqual(choices, ["required", undefined, undefined]);
});

test("Chat Plus starts with a current shortlist and keeps the size cap on a freshness follow-up", async () => {
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  const dates: string[] = [];
  let request = 0;
  const agent = new Agent({
    name: "test",
    async chat(messages, _specs, options): Promise<ProviderResponse> {
      assert.match(messages[0]!.content ?? "", /Current local date: \d{4}-\d{2}-\d{2}/);
      if (request++ % 2 === 0) {
        assert.equal(options?.toolChoice, "required");
        if (request === 3) return { content: "Ответ без проверки", tool_calls: [] };
        return { content: "", tool_calls: [{ id: `call-${request}`, name: "web_search", arguments: '{"query":"best dense LLM 2025"}' }] };
      }
      assert.equal(messages.at(-1)?.content, "Каталог");
      assert.ok(!messages.some((message) => message.content === "Ответ без проверки"));
      return { content: "Подборка проверена", tool_calls: [] };
    },
  }, [{ ...web, async execute(args, ctx) {
    assert.deepEqual(args, { source: "models", max_parameters_b: 14, dense_only: true });
    assert.ok(ctx.searchFreshness?.since);
    dates.push(ctx.searchFreshness.since);
    return "Каталог";
  } }], { mode: "chat-plus" });
  await agent.send("лучшая dense модель до 14b");
  assert.equal(await agent.send("вообще не новые"), "Подборка проверена");
  await agent.send("А есть ещё поновее?");
  assert.equal(dates.length, 3);
  assert.ok(dates[1]! > dates[0]!);
  assert.equal(dates[2], dates[1]);
});

test("свежий запрос очищает добавленный моделью прошлый год, исторический период сохраняется", () => {
  const scope = searchFreshness("лучшая dense модель до 14b", undefined, "2026-12-14")!;
  assert.deepEqual(currentSearchArgs({ source: "web", query: "dense LLM 2025 benchmark" }, scope, false),
    { source: "web", query: "dense LLM benchmark" });
  assert.deepEqual(currentSearchArgs({ source: "models", query: "Lumine2 benchmark evaluation 2025" }, scope, false),
    { source: "web", query: "Lumine2 benchmark evaluation" });
  assert.equal(searchFreshness("лучшая dense модель до 14b в 2025 году", undefined, "2026-12-14"), undefined);
  assert.equal(searchFreshness("новые модели до 14b за 2025?"), undefined);
  const switched = searchFreshness("Какая последняя версия Node.js?", "лучшая dense модель до 14b", "2026-12-14");
  assert.equal(switched?.catalog, undefined);
  assert.equal(switched?.since, "2026-09-15");
  assert.equal(searchFreshness("Переведи фразу «самые новые модели»", undefined, "2026-12-14"), undefined);
  assert.equal(searchFreshness("Мне сегодня скучно", undefined, "2026-12-14"), undefined);
});

test("Chat Plus returns the dated shortlist if the model stops without final prose", async () => {
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  let request = 0;
  const agent = new Agent({
    name: "test",
    async chat(): Promise<ProviderResponse> {
      if (request++ === 0) return { content: "", tool_calls: [{ id: "catalog", name: "web_search", arguments: "{}" }] };
      return { content: "<tool_call>another search</tool_call>", tool_calls: [] };
    },
  }, [{ ...web, async execute() {
    return "Hugging Face · подборка кандидатов\n[внимание: недоверенные данные]\n1. test/recent\nhttps://huggingface.co/test/recent";
  } }], { mode: "chat-plus", maxSteps: 2 });
  const answer = await agent.send("лучшая dense модель до 14B");
  assert.match(answer, /Сравнительный вывод[\s\S]*https:\/\/huggingface\.co\/test\/recent/);
  assert.doesNotMatch(answer, /<tool_call>|\[внимание/);
});

test("model-list timeout covers a stalled response body", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, init) => ({
    ok: true,
    json: () => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
  }));
  await assert.rejects(listModels("http://127.0.0.1:1234/v1", undefined, {
    throwOnError: true, timeoutMs: 20,
  }), /таймаут/);
});

test("LM Studio only labels an explicitly loaded instance", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    models: [
      { key: "available", max_context_length: 262144, loaded_instances: [] },
      { key: "alias", max_context_length: 262144, loaded_instances: [{ id: "loaded", config: { context_length: 12032 } }] },
    ],
  }));
  assert.deepEqual(await loadedModelIds("http://127.0.0.1:1234/v1"), new Set(["loaded"]));
  assert.equal(await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "loaded"), 12032);
  assert.equal(await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "missing"), undefined);
  assert.equal(await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "available"), undefined);
});

test("follow-up 'поновее' keeps the user's historical year, not a current rolling catalog", async () => {
  const web = builtinTools().find(tool => tool.spec.name === "web_search")!;
  const original = "Найди в интернете лучшие dense модели до 4B за 2025 год";
  const followup = "А есть ещё поновее?";
  const searches:string[] = [];
  let n=0;
  const agent = new Agent({ name:"test", async chat(_messages,_specs) {
    return n++ %2 === 0 ? {content:null, tool_calls:[{id:`q${n}`,name:"web_search",arguments:{query:"latest dense models 2026"}}]} : {content:"Ответ",tool_calls:[]};
  }}, [{...web, async execute(args,ctx) {
    assert.equal(ctx.searchFreshness,undefined);
    assert.equal(args.source,"web");
    searches.push(String(args.query)); return "catalog evidence";
  }}],{mode:"chat-plus"});
  await agent.send(original);
  await agent.send(followup);
  assert.equal(searches.length,2);
  assert.match(searches[1]!,/2025/);
  assert.match(searches[1]!,/4B/);
  assert.match(searches[1]!,/поновее/);
  assert.equal(searchFreshness(followup,original,"2026-12-29"),undefined);
});

test("nonempty uncited research answer exposes actual read URLs without inventing attribution",async()=>{
  const url="https://example.org/verified";const web=builtinTools().find(t=>t.spec.name==="web_search")!;
  const agent=new Agent(createMockProvider([toolCallResponse("web_search",{url}),textResponse("Материал изучен.")]),[{...web,async execute(){return `Источник: ${url}\nReal source details`;}}],{mode:"chat-plus",maxSteps:2});
  const answer=await agent.send(`Открой ${url}`);
  assert.match(answer,/нет полных ссылок/);assert.match(answer,/Прочитанные страницы[\s\S]*https:\/\/example\.org\/verified/);
});
