import test from "node:test";
import assert from "node:assert/strict";
import { openedPages, researchCheck } from "../src/agent/research.ts";
import { createWebSearchTool, htmlToText, resolveWebSearchSettings, webSearchStatus } from "../src/tools/web.ts";
import type { WebDeps } from "../src/tools/web.ts";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

function makeTool(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  lookup: Array<{ address: string; family: number }> = PUBLIC,
  timeoutMs?: number,
) {
  const deps: WebDeps = {
    fetchImpl: handler as unknown as typeof fetch,
    lookupImpl: async () => lookup,
  };
  if (timeoutMs !== undefined) deps.timeoutMs = timeoutMs;
  return createWebSearchTool(deps);
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function ddgBlock(n: number, long = false): string {
  const snippet = long ? "длинная выдача ".repeat(60) : `Описание результата ${n}. Тест запроса.`;
  return `
<div class="result results_links">
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fres${n}&rut=x">Заголовок ${n}</a>
<a class="result__snippet" href="#">${snippet}</a>
</div>`;
}

const DDG_FIXTURE = Array.from({ length: 6 }, (_, i) => ddgBlock(i + 1)).join("\n");

test("Brave uses the documented JSON endpoint, puts the token in a header and keeps direct links", async () => {
  const key = "test-brave-token";
  const tool = createWebSearchTool({
    lookupImpl: async () => PUBLIC,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin + url.pathname, "https://api.search.brave.com/res/v1/web/search");
      assert.equal(url.searchParams.get("q"), "График музея site:example.com");
      assert.equal(url.searchParams.get("search_lang"), "ru");
      assert.equal(url.searchParams.get("country"), "ALL");
      assert.ok(!url.href.includes(key));
      assert.equal(new Headers(init?.headers).get("x-subscription-token"), key);
      return Response.json({ web: { results: [
        { title: "<strong>График</strong> музея", url: "https://example.com/museum?utm_source=example", description: `Время работы · ${key}` },
        { title: "Дубликат графика музея", url: "https://example.com/museum" },
        { title: "График музея с другого домена", url: "https://unrelated.example/museum" },
        { title: "График музея", url: "javascript:alert(1)" },
      ] } });
    },
  }, () => ({ provider: "auto", braveApiKey: key }));
  const out = await tool.execute({ query: "График музея site:example.com" }, { cwd: process.cwd() });
  assert.match(out, /^Brave Search API · 1 результатов/);
  assert.match(out, /https:\/\/example\.com\/museum/);
  assert.doesNotMatch(out, /utm_source|javascript|unrelated|test-brave-token|<strong>/);
});

test("Brave credentials stay isolated from redirects and direct page requests", async () => {
  const calls: string[] = [];
  const tool = createWebSearchTool({
    lookupImpl: async () => PUBLIC,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const key = new Headers(init?.headers).get("x-subscription-token");
      calls.push(url.hostname);
      if (url.hostname === "api.search.brave.com") {
        assert.equal(key, "test-brave-token");
        return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
      }
      assert.equal(key, null);
      return htmlResponse("<p>Публичная страница</p>");
    },
  }, () => ({ provider: "brave", braveApiKey: "test-brave-token" }));
  await assert.rejects(() => tool.execute({ query: "search query" }, { cwd: process.cwd() }), /Brave Search API.*редирект/);
  assert.deepEqual(calls, ["api.search.brave.com"]);
  assert.match(await tool.execute({ url: "https://example.com/" }, { cwd: process.cwd() }), /Публичная страница/);
  assert.deepEqual(calls, ["api.search.brave.com", "example.com"]);
});

test("Brave reports missing keys and API quota/auth errors without printing response details", async () => {
  const create = (status: number, braveApiKey?: string) => createWebSearchTool({
    lookupImpl: async () => PUBLIC,
    fetchImpl: async () => Response.json({ detail: "fake sensitive response" }, { status }),
  }, () => ({ provider: "brave", braveApiKey }));
  const execute = (tool: ReturnType<typeof create>) => tool.execute({ query: "source search" }, { cwd: process.cwd() });
  await assert.rejects(() => execute(create(200)), /BRAVE_SEARCH_API_KEY/);
  for (const status of [403, 429]) {
    await assert.rejects(() => execute(create(status, "test-brave-token")), (error: Error) =>
      error.message.includes(`HTTP ${status}`) && !error.message.includes("fake sensitive response"));
  }
});

