import test from "node:test";
import assert from "node:assert/strict";
import { createOpenAICompatProvider } from "../src/llm/openai.ts";
import type { ChatOptions, ToolSpec } from "../src/types.ts";

const URL = "http://127.0.0.1:1/v1/chat/completions";
const TOOLS: ToolSpec[] = [];
const MESSAGES = [{ role: "user" as const, content: "привет" }];

interface FetchCall {
  body: { stream?: boolean };
}

function stubFetch(
  handler: (call: FetchCall, n: number) => Response | Promise<Response>,
): {
  calls: FetchCall[];
  restore: () => void;
} {
  const real = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    calls.push({ body });
    return handler({ body }, calls.length);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

function jsonResponse(obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("не-стрим: контент и tool_calls возвращаются, текст идёт через onText", async () => {
  const stub = stubFetch(() =>
    jsonResponse({
      choices: [
        {
          message: {
            content: "привет из не-стрима",
            tool_calls: [
              {
                id: "c1",
                function: { name: "read_file", arguments: '{"path":"a.txt"}' },
              },
            ],
          },
        },
      ],
    }),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
      stream: false,
    });
    const deltas: string[] = [];
    const res = await provider.chat(MESSAGES, TOOLS, {
      onText: (d) => deltas.push(d),
    });
    assert.equal(res.content, "привет из не-стрима");
    assert.equal(res.tool_calls.length, 1);
    assert.equal(res.tool_calls[0].name, "read_file");
    assert.deepEqual(
      deltas,
      ["привет из не-стрима"],
      "не-стрим должен печатать текст через onText",
    );
    assert.equal(stub.calls[0].body.stream, false);
  } finally {
    stub.restore();
  }
});

test("сервер проигнорировал stream:true и вернул JSON — ответ разобран", async () => {
  const stub = stubFetch(() =>
    jsonResponse({ choices: [{ message: { content: "json-вместо-стрима" } }] }),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.equal(res.content, "json-вместо-стрима");
  } finally {
    stub.restore();
  }
});

test("стрим отклонён сервером (HTTP 400) — фолбэк на не-стрим без дублирования", async () => {
  const stub = stubFetch((call) =>
    call.body.stream
      ? new Response('{"error":"stream not supported"}', {
          status: 400,
          statusText: "Bad Request",
        })
      : jsonResponse({ choices: [{ message: { content: "фолбэк-ответ" } }] }),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const deltas: string[] = [];
    const res = await provider.chat(MESSAGES, TOOLS, {
      onText: (d) => deltas.push(d),
    });
    assert.equal(res.content, "фолбэк-ответ");
    assert.deepEqual(
      deltas,
      ["фолбэк-ответ"],
      "текст должен появиться ровно один раз",
    );
    assert.equal(stub.calls.length, 2);
    assert.equal(stub.calls[0].body.stream, true);
    assert.equal(stub.calls[1].body.stream, false);
  } finally {
    stub.restore();
  }
});

test("стрим оборвался до единого токена — фолбэк на не-стрим", async () => {
  const stub = stubFetch((call) => {
    if (call.body.stream) {
      const broken = new ReadableStream<Uint8Array>({
        start(c) {
          c.error(new Error("обрыв соединения"));
        },
      });
      return new Response(broken, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return jsonResponse({
      choices: [{ message: { content: "дочитано не-стримом" } }],
    });
  });
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const deltas: string[] = [];
    const res = await provider.chat(MESSAGES, TOOLS, {
      onText: (d) => deltas.push(d),
    });
    assert.equal(res.content, "дочитано не-стримом");
    assert.deepEqual(deltas, ["дочитано не-стримом"]);
    assert.equal(stub.calls.length, 2);
  } finally {
    stub.restore();
  }
});

test("стрим оборвался после частичного текста — фолбэка нет, ответ не удваивается", async () => {
  const stub = stubFetch((call) => {
    if (call.body.stream) {
      const enc = new TextEncoder();
      // pull-стрим: сначала чанк гарантированно читается, потом обрыв
      let sent = false;
      const broken = new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(
              enc.encode(
                'data: {"choices":[{"delta":{"content":"частично"}}]}\n\n',
              ),
            );
          } else {
            c.error(new Error("обрыв после частичного вывода"));
          }
        },
      });
      return new Response(broken, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return jsonResponse({
      choices: [{ message: { content: "НЕ ДОЛЖНО ПОЯВИТЬСЯ" } }],
    });
  });
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const deltas: string[] = [];
    await assert.rejects(() =>
      provider.chat(MESSAGES, TOOLS, { onText: (d) => deltas.push(d) }),
    );
    assert.deepEqual(deltas, ["частично"], "частичный текст отдан один раз");
    assert.equal(
      stub.calls.length,
      1,
      "фолбэк после частичного вывода запрещён",
    );
  } finally {
    stub.restore();
  }
});

