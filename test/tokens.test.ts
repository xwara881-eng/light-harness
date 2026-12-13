import test from "node:test";
import assert from "node:assert/strict";
import {
  createTokenCounter,
  estimateTokens,
  heuristicCounter,
} from "../src/agent/tokens.ts";

test("estimateTokens: латиница ≈ 4 символа на токен", () => {
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("a".repeat(400)), 100);
});

test("estimateTokens: кириллица ≈ 2 символа на токен", () => {
  assert.equal(estimateTokens("привет"), 3); // 6 многобайтовых символов → ceil(6/2)
});

test("heuristicCounter считает без сети", async () => {
  const c = await heuristicCounter().count("hello");
  assert.equal(c, 2);
});

test("createTokenCounter: сервер недоступен — приблизительная оценка", async () => {
  const counter = await createTokenCounter(
    "http://127.0.0.1:1",
    undefined,
    500,
  );
  assert.equal(counter.kind, "heuristic");
  assert.ok((await counter.count("привет")) > 0);
});

test("createTokenCounter: серверный /tokenize используется и мемоизируется", async () => {
  const real = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (!u.endsWith("/tokenize"))
      return new Response("not found", { status: 404 });
    fetches++;
    const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string };
    // подменяем настоящий токенизатор упрощённой эвристикой: 1 токен на 2 символа
    return new Response(
      JSON.stringify({
        tokens: new Array(Math.ceil((body.content ?? "").length / 2)).fill(0),
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  try {
    const counter = await createTokenCounter(
      "http://127.0.0.1:9/v1",
      undefined,
      1000,
    );
    assert.equal(counter.kind, "server");
    // После создания: проба /tokenize + замер raw-содержимого шаблона.
    assert.equal(fetches, 2);
    const n1 = await counter.count("abcd"); // считаем заново
    assert.equal(n1, 2);
    assert.equal(fetches, 3);
    await counter.count("abcd");
    assert.equal(
      fetches,
      3,
      "повторный тот же текст не должен уходить на сервер",
    );
    await counter.count("другой");
    assert.equal(fetches, 4);
  } finally {
    globalThis.fetch = real;
  }
});

test("createTokenCounter: input_tokens даёт overhead реального запроса, Jinja не токенизируется", async () => {
  const real = globalThis.fetch;
  const tokenizeCalls: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.endsWith("/tokenize")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        content?: string;
      };
      tokenizeCalls.push(body.content ?? "");
      return jsonResponse({
        tokens: new Array(Math.ceil((body.content ?? "").length / 2)).fill(0),
      });
    }
    if (u.endsWith("/chat/completions/input_tokens")) {
      return jsonResponse({ input_tokens: 100 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const counter = await createTokenCounter(
      "http://127.0.0.1:9/v1",
      undefined,
      1000,
    );
    assert.equal(counter.kind, "server");
    // raw = «S\nU» + JSON инструментов, прогнанный через тот же /tokenize.
    const rawLen = ("S\nU" + JSON.stringify(toolsForProbe())).length;
    const expectedRaw = Math.ceil(rawLen / 2);
    assert.equal(counter.templateTokens, 100 - expectedRaw);
    // Исходник Jinja из /props не должен попадать в /tokenize.
    assert.ok(
      !tokenizeCalls.some((c) => c.includes("<jinja") || c.includes("{%")),
      "Jinja-шаблон не токенизируется",
    );
  } finally {
    globalThis.fetch = real;
  }
});

test("createTokenCounter: фолбэк apply-template + /tokenize", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.endsWith("/tokenize")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        content?: string;
      };
      return jsonResponse({
        tokens: new Array(Math.ceil((body.content ?? "").length / 2)).fill(0),
      });
    }
    if (u.endsWith("/chat/completions/input_tokens"))
      return new Response("no", { status: 404 });
    if (u.endsWith("/apply-template")) {
      // Рендер: 400 символов → 200 токенов по той же эвристике.
      return jsonResponse({ template: "r".repeat(400) });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const counter = await createTokenCounter(
      "http://127.0.0.1:9/v1",
      undefined,
      1000,
    );
    const rawLen = ("S\nU" + JSON.stringify(toolsForProbe())).length;
    const expectedRaw = Math.ceil(rawLen / 2);
    assert.equal(counter.templateTokens, 200 - expectedRaw);
  } finally {
    globalThis.fetch = real;
  }
});

test("createTokenCounter: нет API шаблона — templateTokens undefined (константка)", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).endsWith("/tokenize")) {
      return jsonResponse({ tokens: [0] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const counter = await createTokenCounter(
      "http://127.0.0.1:9/v1",
      undefined,
      1000,
    );
    assert.equal(counter.kind, "server");
    assert.equal(counter.templateTokens, undefined);
  } finally {
    globalThis.fetch = real;
  }
});

/** Тот же канонический набор инструментов, что использует tokens.ts. */
function toolsForProbe(): unknown[] {
  return [
    {
      type: "function",
      function: {
        name: "probe_tool",
        description: "d",
        parameters: { type: "object", properties: {} },
      },
    },
  ];
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}

test("heuristicCounter: templateTokens не определён", () => {
  assert.equal(heuristicCounter().templateTokens, undefined);
});