test("auto uses Exa without a key and preserves a configured Brave key or provider override", () => {
  assert.match(webSearchStatus(resolveWebSearchSettings({})), /auto → Exa/);
  assert.match(webSearchStatus(resolveWebSearchSettings({ BRAVE_SEARCH_API_KEY: "test-brave-token" })), /auto → Brave Search API/);
  assert.match(webSearchStatus(resolveWebSearchSettings({ HARNESS_SEARCH_PROVIDER: "builtin", BRAVE_SEARCH_API_KEY: "test-brave-token" }, "brave")), /builtin → встроенный поиск/);
  assert.match(webSearchStatus(resolveWebSearchSettings({}, "brave")), /требуется BRAVE_SEARCH_API_KEY/);
  assert.match(webSearchStatus(resolveWebSearchSettings({ BRAVE_SEARCH_API_KEY: "test-brave-token" }, "exa")), /exa → Exa/);
});

test("auto calls hosted Exa without credentials and parses streamed search results", async () => {
  const data = {
    jsonrpc: "2.0", id: 1,
    result: { content: [{ type: "text", text: [
      "Title: Sputnik from NASA\nURL: https://example.com/sputnik\nPublished: N/A\nHighlights:\nSputnik launched in 1957.",
      "Title: Sputnik mission\nURL: https://example.net/mission\nPublished: N/A\nHighlights:\nFirst satellite.",
    ].join("\n\n---\n\n") }] },
  };
  const tool = createWebSearchTool({
    lookupImpl: async () => PUBLIC,
    fetchImpl: async (input, init) => {
      assert.equal(String(input), "https://mcp.exa.ai/mcp");
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), null);
      assert.equal(headers.get("x-subscription-token"), null);
      assert.equal(JSON.parse(String(init?.body)).params.name, "web_search_exa");
      assert.equal(JSON.parse(String(init?.body)).params.arguments.query, "Sputnik");
      return new Response(`: heartbeat\r\n\r\nevent: message\r\ndata: ${JSON.stringify(data)}\r\n\r\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  }, () => resolveWebSearchSettings({}));
  const out = await tool.execute({ query: "Sputnik" }, { cwd: process.cwd() });
  assert.match(out, /^Exa · 2 результатов/);
  assert.match(out, /https:\/\/example\.com\/sputnik[\s\S]*1957[\s\S]*https:\/\/example\.net\/mission/);
});

test("auto falls back after an Exa limit, while explicit Exa reports the limit", async () => {
  const hosts: string[] = [];
  const getTool = (provider: "auto" | "exa") => createWebSearchTool({
    lookupImpl: async () => PUBLIC,
    fetchImpl: async (input) => {
      const host = new URL(String(input)).hostname;
      hosts.push(host);
      return host === "mcp.exa.ai" ? new Response(null, { status: 429 }) : htmlResponse(DDG_FIXTURE);
    },
  }, () => ({ provider }));
  const out = await getTool("auto").execute({ query: "тест запроса" }, { cwd: process.cwd() });
  assert.match(out, /HTTP 429[\s\S]*резервный поиск[\s\S]*DuckDuckGo/);
  assert.deepEqual(hosts, ["mcp.exa.ai", "html.duckduckgo.com"]);
  await assert.rejects(() => getTool("exa").execute({ query: "тест запроса" }, { cwd: process.cwd() }), /HTTP 429/);
  assert.deepEqual(hosts, ["mcp.exa.ai", "html.duckduckgo.com", "mcp.exa.ai"]);
});

test("поиск: до 5 результатов — заголовок, URL, описание", async () => {
  const tool = makeTool(async () => htmlResponse(DDG_FIXTURE));
  const out = await tool.execute({ query: "тест запроса" }, { cwd: process.cwd() });
  assert.ok(out.includes("1. Заголовок 1"), out);
  assert.ok(out.includes("https://example.com/res1"), "URL раскодирован из uddg");
  assert.ok(out.includes("Описание результата 1."));
  assert.ok(out.includes("5. Заголовок 5"));
  assert.ok(!out.includes("Заголовок 6"), "шесть результатов обрезаны до пяти");
});

test("поиск: общий результат не длиннее 4000 символов", async () => {
  const fixture = Array.from({ length: 5 }, (_, i) => ddgBlock(i + 1, true)).join("\n");
  const tool = makeTool(async () => htmlResponse(fixture));
  const out = await tool.execute({ query: "длинная выдача" }, { cwd: process.cwd() });
  assert.ok(out.length <= 4000, `результат ${out.length} символов`);
});

test("поиск: пустая выдача на html — фолбэк на lite", async () => {
  const tool = makeTool(async (url) => {
    if (url.includes("html.duckduckgo.com")) return htmlResponse("<html>пусто</html>");
    return htmlResponse(
      `<table><tr><td><a rel="nofollow" href="https://example.com/lite">Лайт-результат</a></td></tr>
       <tr><td class="result-snippet">сниппет из lite: что-нибудь</td></tr></table>`,
    );
  });
  const out = await tool.execute({ query: "что-нибудь" }, { cwd: process.cwd() });
  assert.ok(out.includes("Лайт-результат"));
  assert.ok(out.includes("сниппет из lite"));
});

test("поиск: источник недоступен — понятная ошибка, без выдуманных результатов", async () => {
  const tool = makeTool(async () => {
    throw new Error("ECONNREFUSED");
  });
  await assert.rejects(
    () => tool.execute({ query: "тест" }, { cwd: process.cwd() }),
    /сетевая ошибка/,
  );
});

test("поиск: обе выдачи пустые — честная ошибка", async () => {
  const tool = makeTool(async () => htmlResponse("<html>ничего нет</html>"));
  await assert.rejects(
    () => tool.execute({ query: "тест" }, { cwd: process.cwd() }),
    /поиск недоступен|не вернул результатов/,
  );
});

test("поиск: HTTP-ошибка источника — понятная ошибка", async () => {
  const tool = makeTool(async () => htmlResponse("<html>block</html>", 403));
  await assert.rejects(() => tool.execute({ query: "тест" }, { cwd: process.cwd() }), /поиск недоступен/);
});

test("поиск отбрасывает CAPTCHA и нерелевантные карточки Bing, раскрывает ссылки и убирает дубли", async () => {
  const card = (title: string, url: string) => {
    const target = `a1${Buffer.from(url).toString("base64url")}`;
    return `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?x=1&amp;u=${target}">${title}</a></h2></li>`;
  };
  const tool = makeTool((url) => url.includes("duckduckgo.com")
    ? htmlResponse('<form id="challenge-form">Check browser</form>', 202)
    : htmlResponse([
      card("BESTSECRET — premium clothing", "https://example.com/shopping"),
      card("Dense LLM benchmarks", "https://example.com/benchmarks?utm_source=bing"),
      card("Dense LLM benchmarks", "https://example.com/benchmarks"),
    ].join("")));
  const out = await tool.execute({ source: "web", query: "best dense LLM under 14B" }, { cwd: process.cwd() });
  assert.match(out, /Bing · 1 результатов/);
  assert.match(out, /https:\/\/example\.com\/benchmarks\n?$/);
  assert.doesNotMatch(out, /clothing|bing\.com\/ck|utm_source/);
});

test("нерелевантная выдача Bing считается сбоем, а не успешным поиском", async () => {
  const tool = makeTool((url) => url.includes("bing.com")
    ? htmlResponse('<li class="b_algo"><h2><a href="https://example.com/shopping">Premium clothing</a></h2></li>')
    : htmlResponse('<form id="challenge-form">Check browser</form>', 202));
  await assert.rejects(() => tool.execute({ query: "dense LLM site:example.com" }, { cwd: process.cwd() }),
    /проверка браузера.*выдача не соответствует запросу/);
});

test("поиск конкретной модели отбрасывает общую витрину бренда без артикула", async () => {
  const tool = makeTool((url) => url.includes("bing.com")
    ? htmlResponse([
      '<li class="b_algo"><h2><a href="https://shop.example.com/">Brand Ryzen</a></h2></li>',
      '<li class="b_algo"><h2><a href="https://www.example.com/ryzen/9800x3d">Ryzen 7 9800X3D</a></h2></li>',
    ].join("")) : htmlResponse('<form id="challenge-form">Check browser</form>', 202));
  const out = await tool.execute({ query: "Ryzen 7 9800X3D site:example.com" }, { cwd: process.cwd() });
  assert.match(out, /https:\/\/www\.example\.com\/ryzen\/9800x3d/);
  assert.doesNotMatch(out, /shop\.example\.com/);
});

test("справочная статья не подставляется вместо текущих часов работы", async () => {
  const tool = makeTool((url) => {
    assert.doesNotMatch(url, /wikipedia\.org/);
    return htmlResponse("<html>Нет результатов</html>");
  });
  await assert.rejects(() => tool.execute({ query: "Третьяковская галерея часы работы" }, { cwd: process.cwd() }),
    (error: Error) => /не вернул релевантных/.test(error.message) && !/AssertionError|wikipedia\.org/.test(error.message));
});

test("каталог проверяет реальный размер и исключает известные MoE", async () => {
  const tool = makeTool((url) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.hostname, "huggingface.co");
    assert.equal(endpoint.searchParams.get("num_parameters"), "min:0,max:14000000000");
    return Response.json([
      { id: "lab/Nominal-14B", safetensors: { total: 14_700_000_000 } },
      { id: "lab/Unknown-12B" },
      { id: "lab/Mixture-10B", safetensors: { total: 10_000_000_000 }, tags: ["moe"] },
      { id: "lab/Dense-13B-NVFP4", safetensors: { total: 13_850_000_000 } },
      { id: "other/Dense-13B-MLX-4bit", safetensors: { total: 13_000_000_000 } },
      { id: "lab/Dense-13B", safetensors: { total: 13_850_000_000 }, config: { architectures: ["DemoForCausalLM"] } },
    ]);
  });
  const out = await tool.execute({ source: "models", max_parameters_b: 14, dense_only: true }, { cwd: process.cwd() });
  assert.match(out, /https:\/\/huggingface.co\/lab\/Dense-13B/);
  assert.match(out, /13\.850B/);
  assert.doesNotMatch(out, /Nominal|Unknown|Mixture|NVFP4|MLX|2 результатов/);
  for (const query of ["best dense LLM under 14 billion parameters", "найди лучшую dense модель до 14b"]) {
    const auto = await tool.execute({ query }, { cwd: process.cwd() });
    assert.equal(auto, out);
  }
  const genericName = await tool.execute({ source: "models", query: "best dense LLM under 14 billion parameters 2025",
    max_parameters_b: 14, dense_only: true }, { cwd: process.cwd() });
  assert.equal(genericName, out);
});

