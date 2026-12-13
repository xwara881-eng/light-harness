import test from "node:test";
import assert from "node:assert/strict";
import {
  createWebSearchTool,
  htmlToText,
  parseBingHtml,
} from "../src/tools/web.ts";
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
  const snippet = long
    ? "длинное описание ".repeat(60)
    : `Описание результата ${n}.`;
  return `
<div class="result results_links">
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fres${n}&rut=x">Заголовок ${n}</a>
<a class="result__snippet" href="#">${snippet}</a>
</div>`;
}

const DDG_FIXTURE = Array.from({ length: 6 }, (_, i) => ddgBlock(i + 1)).join(
  "\n",
);

test("поиск: до 5 результатов — заголовок, URL, описание", async () => {
  const tool = makeTool(async () => htmlResponse(DDG_FIXTURE));
  const out = await tool.execute(
    { query: "тест запроса" },
    { cwd: process.cwd() },
  );
  assert.ok(out.includes("1. Заголовок 1"), out);
  assert.ok(
    out.includes("https://example.com/res1"),
    "URL раскодирован из uddg",
  );
  assert.ok(out.includes("Описание результата 1."));
  assert.ok(out.includes("5. Заголовок 5"));
  assert.ok(!out.includes("Заголовок 6"), "шесть результатов обрезаны до пяти");
});

test("поиск: общий результат не длиннее 4000 символов", async () => {
  const fixture = Array.from({ length: 5 }, (_, i) =>
    ddgBlock(i + 1, true),
  ).join("\n");
  const tool = makeTool(async () => htmlResponse(fixture));
  const out = await tool.execute(
    { query: "длинная выдача" },
    { cwd: process.cwd() },
  );
  assert.ok(out.length <= 4000, `результат ${out.length} символов`);
});

test("поиск: пустая выдача на html — фолбэк на lite", async () => {
  const tool = makeTool(async (url) => {
    if (url.includes("html.duckduckgo.com"))
      return htmlResponse("<html>пусто</html>");
    return htmlResponse(
      `<table><tr><td><a rel="nofollow" href="https://example.com/lite">Лайт-результат</a></td></tr>
       <tr><td class="result-snippet">сниппет из lite</td></tr></table>`,
    );
  });
  const out = await tool.execute(
    { query: "что-нибудь" },
    { cwd: process.cwd() },
  );
  assert.ok(out.includes("Лайт-результат"));
  assert.ok(out.includes("сниппет из lite"));
});

test("поиск: приватный DNS-ответ DuckDuckGo пропускается, поиск продолжается через Bing", async () => {
  const requested: string[] = [];
  const tool = createWebSearchTool({
    lookupImpl: async (hostname) =>
      hostname.endsWith("duckduckgo.com")
        ? [{ address: "10.0.0.5", family: 4 }]
        : PUBLIC,
    fetchImpl: async (url) => {
      requested.push(String(url));
      return htmlResponse(
        `<ol><li class="b_algo"><h2><a href="https://example.com/bing">Результат Bing</a></h2><div class="b_caption"><p>Описание из Bing</p></div></li></ol>`,
      );
    },
  });
  const out = await tool.execute(
    { query: "проверка поиска" },
    { cwd: process.cwd() },
  );
  assert.ok(out.includes("Результат Bing"), out);
  assert.ok(out.includes("Описание из Bing"), out);
  assert.equal(requested.length, 1);
  assert.ok(requested[0]?.startsWith("https://www.bing.com/search?"));
});

test("парсер Bing: извлекает только HTTP(S) органические результаты", () => {
  const results = parseBingHtml(
    `<li class="b_algo"><h2><a href="https://example.com/page">Заголовок</a></h2><div class="b_caption"><p>Краткое описание</p></div></li>
     <li class="b_algo"><h2><a href="javascript:alert(1)">Небезопасная ссылка</a></h2></li>`,
  );
  assert.deepEqual(results, [
    {
      title: "Заголовок",
      url: "https://example.com/page",
      snippet: "Краткое описание",
    },
  ]);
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
  await assert.rejects(
    () => tool.execute({ query: "тест" }, { cwd: process.cwd() }),
    /поиск недоступен/,
  );
});

test("SSRF: IP-литерал из приватного диапазона запрещён", async () => {
  let fetched = false;
  const tool = makeTool(async () => {
    fetched = true;
    return htmlResponse("x");
  });
  await assert.rejects(
    () =>
      tool.execute(
        { url: "http://127.0.0.1:8080/secret" },
        { cwd: process.cwd() },
      ),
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
    () =>
      toolLocal.execute(
        { url: "http://localhost/admin" },
        { cwd: process.cwd() },
      ),
    /локальным адресам/,
  );
  const toolDns = makeTool(
    async () => htmlResponse("x"),
    [{ address: "10.0.0.5", family: 4 }],
  );
  await assert.rejects(
    () =>
      toolDns.execute(
        { url: "https://внутренний.корпоративный.дом/" },
        { cwd: process.cwd() },
      ),
    /приватным адресам/,
  );
});

