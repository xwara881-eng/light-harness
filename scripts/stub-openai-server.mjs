// Стаб OpenAI-совместимый сервер для «сухой» проверки scripts/live.ts:
// скриптованные SSE-ответы (tool-calls и текст), usage, /v1/models.
// НЕ является живым тестом модели: используеться только для проверки механики
// харнесса (сценарии, метрики, отчёт) без GPU и без загрузки моделей.
// Запуск: node scripts/stub-openai-server.mjs [port]
import http from "node:http";

const PORT = Number(process.argv[2] ?? 18081);

// Порядок ответов совпадает с порядком сценариев в live-test.ts:
// S1 write→read→текст, S2 edit→текст, S3 shell→текст, S4 web→текст,
// S5 read big1→read big2→текст.
const REQUESTS = [
  {
    tool: {
      id: "s1",
      name: "write_file",
      args: { path: "notes.txt", content: "привет из живого теста" },
    },
  },
  { tool: { id: "s2", name: "read_file", args: { path: "notes.txt" } } },
  { text: "Файл создан и прочитан." },
  {
    tool: {
      id: "s3",
      name: "edit_file",
      args: { path: "notes.txt", old_text: "привет", new_text: "пока" },
    },
  },
  { text: "Заменил привет на пока." },
  { tool: { id: "s4", name: "run_shell", args: { command: "echo live-ok" } } },
  { text: "Команда выполнена." },
  { tool: { id: "s5", name: "web_search", args: { query: "llama.cpp" } } },
  { text: "Поиск выполнен." },
  { tool: { id: "s6", name: "read_file", args: { path: "big1.txt" } } },
  { tool: { id: "s7", name: "read_file", args: { path: "big2.txt" } } },
  { text: "big-one-marker в big1.txt, big-two-marker в big2.txt." },
];
let n = 0;

function chunksFor(spec) {
  const out = [];
  if (spec.tool) {
    const argsStr = JSON.stringify(spec.tool.args);
    const half = Math.ceil(argsStr.length / 2);
    out.push({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: spec.tool.id,
                function: {
                  name: spec.tool.name,
                  arguments: argsStr.slice(0, half),
                },
              },
            ],
          },
        },
      ],
    });
    out.push({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: argsStr.slice(half) } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
  } else {
    const half = Math.ceil(spec.text.length / 2);
    out.push({ choices: [{ delta: { content: spec.text.slice(0, half) } }] });
    out.push({
      choices: [
        { delta: { content: spec.text.slice(half) }, finish_reason: "stop" },
      ],
    });
  }
  out.push({
    choices: [],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
  return out;
}

const server = http.createServer((req, res) => {
  const url = req.url ?? "";
  if (req.method === "GET" && url.endsWith("/v1/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "stub-model" }] }));
    return;
  }
  if (req.method === "POST" && url.endsWith("/v1/chat/completions")) {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const spec = REQUESTS[Math.min(n++, REQUESTS.length - 1)];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of chunksFor(spec))
        res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, "127.0.0.1", () =>
  console.log(`stub openai server on ${PORT}`),
);
