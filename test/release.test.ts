import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { setImmediate as tick } from "node:timers/promises";
import { Agent } from "../src/agent/loop.ts";
import {
  compactHistory,
  ContextOverflowError,
  serializeMessage,
  ROLE_OVERHEAD_TOKENS,
  COMPACTED_BOUNDARY,
} from "../src/agent/context.ts";
import {
  createMockProvider,
  textResponse,
  toolCallResponse,
} from "../src/llm/mock.ts";
import { createOpenAICompatProvider } from "../src/llm/openai.ts";
import { loadedContextTokens } from "../src/llm/resolve.ts";
import { modelsUrl, serviceRoot } from "../src/llm/urls.ts";
import { editFileTool, readFileTool, writeFileTool } from "../src/tools/fs.ts";
import { runShellTool } from "../src/tools/shell.ts";
import { parseTextToolCalls } from "../src/tools/parser.ts";
import { createWebSearchTool, parseDdgLite } from "../src/tools/web.ts";
import { loadConfig, resolveSettings } from "../src/ui/config.ts";
import { startTui } from "../src/ui/tui.ts";
import { Renderer } from "../src/ui/render.ts";
import type { ChatMessage, Tool } from "../src/types.ts";

function temp(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "legacy-103-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

const counter = {
  kind: "heuristic" as const,
  count: async (s: string) => s.length,
};
const budget = (totalTokens: number) => ({
  totalTokens,
  toolsTokens: 0,
  templateTokens: 0,
  reserveTokens: 0,
});
const size = (ms: ChatMessage[]) =>
  ms.reduce(
    (sum, m) => sum + serializeMessage(m).length + ROLE_OVERHEAD_TOKENS,
    0,
  );
const head: ChatMessage[] = [
  { role: "system", content: "s" },
  { role: "user", content: "first" },
];
const group = (id: string, args: unknown = {}): ChatMessage[] => [
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id, name: "probe", arguments: args }],
  },
  { role: "tool", content: "ok", tool_call_id: id },
];

test("компактизация сохраняет оба задания и целую последнюю группу или честно отказывает", async () => {
  const task: ChatMessage = { role: "user", content: "latest" };
  const boundary: ChatMessage = {role:"assistant",content:COMPACTED_BOUNDARY};
  const required = [...head, boundary, task, ...group("a"), ...group("b")];
  const history: ChatMessage[] = [
    ...head,
    { role: "assistant", content: "old".repeat(100) },
    task,
    ...group("a"),
    ...group("b"),
  ];
  assert.deepEqual(
    await compactHistory(history, budget(size(required)), counter),
    required,
  );
  const stats = { shrunkResults: 0, shrunkArgs: 0, droppedBlocks: 0 };
  await assert.rejects(
    compactHistory(history, budget(size(required) - 1), counter, stats),
    ContextOverflowError,
  );
  assert.equal(stats.droppedBlocks, 0);
});

test("отклонённый первый запрос не блокирует следующий", async () => {
  const provider = createMockProvider([textResponse("ok")]);
  const agent = new Agent(provider, [], {
    systemPrompt: "S",
    tokenCounter: counter,
    contextTokens: 400,
  });
  assert.match(await agent.send("x".repeat(500)), /переполнен/);
  assert.equal(provider.calls, 0);
  assert.equal(await agent.send("hello"), "ok");
  assert.equal(provider.calls, 1);
});

test("объектные аргументы сокращаются выборочно; стоимость линейная", async () => {
  const ms = [
    ...head,
    ...group("1", { body: "x".repeat(600) }),
    ...group("2"),
    ...group("3"),
  ];
  ms[2]!.tool_calls!.push({ id: "small", name: "probe", arguments: { v: 1 } });
  ms.splice(4, 0, { role: "tool", tool_call_id: "small", content: "ok" });
  const out = await compactHistory(ms, budget(size(ms) - 100), counter);
  assert.equal(out.length, ms.length);
  assert.match(String(out[2]!.tool_calls![0]!.arguments), /_shortened/);
  assert.deepEqual(out[2]!.tool_calls![1]!.arguments, { v: 1 });
  const history = [
    ...head,
    ...Array.from(
      { length: 200 },
      (_, i): ChatMessage => ({
        role: i % 2 ? "user" : "assistant",
        content: "x",
      }),
    ),
  ];
  let counts = 0;
  await compactHistory(history, budget(180 + size([{role:"assistant",content:COMPACTED_BOUNDARY}])), {
    ...counter,
    count: async (s) => {
      counts++;
      return s.length;
    },
  });
  assert.ok(counts <= history.length * 2);
});

