import test from "node:test";
import assert from "node:assert/strict";
import {
  loadedContextTokens,
  listModels,
  resolveProviderFromEnv,
  probeServerContextTokens,
  isLocalBaseUrl,
} from "../src/llm/resolve.ts";

/** Заглушка fetch: точный путь → ответ; более длинные ключи проверяются раньше. */
function stubFetch(map: Record<string, () => Response>): {
  restore: () => void;
} {
  const orig = globalThis.fetch;
  const entries = Object.entries(map).sort((a, b) => b[0].length - a[0].length);
  globalThis.fetch = (async (input: unknown) => {
    const url =
      typeof input === "string" ? input : (input as { url: string }).url;
    for (const [key, make] of entries) {
      if (url.endsWith(key)) return make();
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return {
    restore: () => {
      globalThis.fetch = orig;
    },
  };
}

const LMSTUDIO_ENV = {
  HARNESS_PROVIDER: "lmstudio",
  HARNESS_BASE_URL: "http://127.0.0.1:1234/v1",
} as NodeJS.ProcessEnv;

test("listModels читает GET /v1/models", async () => {
  const stub = stubFetch({
    "/v1/models": () =>
      Response.json({ data: [{ id: "qwen3-4b" }, { id: "gemma" }] }),
  });
  try {
    assert.deepEqual(await listModels("http://127.0.0.1:1234/v1"), [
      "qwen3-4b",
      "gemma",
    ]);
  } finally {
    stub.restore();
  }
});

test("listModels: сервер без списка моделей — null, не падаем", async () => {
  const stub = stubFetch({});
  try {
    assert.equal(await listModels("http://127.0.0.1:1234/v1"), null);
  } finally {
    stub.restore();
  }
});

test("loadedContextTokens берёт размер контекста загруженной модели", async () => {
  const stub = stubFetch({
    "/api/v1/models": () =>
      Response.json([
        { id: "qwen3-4b", state: "unloaded", max_context_length: 8192 },
        { id: "gemma", state: "loaded", max_context_length: 4096 },
      ]),
  });
  try {
    assert.equal(
      await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "gemma"),
      4096,
    );
    // Без подсказки — первая загруженная с контекстом.
    assert.equal(await loadedContextTokens("http://127.0.0.1:1234/v1"), 4096);
  } finally {
    stub.restore();
  }
});

test("loadedContextTokens: эндпоинт недоступен — undefined, не угадываем", async () => {
  const stub = stubFetch({});
  try {
    assert.equal(
      await loadedContextTokens("http://127.0.0.1:1234/v1"),
      undefined,
    );
  } finally {
    stub.restore();
  }
});

test("loadedContextTokens: форма LM Studio {models:[...]} с loaded_instances", async () => {
  const stub = stubFetch({
    "/api/v1/models": () =>
      Response.json({
        models: [
          {
            key: "qwen",
            loaded_instances: [],
            config: { context_length: 8192 },
          },
          {
            key: "small",
            loaded_instances: [{ id: "small" }],
            config: { context_length: 4096 },
          },
        ],
      }),
  });
  try {
    assert.equal(
      await loadedContextTokens("http://127.0.0.1:1234/v1"),
      4096,
      "загруженная модель",
    );
    assert.equal(
      await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "qwen"),
      8192,
      "подсказка по ключу",
    );
  } finally {
    stub.restore();
  }
});

test("resolveProviderFromEnv: lmstudio переиспользует openai-провайдер", async () => {
  const stub = stubFetch({
    "/v1/models": () => Response.json({ data: [{ id: "qwen3-4b-q4" }] }),
    "/api/v1/models": () =>
      Response.json([
        { id: "qwen3-4b-q4", state: "loaded", max_context_length: 16384 },
      ]),
  });
  try {
    const r = await resolveProviderFromEnv(LMSTUDIO_ENV);
    assert.equal(r.kind, "lmstudio");
    assert.ok(
      r.provider.name.startsWith("openai-compat:"),
      "тот же провайдер, что и у openai",
    );
    assert.equal(r.contextTokens, 16384, "контекст из /api/v1/models");
    assert.ok(
      r.note.includes("qwen3-4b-q4"),
      "модель подхватлена из /v1/models",
    );
  } finally {
    stub.restore();
  }
});

test("resolveProviderFromEnv: явный HARNESS_MODEL и HARNESS_CTX имеют приоритет", async () => {
  const stub = stubFetch({
    "/v1/models": () => Response.json({ data: [{ id: "qwen3-4b-q4" }] }),
    "/api/v1/models": () =>
      Response.json([
        { id: "qwen3-4b-q4", state: "loaded", max_context_length: 16384 },
      ]),
  });
  try {
    const r = await resolveProviderFromEnv({
      ...LMSTUDIO_ENV,
      HARNESS_MODEL: "my-model",
      HARNESS_CTX: "4096",
    } as NodeJS.ProcessEnv);
    assert.ok(r.provider.name.includes("my-model"));
    assert.equal(r.contextTokens, 4096);
  } finally {
    stub.restore();
  }
});

test("resolveProviderFromEnv: mock по умолчанию не трогает сеть", async () => {
  const stub = stubFetch({});
  try {
    const r = await resolveProviderFromEnv({} as NodeJS.ProcessEnv);
    assert.equal(r.kind, "mock");
    assert.equal(r.provider.name, "mock");
  } finally {
    stub.restore();
  }
});
test("probeServerContextTokens: n_ctx �� /props (������� � ��������� �������); 404 � undefined", async () => {
  const http = await import("node:http");
  const nestedServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }));
  });
  const topServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ n_ctx: 2048 }));
  });
  const bad = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((r) => nestedServer.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => topServer.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => bad.listen(0, "127.0.0.1", r));
  try {
    const nport = (nestedServer.address() as { port: number }).port;
    const tport = (topServer.address() as { port: number }).port;
    const bport = (bad.address() as { port: number }).port;
    assert.equal(
      await probeServerContextTokens(`http://127.0.0.1:${nport}/v1`),
      4096,
    );
    assert.equal(
      await probeServerContextTokens(`http://127.0.0.1:${tport}/v1`),
      2048,
    );
    assert.equal(
      await probeServerContextTokens(`http://127.0.0.1:${bport}/v1`),
      undefined,
    );
  } finally {
    nestedServer.close();
    topServer.close();
    bad.close();
  }
});

