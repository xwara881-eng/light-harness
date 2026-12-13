// Стаб OpenAI-совместимый сервер для «сухой» проверки scripts/live.ts:
// скриптованные SSE-ответы (tool-calls и текст), usage, /v1/models.
// НЕ является живым тестом модели: используеться только для проверки механики
// харнесса (сценарии, метрики, отчёт) без GPU и без загрузки моделей.
// Запуск: node scripts/stub-openai-server.mjs [port]
// Режим STUB_CHAT_DISABLED=1: /v1/chat/completions отвечает 400 с кодом
// chat_completions_disabled (как провайдеры, отключившие Chat Completions),
// а /v1/responses работает — для проверки авто-переключения протокола.
import http from "node:http";

const PORT = Number(process.argv[2] ?? 18081);
const CHAT_DISABLED = process.env.STUB_CHAT_DISABLED === "1";

// Порядок ответов совпадает с порядком сценариев в live-test.ts:
// S1 write→read→текст, S2 edit→текст, S3 shell→текст, S4 web→текст,
// S5 read big1→read big2→текст.
const REQUESTS = [
  { tool: { id: "s1", name: "write_file", args: { path: "notes.txt", content: "привет из живого теста" } } },
  { tool: { id: "s2", name: "read_file", args: { path: "notes.txt" } } },
  { text: "Файл создан и прочитан." },
  { tool: { id: "s3", name: "edit_file", args: { path: "notes.txt", old_text: "привет", new_text: "пока" } } },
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
              { index: 0, id: spec.tool.id, function: { name: spec.tool.name, arguments: argsStr.slice(0, half) } },
            ],
          },
        },
      ],
    });
    out.push({
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: argsStr.slice(half) } }] },
          finish_reason: "tool_calls",
        },
      ],
    });
  } else {
    const half = Math.ceil(spec.text.length / 2);
    out.push({ choices: [{ delta: { content: spec.text.slice(0, half) } }] });
    out.push({ choices: [{ delta: { content: spec.text.slice(half) }, finish_reason: "stop" }] });
  }
  out.push({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } });
  return out;
}

// Итоговый output элемента Responses API (для response.completed и не-стрима).
function outputFor(spec) {
  if (spec.tool) {
    return [
      {
        type: "function_call",
        id: `fc_${spec.tool.id}`,
        call_id: spec.tool.id,
        name: spec.tool.name,
        arguments: JSON.stringify(spec.tool.args),
      },
    ];
  }
  return [{ type: "message", id: "msg_stub", role: "assistant", content: [{ type: "output_text", text: spec.text }] }];
}

// События SSE Responses API (спецификация: output_item.added →
// output_text.delta / function_call_arguments.delta+.done → completed).
function eventsFor(spec, usage, respId) {
  const base = { id: respId, object: "response", model: "stub-model" };
  const ev = [];
  ev.push({ type: "response.created", sequence_number: 0, response: { ...base, status: "in_progress", output: [] } });
  ev.push({ type: "response.in_progress", sequence_number: 1, response: { ...base, status: "in_progress", output: [] } });
  let seq = 2;
  if (spec.tool) {
    const argsStr = JSON.stringify(spec.tool.args);
    const half = Math.ceil(argsStr.length / 2);
    const item = { type: "function_call", id: `fc_${spec.tool.id}`, call_id: spec.tool.id, name: spec.tool.name, arguments: "" };
    ev.push({ type: "response.output_item.added", sequence_number: seq++, output_index: 0, item });
    ev.push({ type: "response.function_call_arguments.delta", sequence_number: seq++, item_id: item.id, output_index: 0, delta: argsStr.slice(0, half) });
    ev.push({ type: "response.function_call_arguments.delta", sequence_number: seq++, item_id: item.id, output_index: 0, delta: argsStr.slice(half) });
    ev.push({ type: "response.function_call_arguments.done", sequence_number: seq++, item_id: item.id, output_index: 0, arguments: argsStr });
    const doneItem = { ...item, arguments: argsStr };
    ev.push({ type: "response.output_item.done", sequence_number: seq++, output_index: 0, item: doneItem });
    ev.push({ type: "response.completed", sequence_number: seq++, response: { ...base, status: "completed", output: [doneItem], usage } });
  } else {
    const half = Math.ceil(spec.text.length / 2);
    const msgItem = { type: "message", id: "msg_stub", role: "assistant", content: [{ type: "output_text", text: "" }] };
    ev.push({ type: "response.output_item.added", sequence_number: seq++, output_index: 0, item: msgItem });
    ev.push({ type: "response.content_part.added", sequence_number: seq++, item_id: msgItem.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } });
    ev.push({ type: "response.output_text.delta", sequence_number: seq++, item_id: msgItem.id, output_index: 0, content_index: 0, delta: spec.text.slice(0, half) });
    ev.push({ type: "response.output_text.delta", sequence_number: seq++, item_id: msgItem.id, output_index: 0, content_index: 0, delta: spec.text.slice(half) });
    ev.push({ type: "response.output_text.done", sequence_number: seq++, item_id: msgItem.id, output_index: 0, content_index: 0, text: spec.text });
    ev.push({ type: "response.content_part.done", sequence_number: seq++, item_id: msgItem.id, output_index: 0, content_index: 0, part: { type: "output_text", text: spec.text } });
    const doneItem = { ...msgItem, content: [{ type: "output_text", text: spec.text }] };
    ev.push({ type: "response.output_item.done", sequence_number: seq++, output_index: 0, item: doneItem });
    ev.push({ type: "response.completed", sequence_number: seq++, response: { ...base, status: "completed", output: [doneItem], usage } });
  }
  return ev;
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
      // Режим STUB_CHAT_DISABLED: имитация провайдера с отключёнными Chat
      // Completions — тот же код и сообщение, что у api.xingchiapi.com.
      if (CHAT_DISABLED) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "chat_completions_disabled",
              message: "This endpoint is disabled; use POST /v1/responses instead.",
              type: "invalid_request_error",
            },
          }),
        );
        return;
      }
      const spec = REQUESTS[Math.min(n++, REQUESTS.length - 1)];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of chunksFor(spec)) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    return;
  }
  if (req.method === "POST" && url.endsWith("/v1/responses")) {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        // пустое/битое тело — ответим по первому сценарию
      }
      const spec = REQUESTS[Math.min(n++, REQUESTS.length - 1)];
      const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120 };
      const respId = `resp_stub_${n}`;
      if (parsed.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ id: respId, object: "response", model: "stub-model", status: "completed", output: outputFor(spec), usage }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const ev of eventsFor(spec, usage, respId)) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      res.end();
    });
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, "127.0.0.1", () => console.log(`stub openai server on ${PORT}`));