test("повторная мутация с эквивалентными аргументами не выполняется повторно", async () => {
  let runs = 0;
  const tool: Tool = {
    spec: { name: "write_file", description: "fixture", parameters: {} },
    async execute() {
      runs++;
      return "ok";
    },
  };
  const provider = createMockProvider([
    toolCallResponse("write_file", { a: 1, b: 2 }, "a"),
    toolCallResponse("write_file", { v: 2 }, "b"),
    toolCallResponse("write_file", '{"b":2, "a":1}', "c"),
    textResponse("done"),
  ]);
  const agent = new Agent(provider, [tool], {
    contextTokens: 10000,
    generationReserve: 0,
    systemPrompt: "S",
    tokenCounter: counter,
  });
  assert.equal(await agent.send("first"), "done");
  assert.equal(runs, 2);
});

test("ошибка подтверждения не оставляет незакрытых вызовов", async () => {
  const agent = new Agent(
    createMockProvider([
      {
        content: null,
        tool_calls: ["a", "b"].map((id) => ({
          id,
          name: "probe",
          arguments: {},
        })),
      },
    ]),
    [],
    {
      confirm: async () => {
        throw new Error("fixture");
      },
    },
  );
  await assert.rejects(agent.send("test"), /fixture/);
  assert.deepEqual(
    agent.history.slice(-2).map((m) => m.tool_call_id),
    ["a", "b"],
  );
});

test("незавершённый SSE с finish_reason stop и примеры в Markdown не запускают инструмент", async (t) => {
  const marker = 'TOOL:{"name":"probe","arguments":{}}';
  assert.deepEqual(
    parseTextToolCalls(
      "```text\n" + marker + "\n```\n> " + marker + "\n    " + marker,
    ),
    [],
  );
  const chunk = {
    choices: [{ delta: { content: marker }, finish_reason: "stop" }],
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
  );
  let runs = 0;
  const agent = new Agent(
    createOpenAICompatProvider({
      baseUrl: "https://example.invalid",
      model: "m",
    }),
    [
      {
        spec: { name: "probe", description: "", parameters: {} },
        async execute() {
          runs++;
          return "ok";
        },
      },
    ],
  );
  assert.match(await agent.send("test"), /оборвался/);
  assert.equal(runs, 0);
});

test("HTTP 401, ошибки JSON и SSE не становятся успешными или повторными запросами", async (t) => {
  const responses = [
    new Response(null, { status: 401 }),
    Response.json({ error: "failed" }),
    new Response('event: error\ndata: {"error":"failed"}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    }),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    responses.shift(),
  );
  const provider = createOpenAICompatProvider({
    baseUrl: "https://example.invalid",
    model: "m",
  });
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(provider.chat([], []));
    assert.equal(fetch.mock.callCount(), i);
  }
});

test("активное окно точной модели и пути прокси", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      models: [
        { key: "demo2", context_length: 128 },
        {
          key: "demo",
          max_context_length: 131072,
          loaded_instances: [{ config: { context_length: 4096 } }],
        },
      ],
    }),
  );
  assert.equal(
    await loadedContextTokens("http://localhost:1234", undefined, "demo"),
    4096,
  );
  assert.equal(
    await loadedContextTokens("http://localhost:1234", undefined, "unknown"),
    undefined,
  );
  assert.equal(
    modelsUrl("http://host/proxy/v1/chat/completions"),
    "http://host/proxy/v1/models",
  );
  assert.equal(serviceRoot("http://host/proxy/v1/models"), "http://host/proxy");
  assert.match(
    resolveSettings({}, { HARNESS_PROVIDER: "ollama" }).baseUrl,
    /:11434/,
  );
});

test("TUI дорисовывает окончание строки при любом разделении чанков", () => {
  const line = "abcDEF";
  for (let split = 0; split <= line.length; split++) {
    let out = "";
    const renderer = new Renderer({
      write: (s) => {
        out += s;
        return true;
      },
    });
    renderer.streamDelta(line.slice(0, split));
    renderer.streamDelta(line.slice(split) + "\n");
    renderer.endStream();
    assert.ok(out.includes(line), `split ${split}`);
    renderer.system("x\x1b[2J");
    assert.ok(!out.includes("\x1b[2J"));
  }
});

