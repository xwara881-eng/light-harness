// Auto-режим протокола (спецификация Responses API, пункт 1): авто-переключение
// с Chat Completions на Responses API при chat_completions_disabled, запоминание
// режима в сессии + юнит-тесты normalizeProtocol/isChatCompletionsDisabled.

import test from "node:test";
import assert from "node:assert/strict";
import { createAutoProvider } from "../src/llm/auto.ts";
import { normalizeProtocol, isChatCompletionsDisabled } from "../src/llm/protocol.ts";

const MESSAGES = [{ role: "user" as const, content: "привет" }];

interface Call {
  url: string;
  body: { stream?: boolean };
}

/** Фетч-заглушка с маршрутизацией по URL и захватом всех вызовов. */
function stubRouter(routes: (call: Call) => Response): { calls: Call[]; restore: () => void } {
  const real = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    let body: { stream?: boolean } = {};
    try {
      body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    } catch {
      // тело не JSON — для маршрутизации не важно
    }
    const call = { url, body };
    calls.push(call);
    return routes(call);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

function sse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

/** SSE-ответ Responses API: дельта текста + completed с output и usage. */
function responsesSse(text: string): Response {
  return sse([
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
    })}\n\n`,
  ]);
}

/** SSE-чанки Chat Completions с текстом (формат openai.ts). */
function chatSse(text: string): Response {
  return sse([
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ]);
}

/** 400 chat_completions_disabled — как у провайдеров с отключённым Chat Completions. */
function chatDisabledResponse(): Response {
  return new Response(
    JSON.stringify({ error: { code: "chat_completions_disabled", message: "use POST /v1/responses" } }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

test("auto: chat_completions_disabled → переключение на /v1/responses, режим запомнен", async () => {
  const stub = stubRouter((call) => {
    if (call.url.endsWith("/v1/chat/completions")) return chatDisabledResponse();
    if (call.url.endsWith("/v1/responses")) return responsesSse("из responses");
    return new Response("not found", { status: 404 });
  });
  try {
    const provider = createAutoProvider({ baseUrl: "http://127.0.0.1:1/v1", model: "m" });
    assert.equal(provider.name, "openai-auto:m", "до переключения имя openai-auto:");
    let streamed = "";
    const res = await provider.chat(MESSAGES, [], { onText: (d) => (streamed += d) });
    assert.equal(res.content, "из responses");
    assert.equal(streamed, "из responses", "текст пришёл дельтами");
    assert.equal(res.usage?.totalTokens, 7);
    // 1-й ход: chat/completions (стрим + фолбэк не-стрим в openai.ts) → /v1/responses.
    assert.equal(stub.calls.filter((c) => c.url.endsWith("/v1/chat/completions")).length, 2);
    assert.equal(stub.calls.filter((c) => c.url.endsWith("/v1/responses")).length, 1);
    // 2-й ход: сразу responses, без пробника chat/completions.
    const res2 = await provider.chat(MESSAGES, []);
    assert.equal(res2.content, "из responses");
    assert.equal(stub.calls.filter((c) => c.url.endsWith("/v1/chat/completions")).length, 2, "chat больше не дёргается");
    assert.equal(stub.calls.filter((c) => c.url.endsWith("/v1/responses")).length, 2);
    assert.ok(provider.name.startsWith("openai-auto-responses:"), `имя отражает активный протокол: ${provider.name}`);
  } finally {
    stub.restore();
  }
});

test("auto: URL явно с /responses — старт сразу с Responses API", async () => {
  const stub = stubRouter((call) => {
    if (call.url.endsWith("/v1/responses")) return responsesSse("сразу responses");
    return new Response("не должен вызываться", { status: 500 });
  });
  try {
    const provider = createAutoProvider({ baseUrl: "http://127.0.0.1:1/v1/responses", model: "m" });
    const res = await provider.chat(MESSAGES, []);
    assert.equal(res.content, "сразу responses");
    assert.ok(stub.calls.every((c) => c.url.endsWith("/v1/responses")), "служебных chat-запросов не было");
    assert.ok(provider.name.startsWith("openai-auto-responses:"));
  } finally {
    stub.restore();
  }
});

test("auto: chat/completions работает — Responses API не вызывается (обратная совместимость)", async () => {
  const stub = stubRouter((call) => {
    if (call.url.endsWith("/v1/chat/completions")) return chatSse("из chat");
    return new Response("responses не должен вызываться", { status: 500 });
  });
  try {
    const provider = createAutoProvider({ baseUrl: "http://127.0.0.1:1/v1", model: "m" });
    const res = await provider.chat(MESSAGES, []);
    assert.equal(res.content, "из chat");
    assert.ok(stub.calls.every((c) => c.url.endsWith("/v1/chat/completions")));
    assert.equal(provider.name, "openai-auto:m", "переключения не было");
  } finally {
    stub.restore();
  }
});

test("auto: 400 без chat_completions_disabled — ошибка пробрасывается, переключения нет", async () => {
  const stub = stubRouter((call) => {
    if (call.url.endsWith("/v1/chat/completions")) {
      return new Response(JSON.stringify({ error: { message: "model not found" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("responses не должен вызываться", { status: 500 });
  });
  try {
    const provider = createAutoProvider({ baseUrl: "http://127.0.0.1:1/v1", model: "m" });
    await assert.rejects(provider.chat(MESSAGES, []), /HTTP 400/);
    assert.ok(stub.calls.every((c) => c.url.endsWith("/v1/chat/completions")), "к responses не ходили");
    assert.equal(provider.name, "openai-auto:m");
  } finally {
    stub.restore();
  }
});

test("auto: client_not_allowed объясняется без повтора запроса в обоих протоколах", async () => {
  for (const path of ["/v1", "/v1/responses"]) {
    for (const stream of [true, false]) {
      const stub = stubRouter(() => Response.json({ error: { code: "client_not_allowed" } }, { status: 403 }));
      try {
        const provider = createAutoProvider({ baseUrl: `https://example.test${path}`, model: "m", stream });
        await assert.rejects(provider.chat(MESSAGES, []), /HTTP 403.*client_not_allowed.*\/provider <имя>/);
        assert.equal(stub.calls.length, 1);
        assert.equal(stub.calls[0].body.stream, stream);
      } finally {
        stub.restore();
      }
    }
  }
});

