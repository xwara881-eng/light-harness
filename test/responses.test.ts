import test from "node:test";
import assert from "node:assert/strict";
import { createResponsesProvider } from "../src/llm/responses.ts";
import { resolveProviderFromEnv } from "../src/llm/resolve.ts";

/** Заглушка fetch с захватом тела запроса (для проверки wire-формата). */
function stubCapture(handler: (url: string, body: unknown) => Response): {
  requests: Array<{ url: string; body: unknown }>;
  restore: () => void;
} {
  const orig = globalThis.fetch;
  const requests: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    let body: unknown;
    if (init?.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    requests.push({ url, body });
    return handler(url, body);
  }) as typeof fetch;
  return { requests, restore: () => void (globalThis.fetch = orig) };
}

/** SSE-ответ с готовыми событиями (для проверки стрим-парсинга Responses API). */
function sseResponse(events: Array<Record<string, unknown>>): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ev of events) c.enqueue(enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
      c.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

const OK_TEXT = {
  status: "completed",
  output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
};

test("responses: не-стрим текст и usage (пункт 3)", async () => {
  const stub = stubCapture(() =>
    Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "привет" }] }],
      usage: { input_tokens: 5, output_tokens: 2 },
    }),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "gpt-4o", stream: false });
    let streamed = "";
    const res = await provider.chat([{ role: "user", content: "привет" }], [], {
      onText: (d) => {
        streamed += d;
      },
    });
    assert.equal(res.content, "привет");
    assert.equal(streamed, "привет", "текст отдан через onText");
    assert.deepEqual(res.tool_calls, []);
    assert.equal(res.usage?.promptTokens, 5);
    assert.equal(res.usage?.completionTokens, 2);
    assert.ok(stub.requests[0].url.endsWith("/v1/responses"), "POST на /responses");
    assert.equal((stub.requests[0].body as { model: string }).model, "gpt-4o");
  } finally {
    stub.restore();
  }
});

test("responses: tool-calls из output (пункт 3)", async () => {
  const stub = stubCapture(() =>
    Response.json({
      status: "completed",
      output: [{ type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' }],
    }),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "gpt-4o", stream: false });
    const res = await provider.chat([{ role: "user", content: "читай" }], []);
    assert.equal(res.tool_calls.length, 1);
    assert.equal(res.tool_calls[0].name, "read_file");
    assert.equal(res.tool_calls[0].arguments, '{"path":"a.txt"}');
    assert.equal(res.content, null);
  } finally {
    stub.restore();
  }
});

test("responses: reasoning.effort, store, max_output_tokens в теле запроса (пункт 5)", async () => {
  const stub = stubCapture(() => Response.json(OK_TEXT));
  try {
    const provider = createResponsesProvider({
      baseUrl: "http://x/v1",
      model: "o3",
      stream: false,
      reasoningEffort: "high",
      store: false,
      maxOutputTokens: 512,
    });
    await provider.chat([{ role: "user", content: "hi" }], []);
    const body = stub.requests[0].body as Record<string, unknown>;
    assert.deepEqual(body.reasoning, { effort: "high" });
    assert.equal(body.store, false);
    assert.equal(body.max_output_tokens, 512);
  } finally {
    stub.restore();
  }
});

test("responses: system → instructions, tool → function_call_output (пункт 3)", async () => {
  const stub = stubCapture(() => Response.json(OK_TEXT));
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "gpt-4o", stream: false });
    await provider.chat(
      [
        { role: "system", content: "ты агент" },
        { role: "user", content: "выполни" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", name: "f", arguments: "{}" }] },
        { role: "tool", content: "результат", tool_call_id: "c1" },
      ],
      [],
    );
    const body = stub.requests[0].body as { instructions?: string; input: Array<Record<string, unknown>> };
    assert.equal(body.instructions, "ты агент", "системное сообщение ушло в instructions");
    const kinds = body.input.map((i) => (i.type as string) ?? (i.role as string));
    assert.ok(kinds.includes("function_call"), "assistant tool_call → function_call");
    assert.ok(kinds.includes("function_call_output"), "tool-результат → function_call_output");
  } finally {
    stub.restore();
  }
});

test("responses: стрим — дельты текста и tool-calls из response.completed", async () => {
  const events = [
    { type: "response.output_text.delta", delta: "пр" },
    { type: "response.output_text.delta", delta: "ивет" },
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "function_call", call_id: "c1", name: "f", arguments: "{}" }],
        usage: { input_tokens: 3, output_tokens: 4 },
      },
    },
  ];
  const sse = events.map((e) => `data: ${JSON.stringify(e)}`).join("\n\n") + "\n\ndata: [DONE]\n\n";
  const stub = stubCapture(
    () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "gpt-4o", stream: true });
    let streamed = "";
    const res = await provider.chat([{ role: "user", content: "hi" }], [], {
      onText: (d) => {
        streamed += d;
      },
    });
    assert.equal(res.content, "привет");
    assert.equal(streamed, "привет");
    assert.equal(res.tool_calls.length, 1, "tool-call взят из response.completed");
    assert.equal(res.tool_calls[0].name, "f");
    assert.equal(res.usage?.promptTokens, 3);
  } finally {
    stub.restore();
  }
});