async function tui(t: TestContext, extra: Record<string, string> = {}) {
  const env = {
    HARNESS_CONFIG: join(temp(t), "cfg.json"),
    HARNESS_PROVIDER: "mock",
    HARNESS_MODEL: "old",
    ...extra,
  };
  const stdin = new PassThrough(),
    stdout = new PassThrough();
  let output = "";
  stdout.on("data", (d) => (output += d.toString()));
  const ready = Promise.withResolvers<void>();
  const done = startTui({
    stdin,
    stdout,
    env,
    onExit: () => {},
    onReady: ready.resolve,
  });
  await Promise.race([ready.promise, done]);
  const send = async (line: string) => {
    stdin.write(line + "\r");
    await tick();
  };
  return { env, stdin, stdout, done, send, output: () => output };
}

test("env остаётся временным; отмена во время ввода ключа и выбора модели не меняет активный профиль", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "demo" }] }),
  );
  const { send, stdin, stdout, output, env, done } = await tui(t, {
    HARNESS_API_KEY: "fixture-env",
    HARNESS_BASE_URL: "https://a.invalid",
  });
  await send("/reasoning");
  assert.deepEqual(loadConfig(env), { reasoningExpanded: true });
  for (const submit of [false, true]) {
    for (const value of ["/model", "3", "https://b.invalid"]) await send(value);
    stdin.write("hidden-value");
    if (submit) await send("");
    stdin.write("\x03");
    await tick();
    await send("/reasoning");
    assert.equal(loadConfig(env).apiKey, undefined);
    assert.equal(loadConfig(env).baseUrl, undefined);
  }
  await send("/set apiKey fixture-manual");
  assert.ok(
    !output().includes("hidden-value") && !output().includes("fixture-manual"),
  );
  assert.equal(loadConfig(env).apiKey, "fixture-manual");
  await send("/exit");
  await done;
  assert.equal(stdout.listenerCount("resize"), 0);
});

test("bracketed paste сохраняет регистр, пробелы, табуляцию; /clear показывает актуальную модель", async (t) => {
  const { send, output, done, env } = await tui(t);
  await send("\x1b[200~Ab C\tDe🚀\x1b[201~");
  assert.ok(output().includes("Ab C\tDe🚀"));
  await send("/set model new-model");
  const mark = output().length;
  await send("/clear");
  assert.ok(output().slice(mark).includes("new-model"));
  await send("/set contextTokens 8192");
  await send("/set contextTokens -2");
  assert.equal(loadConfig(env).contextTokens, 8192);
  await send("/set contextTokens 0");
  assert.equal(loadConfig(env).contextTokens, undefined);
  await send("/exit");
  await done;
});

test("смена URL через env не переносит ключ; во время подключения нет запроса на старый сервер", async (t) => {
  assert.equal(
    resolveSettings(
      { baseUrl: "https://a.invalid", apiKey: "old" },
      { HARNESS_BASE_URL: "https://b.invalid" },
    ).apiKey,
    undefined,
  );
  const delayed = Promise.withResolvers<void>();
  const chats: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/tokenize")) await delayed.promise;
    if (url.endsWith("/chat/completions")) {
      chats.push(new URL(url).hostname);
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    }
    return new Response(null, { status: 404 });
  });
  const { send, done } = await tui(t, {
    HARNESS_PROVIDER: "openai",
    HARNESS_BASE_URL: "https://a.invalid",
    HARNESS_CTX: "8192",
  });
  await send("/set baseUrl http://localhost:1234/v1");
  await send("first");
  delayed.resolve();
  await tick();
  await send("second");
  assert.deepEqual(chats, ["localhost"]);
  await send("/exit");
  await done;
});

test("отмена, неоднозначная замена и неподдерживаемая кодировка не меняют файл", async (t) => {
  const cwd = temp(t),
    path = "test.txt",
    file = join(cwd, path);
  writeFileSync(file, "aaa");
  const args = { path, old_text: "aa", new_text: "b" };
  await assert.rejects(editFileTool.execute(args, { cwd }), /2 раз/);
  await assert.rejects(
    editFileTool.execute(
      { ...args, old_text: "aaa" },
      { cwd, signal: AbortSignal.abort() },
    ),
    { name: "AbortError" },
  );
  await assert.rejects(
    writeFileTool.execute(
      { path, content: "x" },
      { cwd, signal: AbortSignal.abort() },
    ),
    { name: "AbortError" },
  );
  assert.equal(readFileSync(file, "utf8"), "aaa");
  writeFileSync(file, Buffer.from([0xff, 97, 97]));
  await assert.rejects(editFileTool.execute(args, { cwd }));
  assert.equal(readFileSync(file)[0], 255);
  writeFileSync(file, "x".repeat(3879) + "🚀hello");
  const page = await readFileTool.execute({ path }, { cwd });
  assert.match(page, /charOffset=3879/);
});