test("auto: прочие отказы в доступе сохраняют исходную причину без повтора", async () => {
  for (const status of [401, 403]) {
    const stub = stubRouter(() => new Response("permission denied", { status }));
    try {
      const provider = createAutoProvider({ baseUrl: "https://example.test/v1", model: "m" });
      await assert.rejects(provider.chat(MESSAGES, []), new RegExp(`HTTP ${status}.*permission denied$`));
      assert.equal(stub.calls.length, 1);
    } finally {
      stub.restore();
    }
  }
});

test("normalizeProtocol: легаси chat → chat-completions; неизвестное/пустое → auto", () => {
  assert.equal(normalizeProtocol("chat"), "chat-completions");
  assert.equal(normalizeProtocol("chat-completions"), "chat-completions");
  assert.equal(normalizeProtocol("chat_completions"), "chat-completions");
  assert.equal(normalizeProtocol("responses"), "responses");
  assert.equal(normalizeProtocol("RESPONSES"), "responses");
  assert.equal(normalizeProtocol("auto"), "auto");
  assert.equal(normalizeProtocol(undefined), "auto");
  assert.equal(normalizeProtocol(""), "auto");
  assert.equal(normalizeProtocol("мусор"), "auto");
});

test("isChatCompletionsDisabled: 400/404 + код или /v1/responses; прочее — false", () => {
  // Реальный текст ошибки api.xingchiapi.com (упакован в HTTP-строку openai.ts).
  assert.ok(
    isChatCompletionsDisabled(
      new Error(
        'HTTP 400 Bad Request от https://api.xingchiapi.com/v1/chat/completions: {"error":{"code":"chat_completions_disabled"}}',
      ),
    ),
  );
  assert.ok(isChatCompletionsDisabled(new Error("HTTP 404 Not Found от ...: use POST /v1/responses")));
  // Другая ошибка 400 — не сигнал переключения.
  assert.ok(
    !isChatCompletionsDisabled(new Error('HTTP 400 Bad Request от ...: {"error":{"message":"model not found"}}')),
  );
  // Не 400/404 — не сигнал.
  assert.ok(!isChatCompletionsDisabled(new Error("HTTP 500: chat_completions_disabled")));
  // Отмена — не сигнал.
  const abort = new Error("запрос прерван");
  abort.name = "AbortError";
  assert.ok(!isChatCompletionsDisabled(abort));
  assert.ok(!isChatCompletionsDisabled("строка"));
  assert.ok(!isChatCompletionsDisabled(null));
});