test("точное имя в каталоге ставит модель выше похожих квантованных сборок", async () => {
  const tool = makeTool((url) => {
    assert.equal(new URL(url).searchParams.get("search"), "Sample-14B-Instruct");
    return Response.json([
      { id: "other/Sample-14B-Instruct-GGUF", downloads: 50_000 },
      { id: "lab/Sample-14B-Instruct", downloads: 1, safetensors: { total: 14_700_000_000 } },
    ]);
  });
  const out = await tool.execute({ source: "models", query: "Sample-14B-Instruct model card Hugging Face" }, { cwd: process.cwd() });
  assert.match(out, /1\. lab\/Sample-14B-Instruct/);
  assert.match(out, /14\.700B/);
});

test("свежий подбор отдаёт приоритет новым карточкам даже при сбое одной выдачи", async () => {
  const sorts = new Set<string>();
  const tool = makeTool((url) => {
    const params = new URL(url).searchParams;
    const sort = params.get("sort")!;
    sorts.add(sort);
    if (params.get("pipeline_tag") === "image-text-to-text") return new Response(null, { status: 503 });
    if (sort === "createdAt") {
      assert.equal(params.get("direction"), "-1");
      return Response.json([
        { id: "new/Just-Released", createdAt: "2026-12-13", downloads: 1, safetensors: { total: 9e9 } },
        { id: "new/Future", createdAt: "2026-12-15", downloads: 15_000, safetensors: { total: 9e9 } },
        { id: "new/Unknown", downloads: 15_000, safetensors: { total: 9e9 } },
      ]);
    }
    return Response.json(sort === "trendingScore" ? [
      { id: "lab/Recent-Dense-9B", createdAt: "2026-12-01T00:00:00Z", downloads: 1000, safetensors: { total: 9e9 } },
    ] : [
      { id: "lab/Popular", createdAt: "2026-07-01", downloads: 10_000_000, safetensors: { total: 12e9 } },
      { id: "lab/Old-Popular-8B", createdAt: "2025-05-01T00:00:00Z", downloads: 10_000_000, safetensors: { total: 8e9 } },
    ]);
  });
  const out = await tool.execute({ source: "models", max_parameters_b: 14 }, {
    cwd: process.cwd(), searchFreshness: { today: "2026-12-14", since: "2026-06-17" },
  });
  assert.deepEqual([...sorts].sort(), ["createdAt", "downloads", "trendingScore"]);
  assert.match(out, /с 2026-06-17 по 2026-12-14[\s\S]*Recent-Dense-9B[\s\S]*Just-Released[\s\S]*lab\/Popular/);
  assert.doesNotMatch(out, /Old-Popular|Future|Unknown/);
  const newer = await tool.execute({ source: "models", max_parameters_b: 14 }, {
    cwd: process.cwd(), searchFreshness: { today: "2026-12-14", since: "2026-06-17", newestFirst: true },
  });
  assert.match(newer, /1\. new\/Just-Released[\s\S]*2\. lab\/Recent-Dense-9B/);
});