test("SSRF: редирект на приватный адрес отклоняется", async () => {
  let hops = 0;
  const tool = makeTool(async () => {
    hops++;
    return new Response(null, {
      status: 302,
      headers: { location: "http://169.254.169.254/latest/meta-data/" },
    });
  });
  await assert.rejects(
    () =>
      tool.execute(
        { url: "https://example.com/start" },
        { cwd: process.cwd() },
      ),
    /приватным адресам/,
  );
  assert.equal(
    hops,
    1,
    "после редиректа на приватный адрес запрос не повторяется",
  );
});

test("SSRF: публичный редирект отслеживается", async () => {
  const seen: string[] = [];
  const tool = makeTool(async (url) => {
    seen.push(url);
    if (seen.length === 1) {
      return new Response(null, {
        status: 301,
        headers: { location: "https://example.com/final" },
      });
    }
    return htmlResponse("<html><p>финальная страница</p></html>");
  });
  const out = await tool.execute(
    { url: "https://start.example.org/" },
    { cwd: process.cwd() },
  );
  assert.ok(out.includes("финальная страница"));
  assert.equal(seen.length, 2);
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
    () =>
      tool.execute(
        { query: "тест" },
        { cwd: process.cwd(), signal: ac.signal },
      ),
    (e: Error) => e.name === "AbortError",
  );
  assert.equal(fetched, false);
});

test("открытие страницы: HTML очищен, маркер недоверенности на месте", async () => {
  const tool = makeTool(async () =>
    htmlResponse(
      `<html><head><title>T</title><style>.x{color:red}</style></head>
       <body><script>alert(1)</script><nav>меню навигации</nav>
       <h1>Заголовок страницы</h1><p>Текст страницы.</p><footer>подвал</footer></body></html>`,
    ),
  );
  const out = await tool.execute(
    { url: "https://example.com/page" },
    { cwd: process.cwd() },
  );
  assert.ok(out.includes("Заголовок страницы"));
  assert.ok(out.includes("Текст страницы."));
  assert.ok(!out.includes("alert(1)"), "скрипт вырезан");
  assert.ok(!out.includes("меню навигации"), "навигация вырезана");
  assert.ok(!out.includes("подвал"), "футер вырезан");
  assert.ok(out.includes("недоверенное содержимое"), "маркер недоверенности");
});

test("открытие страницы: результат ≤ 4000 символов даже на огромной странице", async () => {
  const huge =
    "<html><body><p>" + "абракадабра ".repeat(200_000) + "</p></body></html>";
  const tool = makeTool(async () => htmlResponse(huge));
  const out = await tool.execute(
    { url: "https://example.com/huge" },
    { cwd: process.cwd() },
  );
  assert.ok(out.length <= 4000, `результат ${out.length} символов`);
});

test("нужен query или url", async () => {
  const tool = makeTool(async () => htmlResponse("x"));
  await assert.rejects(
    () => tool.execute({}, { cwd: process.cwd() }),
    /query или url/,
  );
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
    () =>
      tool.execute({ url: "https://example.com/slow" }, { cwd: process.cwd() }),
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
  const promise = tool.execute(
    { url: "https://example.com/slow" },
    { cwd: process.cwd(), signal: ac.signal },
  );
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(
    () => promise,
    (e: Error) => e.name === "AbortError",
  );
});

test("web: лимит тела — без нулевого мусора, результат в пределах 4000 символов", async () => {
  // Тело больше лимита 1.5 МБ: readCapped должен обрезать ровно по лимиту,
  // без zero-заполнения хвоста (старый баг: total учитывал сверхлимый чанк).
  const body = "x".repeat(2_000_000);
  const tool = makeTool(async () =>
    htmlResponse(`<html><body>${body}</body></html>`),
  );
  const out = await tool.execute(
    { url: "https://example.com/big" },
    { cwd: process.cwd() },
  );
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
    await assert.rejects(
      () => tool.execute({ url }, { cwd: process.cwd() }),
      /приватным адресам/,
      url,
    );
  }
  assert.equal(fetched, false);
});

test("htmlToText: теги и сущности", () => {
  const text = htmlToText("<p>a&nbsp;&amp;&lt;b&gt;</p><p>вторая</p>");
  assert.ok(text.includes("a &<b>"));
  assert.ok(text.includes("вторая"));
});