test("usage снимается с не-стрим ответа", async () => {
  const stub = stubFetch(() =>
    jsonResponse({
      choices: [{ message: { content: "x" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 34 },
    }),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
      stream: false,
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.deepEqual(res.usage, { promptTokens: 120, completionTokens: 34 });
  } finally {
    stub.restore();
  }
});

test("usage снимается с финального чанка стрима", async () => {
  const stub = stubFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"ок"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
    ]),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.deepEqual(res.usage, { promptTokens: 50, completionTokens: 5 });
  } finally {
    stub.restore();
  }
});

test("max_tokens не отправляется без явной настройки и отправляется при задаче", async () => {
  const stub = stubFetch(() =>
    jsonResponse({ choices: [{ message: { content: "x" } }] }),
  );
  try {
    const p1 = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
      stream: false,
    });
    await p1.chat(MESSAGES, TOOLS);
    assert.equal(
      "max_tokens" in (stub.calls[0].body as Record<string, unknown>),
      false,
    );

    const p2 = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
      stream: false,
      maxTokens: 512,
    });
    await p2.chat(MESSAGES, TOOLS);
    assert.equal(
      (stub.calls[1].body as Record<string, unknown>)["max_tokens"],
      512,
    );
  } finally {
    stub.restore();
  }
});

test("finish_reason снимается со стрима, в т.ч. из чанка без delta", async () => {
  const stub = stubFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"ок"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
    ]),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.equal(res.finishReason, "tool_calls");
    assert.equal(res.content, "ок");
  } finally {
    stub.restore();
  }
});

test("finish_reason снимается с не-стрим ответа", async () => {
  const stub = stubFetch(() =>
    jsonResponse({
      choices: [{ message: { content: "x" }, finish_reason: "length" }],
    }),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
      stream: false,
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.equal(res.finishReason, "length");
  } finally {
    stub.restore();
  }
});

test("SSE оборвался без [DONE] — tool-calls из оборванного потока не выполняются", async () => {
  const stub = stubFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"думаю..."}}]}\n\n',
      // tool-call начался, но поток оборвался на середине аргументов: [DONE] нет.
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write_file","arguments":"{\\"path\\":\\"a.txt\\",\\"cont"}}]}}]}\n\n',
    ]),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.equal(
      res.tool_calls.length,
      0,
      "оборванные tool-calls возвращать нельзя",
    );
    assert.equal(res.content, "думаю...");
    assert.equal(res.finishReason, "length");
  } finally {
    stub.restore();
  }
});

test("reasoning-дельты не загрязняют контент и попадают в ответ отдельно", async () => {
  const stub = stubFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"reasoning":"хм, сначала проверю файлы..."}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":" ещё строка"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ответ"}}]}\n\ndata: [DONE]\n\n',
    ]),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    let streamed = "";
    const res = await provider.chat(MESSAGES, TOOLS, {
      onText: (d) => (streamed += d),
    });
    assert.equal(res.reasoning, "хм, сначала проверю файлы... ещё строка");
    assert.equal(res.content, "ответ");
    assert.equal(
      streamed,
      "ответ",
      "в стрим уходит только контент, без reasoning",
    );
  } finally {
    stub.restore();
  }
});