test("встроенный поиск передаёт период обоим вариантам DuckDuckGo", async () => {
  const requests: URL[] = [];
  const tool = makeTool((url) => {
    requests.push(new URL(url));
    if (requests.length === 1) return htmlResponse("");
    return htmlResponse('<a rel="nofollow" href="https://example.com/release">Node.js release</a>');
  });
  const out = await tool.execute({ query: "Node.js release" }, {
    cwd: process.cwd(), searchFreshness: { today: "2026-12-14", since: "2026-09-15" },
  });
  assert.deepEqual(requests.map((url) => url.searchParams.get("df")), ["2026-09-15..2026-12-14", "2026-09-15..2026-12-14"]);
  assert.match(out, /Дата страницы неизвестна/);
});

test("Exa получает период актуальности и отбрасывает подтверждённо старую выдачу", async () => {
  const tool = createWebSearchTool({
    lookupImpl: async () => PUBLIC,
    fetchImpl: async (_url, init) => {
      assert.match(JSON.parse(String(init?.body)).params.arguments.objective, /2026-12-14[\s\S]*2026-09-15/);
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: [
        "Title: Node.js releases archive\nURL: https://example.com/old\nPublished: 2025-01-01T00:00:00Z\nHighlights:\nNode.js releases.",
        "Title: Current Node.js release\nURL: https://example.com/current\nPublished: 2026-12-01\nHighlights:\nNode.js release.",
      ].join("\n\n---\n\n") }] } });
    },
  }, () => ({ provider: "exa" }));
  const result = await tool.execute({ query: "Node.js release" }, {
    cwd: process.cwd(), searchFreshness: { today: "2026-12-14", since: "2026-09-15" },
  });
  assert.match(result, /https:\/\/example\.com\/current[\s\S]*2026-12-01/);
  assert.doesNotMatch(result, /https:\/\/example\.com\/old/);
});