test("длинный результат shell не скрывает код ошибки", async (t) => {
  const provider = createMockProvider([
    toolCallResponse("run_shell", {
      command: `node -e "console.log('a'.repeat(5000));process.exitCode=7"`,
    }),
    textResponse("ok"),
  ]);
  let ok = true;
  const agent = new Agent(provider, [runShellTool], {
    cwd: temp(t),
    onEvent: (e) => {
      if (e.type === "tool_result") ok = e.ok;
    },
  });
  await agent.send("test");
  assert.equal(ok, false);
  assert.match(agent.history.at(-2)!.content!, /код выхода: 7/);
});

test("Lite: порядок атрибутов, пропущенный сниппет, таймаут DNS", async () => {
  const results = parseDdgLite(
    `<a href='https://example.invalid' rel='nofollow'>one</a><a href='https://example.invalid/2' class='result-link'>two</a><td class='result-snippet'>desc</td>`,
  );
  assert.deepEqual(
    results.map((r) => r.snippet),
    ["", "desc"],
  );
  const web = createWebSearchTool({
    timeoutMs: 30,
    lookupImpl: () => new Promise(() => {}),
  });
  await assert.rejects(
    web.execute({ url: "https://example.invalid" }, { cwd: "." }),
    /таймаут/,
  );
});

function cleanEnv(cwd: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^HARNESS_/i.test(k)),
  );
  return {
    ...env,
    HARNESS_CONFIG: join(cwd, "config.json"),
    HARNESS_PROVIDER: "mock",
  };
}

test("plain: pipe, позиционный запрос, EOF на подтверждении", (t) => {
  const cwd = temp(t);
  const run = (input: string, args: string[], script: unknown[]) =>
    spawnSync(process.execPath, [resolve("src/cli.ts"), "--plain", ...args], {
      cwd,
      input,
      encoding: "utf8",
      timeout: 8000,
      env: { ...cleanEnv(cwd), HARNESS_MOCK_SCRIPT: JSON.stringify(script) },
    });
  const replies = [textResponse("reply1"), textResponse("reply2")];
  const piped = run("one\ntwo\n", [], replies);
  assert.equal(piped.status, 0);
  assert.match(piped.stdout, /reply1[\s\S]*reply2/);
  assert.match(run("", ["one"], replies).stdout, /reply1/);
  const eof = run(
    "one\n",
    [],
    [
      toolCallResponse("run_shell", { command: "echo ok > unexpected" }),
      textResponse("done"),
    ],
  );
  assert.equal(eof.status, 1);
  assert.equal(existsSync(join(cwd, "unexpected")), false);
});

test("контроль live: без чтений сценарий не проходит; с обоими чтениями и продолжением проходит", (t) => {
  const cwd = temp(t);
  for (const name of ["src", "package.json", "scripts/live.ts"])
    cpSync(name, join(cwd, name), { recursive: true });
  const stub = `let n=0;globalThis.fetch=async(url,opts)=>{
    if(url.endsWith('/models'))return Response.json({data:[{id:'dummy'}]});
    const compact=JSON.parse(opts.body).messages.some(m=>m.content?.includes('big1.txt'));
    const message={content:'only text'};
    if(compact && process.env.POSITIVE==='yes'){
      n++;
      if(n<3)message.tool_calls=[{id:'id'+n,function:{name:'read_file',arguments:JSON.stringify({path:'big'+n+'.txt'})}}];
      else message.content='big1.txt big-one-marker, big2.txt big-two-marker';
    }
    return Response.json({choices:[{message}]});
  };await import('./scripts/live.ts');`;
  for (const positive of [false, true]) {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", stub],
      {
        cwd,
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...cleanEnv(cwd),
          HARNESS_PROVIDER: "openai",
          HARNESS_BASE_URL: "https://example.invalid",
          POSITIVE: positive ? "yes" : "no",
        },
      },
    );
    assert.equal(result.status, 1, result.stderr); // Остальные сценарии намеренно не выполняются.
    const report = JSON.parse(
      readFileSync(join(cwd, "live-report.json"), "utf8"),
    );
    assert.equal(report.scenarios.at(-1).ok, positive, result.stdout);
  }
});