test("стрим с [DONE] — tool-calls собираются как прежде", async () => {
  const stub = stubFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"a.txt\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
    ]),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.equal(res.tool_calls.length, 1);
    assert.equal(res.tool_calls[0].arguments, '{"path":"a.txt"}');
  } finally {
    stub.restore();
  }
});

test("отменённый сигнал — немедленный отказ без запросов к серверу", async () => {
  const stub = stubFetch(() =>
    jsonResponse({ choices: [{ message: { content: "x" } }] }),
  );
  try {
    const controller = new AbortController();
    controller.abort();
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    await assert.rejects(
      () => provider.chat(MESSAGES, TOOLS, { signal: controller.signal }),
      (e: Error) => e.name === "AbortError",
    );
    assert.equal(
      stub.calls.length,
      0,
      "после отмены запросов к серверу быть не должно",
    );
  } finally {
    stub.restore();
  }
});

test("L16: abort во время стрима — AbortError, частичный текст не повторяется, без фолбэка", async () => {
  let abortNow = false;
  const stub = stubFetch((call) => {
    if (call.body.stream) {
      const enc = new TextEncoder();
      let pulls = 0;
      const gated = new ReadableStream<Uint8Array>({
        async pull(c) {
          pulls++;
          if (pulls === 1) {
            c.enqueue(
              enc.encode(
                'data: {"choices":[{"delta":{"content":"частично"}}]}\n\n',
              ),
            );
            return;
          }
          // Второй read ждёт, пока тест прервёт запрос, и лишь затем отдаёт
          // следующий чанк: проверка отмены срабатывает на нём.
          while (!abortNow) await new Promise((r) => setTimeout(r, 5));
          c.enqueue(
            enc.encode('data: {"choices":[{"delta":{"content":"после"}}]}\n\n'),
          );
        },
      });
      return new Response(gated, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return jsonResponse({
      choices: [{ message: { content: "Фолбэк не должен появиться" } }],
    });
  });
  try {
    const controller = new AbortController();
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const deltas: string[] = [];
    const p = provider.chat(MESSAGES, TOOLS, {
      signal: controller.signal,
      onText: (d) => deltas.push(d),
    });
    // Ждём, пока первая дельта будет обработана, затем прерываем.
    for (let i = 0; i < 200 && deltas.length === 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    assert.equal(
      deltas.length,
      1,
      "первый чанк должен быть обработан до отмены",
    );
    controller.abort();
    abortNow = true;
    await assert.rejects(p, (e: Error) => e.name === "AbortError");
    assert.deepEqual(
      deltas,
      ["частично"],
      "отдан только текст до отмены, без повторов",
    );
    assert.equal(
      stub.calls.length,
      1,
      "после отмены фолбэк на не-стрим запрещён",
    );
  } finally {
    stub.restore();
  }
});

test("L16: несколько tool-calls с фрагментированными аргументами собираются по index", async () => {
  // Чанк стрима с tool_calls-дельтами; JSON.stringify снимает риск ошибок
  // экранирования в тестовых данных.
  const tcChunk = (
    parts: Array<{ index: number; id?: string; name?: string; args?: string }>,
  ): string => {
    const tool_calls = parts.map((p) => ({
      index: p.index,
      ...(p.id !== undefined ? { id: p.id } : {}),
      function: {
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.args !== undefined ? { arguments: p.args } : {}),
      },
    }));
    return `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n\n`;
  };
  const stub = stubFetch(() =>
    sseResponse([
      // c1: имя и начало аргументов
      tcChunk([{ index: 0, id: "c1", name: "read_file", args: '{"pat' }]),
      // c2: второй вызов, аргументы перемешаны с первым
      tcChunk([{ index: 1, id: "c2", name: "write_file", args: '{"path' }]),
      // продолжения обоих вызовов вперемешку
      tcChunk([
        { index: 0, args: 'h":"a.txt"}' },
        { index: 1, args: '":"b.txt"}' },
      ]),
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
    ]),
  );
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "m",
    });
    const res = await provider.chat(MESSAGES, TOOLS);
    assert.equal(res.tool_calls.length, 2, "оба вызова собраны");
    assert.equal(res.tool_calls[0].id, "c1");
    assert.equal(res.tool_calls[0].name, "read_file");
    assert.equal(res.tool_calls[0].arguments, '{"path":"a.txt"}');
    assert.equal(res.tool_calls[1].id, "c2");
    assert.equal(res.tool_calls[1].name, "write_file");
    assert.equal(res.tool_calls[1].arguments, '{"path":"b.txt"}');
    assert.equal(res.finishReason, "tool_calls");
  } finally {
    stub.restore();
  }
});