test("SSRF: IP-литерал из приватного диапазона запрещён", async () => {
  let fetched = false;
  const tool = makeTool(async () => {
    fetched = true;
    return htmlResponse("x");
  });
  await assert.rejects(
    () => tool.execute({ url: "http://127.0.0.1:8080/secret" }, { cwd: process.cwd() }),
    /приватным адресам|локальным адресам/,
  );
  await assert.rejects(
    () => tool.execute({ url: "http://192.168.1.1/" }, { cwd: process.cwd() }),
    /приватным адресам/,
  );
  await assert.rejects(
    () => tool.execute({ url: "http://[::1]/" }, { cwd: process.cwd() }),
    /приватным адресам/,
  );
  assert.equal(fetched, false, "запрос к приватному адресу не должен уйти");
});

test("SSRF: localhost и DNS с приватным адресом запрещены", async () => {
  const toolLocal = makeTool(async () => htmlResponse("x"));
  await assert.rejects(
    () => toolLocal.execute({ url: "http://localhost/admin" }, { cwd: process.cwd() }),
    /локальным адресам/,
  );
  const toolDns = makeTool(async () => htmlResponse("x"), [{ address: "10.0.0.5", family: 4 }]);
  await assert.rejects(
    () => toolDns.execute({ url: "https://внутренний.корпоративный.дом/" }, { cwd: process.cwd() }),
    /приватным адресам/,
  );
});