test("listModels throwOnError: HTTP-ошибка бросается со статусом и телом (пункт 6)", async () => {
  const stub = stubFetch({
    "/v1/models": () =>
      new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
        status: 401,
        statusText: "Unauthorized",
      }),
  });
  try {
    await assert.rejects(
      () =>
        listModels("http://127.0.0.1:1234/v1", "bad-key", {
          throwOnError: true,
        }),
      /HTTP 401/,
    );
  } finally {
    stub.restore();
  }
});

test("listModels без throwOnError: HTTP-ошибка — по-прежнему null (совместимость, пункт 9)", async () => {
  const stub = stubFetch({
    "/v1/models": () =>
      new Response("{}", { status: 401, statusText: "Unauthorized" }),
  });
  try {
    assert.equal(await listModels("http://127.0.0.1:1234/v1", "bad-key"), null);
  } finally {
    stub.restore();
  }
});

test("isLocalBaseUrl: loopback — локальный, внешний хост — облако (пункт 7)", () => {
  assert.equal(isLocalBaseUrl("http://127.0.0.1:1234/v1"), true);
  assert.equal(isLocalBaseUrl("http://localhost:11434/v1"), true);
  assert.equal(isLocalBaseUrl("http://[::1]:1234/v1"), true);
  assert.equal(isLocalBaseUrl("https://api.openai.com/v1"), false);
  assert.equal(isLocalBaseUrl("https://example.com/v1"), false);
});

test("resolveProviderFromEnv: облачный URL — без /tokenize, /props и /api/v1/models (пункт 7)", async () => {
  const requested: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url =
      typeof input === "string" ? input : (input as { url: string }).url;
    requested.push(url);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const r = await resolveProviderFromEnv({
      HARNESS_PROVIDER: "openai",
      HARNESS_BASE_URL: "https://api.example.com/v1",
      HARNESS_MODEL: "gpt-4o",
    } as NodeJS.ProcessEnv);
    assert.equal(
      r.counter.kind,
      "heuristic",
      "облачный провайдер — оценка, без серверного /tokenize",
    );
    assert.ok(
      !requested.some((u) => u.includes("/tokenize")),
      "/tokenize не отправляется",
    );
    assert.ok(
      !requested.some((u) => u.includes("/props")),
      "/props не отправляется",
    );
    assert.ok(
      !requested.some((u) => u.includes("/api/v1/models")),
      "/api/v1/models не отправляется",
    );
  } finally {
    globalThis.fetch = orig;
  }
});

test("resolveProviderFromEnv: API-ключ не попадает в note (пункт 10)", async () => {
  const stub = stubFetch({});
  try {
    const r = await resolveProviderFromEnv({
      HARNESS_PROVIDER: "openai",
      HARNESS_BASE_URL: "http://127.0.0.1:1234/v1",
      HARNESS_MODEL: "test-model",
      HARNESS_API_KEY: "sk-secret-abc123",
    } as NodeJS.ProcessEnv);
    assert.ok(
      !r.note.includes("sk-secret-abc123"),
      "ключ не должен попадать в note",
    );
    assert.ok(
      r.note.includes("ключ задан"),
      "note должен сообщать, что ключ задан",
    );
  } finally {
    stub.restore();
  }
});

test("HARNESS_CTX=0 explicitly disables automatic context discovery", async () => {
  const calls:string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input); calls.push(url);
    if(url.endsWith("/props")) return Response.json({n_ctx:8192});
    if(url.endsWith("/api/v1/models")) return Response.json([{id:"m",state:"loaded",context_length:4096}]);
    return new Response("no", {status:404});
  }) as typeof fetch;
  try {
    const r = await resolveProviderFromEnv({...LMSTUDIO_ENV,HARNESS_MODEL:"m",HARNESS_CTX:"0"});
    assert.equal(r.contextTokens,undefined);
    assert.ok(!calls.some(u=>u.endsWith("/props")||u.endsWith("/api/v1/models")));
  } finally {globalThis.fetch=original;}
});

test("listModels does not echo the API key returned by an untrusted error", async () => {
  const secret="synthetic-key-abs-123";
  const stub=stubFetch({"/v1/models":()=>new Response("invalid "+secret,{status:401})});
  try {
    await assert.rejects(()=>listModels("http://127.0.0.1:1234/v1",secret,{throwOnError:true}),
      (e:Error)=>/HTTP 401/.test(e.message)&&!e.message.includes(secret));
  } finally {stub.restore();}
});

test("listModels cancels unread non-success response bodies", async () => {
  let cancelled=false;
  const stub=stubFetch({"/v1/models":()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{status:401})});
  try {
    assert.equal(await listModels("http://127.0.0.1:1234/v1"),null);
    assert.ok(cancelled);
  } finally {stub.restore();}
});