test("Chat Completions: реальный локальный сервер — не-стрим, стрим, эндпоинт и ключ (баг 6)", async () => {
  const http = await import("node:http");
  const seen: Array<{
    url: string;
    auth?: string;
    model?: string;
    stream?: boolean;
  }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as {
        model?: string;
        stream?: boolean;
      };
      seen.push({
        url: req.url ?? "",
        auth: req.headers["authorization"] as string | undefined,
        model: parsed.model,
        stream: parsed.stream,
      });
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"стрим-ок"}}]}\n\n');
        res.write(
          'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
        );
        res.end();
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              { message: { content: "не-стрим-ок" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }),
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    // Не-стрим: контент и usage.
    const p1 = createOpenAICompatProvider({
      baseUrl,
      model: "test-model",
      stream: false,
      apiKey: "sk-test",
    });
    const r1 = await p1.chat(MESSAGES, TOOLS);
    assert.equal(r1.content, "не-стрим-ок");
    assert.deepEqual(r1.usage, { promptTokens: 5, completionTokens: 2 });
    // Стрим: контент идёт через onText и собирается.
    const p2 = createOpenAICompatProvider({
      baseUrl,
      model: "test-model",
      stream: true,
      apiKey: "sk-test",
    });
    let streamed = "";
    const r2 = await p2.chat(MESSAGES, TOOLS, {
      onText: (d) => (streamed += d),
    });
    assert.equal(r2.content, "стрим-ок");
    assert.equal(streamed, "стрим-ок");
    // Эндпоинт, модель и ключ на проводе.
    assert.ok(
      seen.every((s) => s.url === "/v1/chat/completions"),
      `эндпоинт /v1/chat/completions, получено ${seen.map((s) => s.url).join(", ")}`,
    );
    assert.ok(seen.every((s) => s.model === "test-model"));
    assert.ok(
      seen.every((s) => s.auth === "Bearer sk-test"),
      "ключ уходит заголовком Bearer",
    );
    assert.equal(seen[0].stream, false);
    assert.equal(seen[1].stream, true);
  } finally {
    server.close();
  }
});

test("valid terminal empty assistant JSON is distinguishable from corrupt messages", async () => {
  const stub=stubFetch(()=>jsonResponse({choices:[{message:{role:"assistant",content:null},finish_reason:"stop"}]}));
  try {
    const p=createOpenAICompatProvider({baseUrl:"http://127.0.0.1:1",model:"m",stream:false});
    const result=await p.chat(MESSAGES,TOOLS);
    assert.equal(result.content,null);
    assert.equal(result.finishReason,"stop");
  } finally {stub.restore();}
});

test("valid terminal empty SSE assistant is distinguishable from bare DONE", async () => {
  const stub=stubFetch(()=>sseResponse(['data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n','data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']));
  try {
    const p=createOpenAICompatProvider({baseUrl:"http://127.0.0.1:1",model:"m"});
    const result=await p.chat(MESSAGES,TOOLS);
    assert.equal(result.content,null);
    assert.equal(result.finishReason,"stop");
  } finally {stub.restore();}
  const bare=stubFetch(()=>sseResponse(["data: [DONE]\n\n"]));
  try {
    const p=createOpenAICompatProvider({baseUrl:"http://127.0.0.1:1",model:"m"});
    await assert.rejects(()=>p.chat(MESSAGES,TOOLS),/Пустой поток/);
  } finally {bare.restore();}
});