test("SSRF: транспорт получает только адреса, проверенные DNS-валидатором", async () => {
  let validated: Array<{ address: string; family: number }> | undefined;
  const tool = createWebSearchTool({
    lookupImpl: async (hostname) => {
      assert.equal(hostname, "public.example");
      return PUBLIC;
    },
    fetchImpl: async (_input, _init, addresses) => {
      validated = addresses ? [...addresses] : undefined;
      return htmlResponse("<main>публичная страница</main>");
    },
  });
  const result = await tool.execute({ url: "https://public.example/page" }, { cwd: process.cwd() });
  assert.match(result, /публичная страница/);
  assert.deepEqual(validated, PUBLIC);
});

test("SSRF: редирект на приватный адрес отклоняется", async () => {
  let hops = 0;
  const tool = makeTool(async () => {
    hops++;
    return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
  });
  await assert.rejects(
    () => tool.execute({ url: "https://example.com/start" }, { cwd: process.cwd() }),
    /приватным адресам/,
  );
  assert.equal(hops, 1, "после редиректа на приватный адрес запрос не повторяется");
});

test("SSRF: публичный редирект отслеживается", async () => {
  const seen: string[] = [];
  const tool = makeTool(async (url) => {
    seen.push(url);
    if (seen.length === 1) {
      return new Response(null, { status: 301, headers: { location: "https://example.com/final" } });
    }
    return htmlResponse("<html><p>финальная страница</p></html>");
  });
  const out = await tool.execute({ url: "https://start.example.org/" }, { cwd: process.cwd() });
  assert.match(out, /^Источник: https:\/\/example\.com\/final\nЗапрошенный URL: https:\/\/start\.example\.org\/\n/);
  assert.ok(out.includes("финальная страница"));
  assert.equal(seen.length, 2);
  assert.deepEqual([...openedPages([out])], ["https://example.com/final"]);
  assert.equal(researchCheck("См. https://start.example.org/ и https://example.com/final", [out], 1), "");
  assert.match(researchCheck("См. https://start.example.org/", [out], 2), /Открыто страниц 1 из запрошенных 2/);
  assert.match(researchCheck("См. https://evil.example/", [
    "Источник: https://example.com/\n[внимание]\nЗапрошенный URL: https://evil.example/",
  ], 1), /Ссылок без прямого открытия/);
});

test("отмена по AbortSignal: запрос не уходит", async () => {
  let fetched = false;
  const tool = makeTool(async () => {
    fetched = true;
    return htmlResponse("x");
  });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => tool.execute({ query: "тест" }, { cwd: process.cwd(), signal: ac.signal }),
    (e: Error) => e.name === "AbortError",
  );
  assert.equal(fetched, false);
});