test("responses: завершённый текст выводится один раз при отсутствующих дельтах", async () => {
  let request = 0;
  const stub = stubCapture(() => {
    if (request++ === 0) return sseResponse([{ type: "response.completed", response: OK_TEXT }]);
    return sseResponse([
      { type: "response.output_text.delta", delta: "o" },
      { type: "response.output_text.done", text: "ok" },
      { type: "response.completed", response: { status: "completed" } },
    ]);
  });
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "test", stream: true });
    for (let i = 0; i < 2; i++) {
      const deltas: string[] = [];
      const result = await provider.chat([{ role: "user", content: "Answer" }], [], { onText: delta => deltas.push(delta) });
      assert.equal(result.content, "ok");
      assert.equal(deltas.join(""), "ok");
    }
  } finally {
    stub.restore();
  }
});

test("responses: обрезанный стрим без response.completed не выполняет tool-calls", async () => {
  const sse = 'data: {"type":"response.output_text.delta","delta":"частично"}\n\n';
  const stub = stubCapture(
    () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "gpt-4o", stream: true });
    const res = await provider.chat([{ role: "user", content: "hi" }], []);
    assert.equal(res.content, "частично", "прозвучавший текст сохранён");
    assert.deepEqual(res.tool_calls, [], "оборванные tool-calls не выполняем");
  } finally {
    stub.restore();
  }
});

test("responses: HTTP-ошибка показывает статус и тело (пункт 6)", async () => {
  const stub = stubCapture(
    () =>
      new Response(JSON.stringify({ error: { message: "bad key" } }), {
        status: 401,
        statusText: "Unauthorized",
      }),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "gpt-4o", stream: false });
    await assert.rejects(() => provider.chat([{ role: "user", content: "hi" }], []), /HTTP 401/);
  } finally {
    stub.restore();
  }
});

test("resolveProviderFromEnv: HARNESS_PROTOCOL=responses включает Responses API (пункты 3 и 4)", async () => {
  // Облачный URL + заданная модель → ни одного служебного запроса к сети.
  const r = await resolveProviderFromEnv({
    HARNESS_PROVIDER: "openai",
    HARNESS_BASE_URL: "https://api.example.com/v1",
    HARNESS_MODEL: "gpt-4o",
    HARNESS_PROTOCOL: "responses",
  } as NodeJS.ProcessEnv);
  assert.ok(r.provider.name.startsWith("openai-responses:"), `ожидался responses-провайдер, got ${r.provider.name}`);
  assert.ok(r.note.includes("responses"), "note упоминает протокол responses");
});

test("resolveProviderFromEnv: по умолчанию протокол auto (спецификация Responses API)", async () => {
  const r = await resolveProviderFromEnv({
    HARNESS_PROVIDER: "openai",
    HARNESS_BASE_URL: "https://api.example.com/v1",
    HARNESS_MODEL: "gpt-4o",
  } as NodeJS.ProcessEnv);
  assert.ok(r.provider.name.startsWith("openai-auto:"), `по умолчанию auto-провайдер, got ${r.provider.name}`);
  assert.ok(r.note.includes("протокол auto"), "note упоминает протокол auto");
});

test("resolveProviderFromEnv: легаси HARNESS_PROTOCOL=chat — chat-completions (обратная совместимость)", async () => {
  const r = await resolveProviderFromEnv({
    HARNESS_PROVIDER: "openai",
    HARNESS_BASE_URL: "https://api.example.com/v1",
    HARNESS_MODEL: "gpt-4o",
    HARNESS_PROTOCOL: "chat",
  } as NodeJS.ProcessEnv);
  assert.ok(r.provider.name.startsWith("openai-compat:"), `легаси chat → chat-completions, got ${r.provider.name}`);
});

test("resolveProviderFromEnv: HARNESS_PROTOCOL=auto — auto-провайдер и note", async () => {
  const r = await resolveProviderFromEnv({
    HARNESS_PROVIDER: "openai",
    HARNESS_BASE_URL: "https://api.example.com/v1",
    HARNESS_MODEL: "gpt-4o",
    HARNESS_PROTOCOL: "auto",
  } as NodeJS.ProcessEnv);
  assert.ok(r.provider.name.startsWith("openai-auto:"), `ожидался auto-провайдер, got ${r.provider.name}`);
  assert.ok(r.note.includes("протокол auto"), "note упоминает протокол auto");
});