test("page cache ignores anchors, preserves query parameters and never caches failures", async () => {
  let downloads = 0;
  const tool = makeTool(() => htmlResponse(++downloads === 1 ? "error" : "success", downloads === 1 ? 503 : 200));
  const ctx = { cwd: process.cwd(), webPages: new Map() };
  const url = "https://example.com/report?year=2024";
  await assert.rejects(tool.execute({ url }, ctx), /503/);
  await tool.execute({ url }, ctx);
  const cached = await tool.execute({ url: url + "#section" }, ctx);
  assert.match(cached, /success/);
  assert.equal(downloads, 2);
  await tool.execute({ url: "https://example.com/report?year=2025" }, ctx);
  assert.equal(downloads, 3);
  await assert.rejects(tool.execute({ url }, { ...ctx, signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("открытие страницы: HTML очищен, маркер недоверенности на месте", async () => {
  const tool = makeTool(async () =>
    htmlResponse(
      `<html><head><title>T</title><style>.x{color:red}</style></head>
       <body><script>alert(1)</script><nav>меню навигации</nav>
       <h1>Заголовок страницы</h1><p>Текст страницы.</p><footer>подвал</footer></body></html>`,
    ),
  );
  const out = await tool.execute({ url: "https://example.com/page" }, { cwd: process.cwd() });
  assert.ok(out.includes("Заголовок страницы"));
  assert.ok(out.includes("Текст страницы."));
  assert.ok(!out.includes("alert(1)"), "скрипт вырезан");
  assert.ok(!out.includes("меню навигации"), "навигация вырезана");
  assert.ok(!out.includes("подвал"), "футер вырезан");
  assert.ok(out.includes("недоверенное содержимое"), "маркер недоверенности");
});

test("карточка Hugging Face читается из README и цитируется по исходному URL", async () => {
  const url = "https://huggingface.co/Lab/Model";
  const tool = makeTool((requested) => {
    assert.equal(requested, `${url}/raw/main/README.md`);
    return new Response("# Model\n\nArchitecture: Dense causal model\nParameters: 13.85B.\n\n## Training", {
      headers: { "content-type": "text/plain" },
    });
  });
  const out = await tool.execute({ url, focus: "architecture parameters" }, { cwd: process.cwd() });
  assert.ok(out.startsWith(`Источник: ${url}\n`));
  assert.match(out, /Parameters: 13\.85B/);
  assert.doesNotMatch(out, /raw\/main/);
});

test("focus находит нужное поле даже в однострочном JSON с большим хвостом", async () => {
  const tool = makeTool(() => Response.json({ filler: "x".repeat(8_000), separator: 0, published_at: "2025-05-06T00:00:00Z" }));
  const out = await tool.execute({ url: "https://example.com/release.json", focus: "published_at" }, { cwd: process.cwd() });
  assert.match(out, /"published_at": "2025-05-06T00:00:00Z"/);
  assert.doesNotMatch(out, /x{100}/);
});

test("focus захватывает расписание под заголовком и убирает скрипт, оборванный лимитом", async () => {
  const tool = makeTool(() => htmlResponse(
    "<h2>Адрес и часы работы</h2><div>Москва, Лаврушинский переулок</div><div>Метро</div>" +
    "<div>Телефон</div><p>ВТ–ВС: 10:00–21:00</p><script>window.__NUXT__ = часы работы",
  ));
  const out = await tool.execute({ url: "https://example.com/museum", focus: "часы работы" }, { cwd: process.cwd() });
  assert.match(out, /10:00–21:00/);
  assert.doesNotMatch(out, /__NUXT__/);
});

test("focus ставит точную версию выше повторяющихся полей JSON", async () => {
  const records = Array.from({ length: 100 }, (_, i) => ({ version: `v25.0.${i}`, lts: false }));
  records.push({ version: "v24.24.0", lts: true });
  const tool = makeTool(() => Response.json(records));
  const out = await tool.execute({ url: "https://example.com/releases.json", focus: "v24.24.0 lts" }, { cwd: process.cwd() });
  assert.match(out, /"version": "v24\.24\.0"[\s\S]*"lts": true/);
  assert.doesNotMatch(out, /v25\.0\.0/);
});

test("открытие страницы: результат ≤ 4000 символов даже на огромной странице", async () => {
  const huge = "<html><body><p>" + "абракадабра ".repeat(200_000) + "</p></body></html>";
  const tool = makeTool(async () => htmlResponse(huge));
  const out = await tool.execute({ url: "https://example.com/huge" }, { cwd: process.cwd() });
  assert.ok(out.length <= 4000, `результат ${out.length} символов`);
});

test("нужен query или url", async () => {
  const tool = makeTool(async () => htmlResponse("x"));
  await assert.rejects(() => tool.execute({}, { cwd: process.cwd() }), /query или url/);
});

test("web: таймаут действует и во время чтения тела ответа", async () => {
  // Ответ «приходит», но тело никогда не завершается — старый код отпустил
  // таймер после fetch и висел вечно; новый таймаут накрывает и чтение тела.
  const tool = makeTool(
    async (_url, init) => {
      const stream = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener(
            "abort",
            () => controller.error(new Error("aborted")),
            { once: true },
          );
        },
      });
      return new Response(stream, { headers: { "content-type": "text/html" } });
    },
    PUBLIC,
    50,
  );
  await assert.rejects(
    () => tool.execute({ url: "https://example.com/slow" }, { cwd: process.cwd() }),
    /превышен таймаут/,
  );
});

test("web: отмена сигнала во время чтения тела — AbortError", async () => {
  const tool = makeTool(async (_url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener(
          "abort",
          () => controller.error(new Error("aborted")),
          { once: true },
        );
      },
    });
    return new Response(stream, { headers: { "content-type": "text/html" } });
  });
  const ac = new AbortController();
  const promise = tool.execute({ url: "https://example.com/slow" }, { cwd: process.cwd(), signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(() => promise, (e: Error) => e.name === "AbortError");
});

test("web: лимит тела — без нулевого мусора, результат в пределах 4000 символов", async () => {
  // Тело больше лимита 1.5 МБ: readCapped должен обрезать ровно по лимиту,
  // без zero-заполнения хвоста (старый баг: total учитывал сверхлимый чанк).
  const body = "x".repeat(2_000_000);
  const tool = makeTool(async () => htmlResponse(`<html><body>${body}</body></html>`));
  const out = await tool.execute({ url: "https://example.com/big" }, { cwd: process.cwd() });
  assert.ok(out.length <= 4000, `результат ${out.length} символов`);
  assert.ok(!out.includes("\u0000"), "нулевое заполнение отсутствует");
});

test("SSRF: дополнительные приватные диапазоны IPv4/IPv6", async () => {
  let fetched = false;
  const tool = makeTool(async () => {
    fetched = true;
    return htmlResponse("x");
  });
  for (const url of [
    "http://10.1.2.3/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://[fd00::1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[fe80::1]/",
  ]) {
    await assert.rejects(() => tool.execute({ url }, { cwd: process.cwd() }), /приватным адресам/, url);
  }
  assert.equal(fetched, false);
});

test("htmlToText: теги и сущности", () => {
  const text = htmlToText("<p>a&nbsp;&amp;&lt;b&gt;</p><p>вторая</p>");
  assert.ok(text.includes("a &<b>"));
  assert.ok(text.includes("вторая"));
});

test("SSRF rejects noncanonical mapped loopback and non-unicast IPv6", async () => {
  for (const address of ["0:0:0:0:0:ffff:7f00:1", "0:0:0:0:0:0:0:1", "ff02::1", "::127.0.0.1", "fe80::a"]) {
    let called=false;
    const tool=createWebSearchTool({lookupImpl:async()=>[{address,family:6}],fetchImpl:async()=>{called=true;return new Response("bad");}});
    await assert.rejects(tool.execute({url:"http://ipv6-fixture.invalid/"},{cwd:process.cwd()}),/приватным адресам/,address);
    assert.equal(called,false);
  }
});