test("resolveProviderFromEnv: HARNESS_USER_AGENT уходит в заголовках (провайдеры с gate по клиенту)", async () => {
  const real = globalThis.fetch;
  let ua: string | null = null;
  globalThis.fetch = (async (_input: unknown, init?: { headers?: Record<string, string> }) => {
    ua = init?.headers?.["user-agent"] ?? null;
    return Response.json(OK_TEXT);
  }) as typeof fetch;
  try {
    const r = await resolveProviderFromEnv({
      HARNESS_PROVIDER: "openai",
      HARNESS_BASE_URL: "https://api.example.com/v1",
      HARNESS_MODEL: "gpt-4o",
      HARNESS_PROTOCOL: "responses",
      HARNESS_USER_AGENT: "TestHarness/1.0",
    } as NodeJS.ProcessEnv);
    await r.provider.chat([{ role: "user", content: "ok" }], []);
    assert.equal(ua, "TestHarness/1.0");
  } finally {
    globalThis.fetch = real;
  }
});

test("responses: error-событие в потоке — ошибка API без повтора не-стримом (пункт 3)", async () => {
  const stub = stubCapture(() =>
    sseResponse([
      { type: "response.created", response: { status: "in_progress", output: [] } },
      { type: "error", error: { code: "rate_limit_exceeded", message: "slow down" } },
    ]),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "m" });
    await assert.rejects(provider.chat([{ role: "user", content: "hi" }], []), /rate_limit_exceeded: slow down/);
    assert.equal(stub.requests.length, 1, "ошибку API не ретраим не-стримом");
  } finally {
    stub.restore();
  }
});

test("responses: response.failed — ошибка с кодом и сообщением (пункт 3)", async () => {
  const stub = stubCapture(() =>
    sseResponse([
      { type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "boom" } } },
    ]),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "m" });
    await assert.rejects(provider.chat([{ role: "user", content: "hi" }], []), /server_error: boom/);
  } finally {
    stub.restore();
  }
});

test("responses: tool-call собран из потока, если completed без output (пункт 3)", async () => {
  const stub = stubCapture(() =>
    sseResponse([
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_9", name: "read_file", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: '{"path":' },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: '"a.txt"}' },
      { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: '{"path":"a.txt"}' },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ]),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "m" });
    const res = await provider.chat([{ role: "user", content: "читай" }], []);
    assert.equal(res.tool_calls.length, 1);
    assert.equal(res.tool_calls[0].name, "read_file");
    assert.equal(res.tool_calls[0].arguments, '{"path":"a.txt"}');
    assert.equal(res.tool_calls[0].id, "call_9");
  } finally {
    stub.restore();
  }
});

test("responses: незавершённый tool-call (без done) не выполняется", async () => {
  const stub = stubCapture(() =>
    sseResponse([
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: '{"pat' },
      // обрыв потока: нет .done и нет completed
    ]),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "m" });
    const res = await provider.chat([{ role: "user", content: "читай" }], []);
    assert.deepEqual(res.tool_calls, [], "оборванный tool-call не выполняем");
  } finally {
    stub.restore();
  }
});

test("responses: usage.total_tokens → totalTokens (поток и не-стрим)", async () => {
  const stub1 = stubCapture(() =>
    sseResponse([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
        },
      },
    ]),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "m" });
    const res = await provider.chat([{ role: "user", content: "hi" }], []);
    assert.equal(res.usage?.totalTokens, 8);
    assert.equal(res.usage?.promptTokens, 5);
  } finally {
    stub1.restore();
  }
  const stub2 = stubCapture(() =>
    Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    }),
  );
  try {
    const provider = createResponsesProvider({ baseUrl: "http://x/v1", model: "m", stream: false });
    const res = await provider.chat([{ role: "user", content: "hi" }], []);
    assert.equal(res.usage?.totalTokens, 8);
  } finally {
    stub2.restore();
  }
});

test("responses: HTTP success with incomplete status cannot dispatch a tool", async () => {
  const stub = stubCapture(() => Response.json({ status: "incomplete", output: [
    {type:"function_call",call_id:"c1",name:"write_file",arguments:'{"path":"a.txt","content":"x"}'}
  ] }));
  try {
    const res = await createResponsesProvider({baseUrl:"http://x/v1",model:"m",stream:false}).chat([{role:"user",content:"write"}],[]);
    assert.deepEqual(res.tool_calls, []);
    assert.equal(res.finishReason, "length");
  } finally { stub.restore(); }
});

test("responses: completed argument events plus incomplete terminal never dispatch", async () => {
  const stub = stubCapture(() => new Response([
    {type:"response.output_item.added", output_index:0,item:{type:"function_call",id:"fc",call_id:"c1",name:"write_file"}},
    {type:"response.function_call_arguments.done", item_id:"fc", output_index:0, arguments:'{"path":"a.txt","content":"x"}'},
    {type:"response.incomplete",response:{status:"incomplete",output:[]}},
  ].map(e=>`data: ${JSON.stringify(e)}\n\n`).join('')+'data: [DONE]\n\n',{headers:{"content-type":"text/event-stream"}}));
  try {
    const res=await createResponsesProvider({baseUrl:"http://x/v1",model:"m"}).chat([{role:"user",content:"write"}],[]);
    assert.deepEqual(res.tool_calls,[]);
    assert.equal(res.finishReason,"length");
  } finally {stub.restore();}
});
