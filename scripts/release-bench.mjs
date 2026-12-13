import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

const mib = (bytes) => Math.round(bytes / 104857.6) / 10;
const runtimeMiB = mib(process.memoryUsage.rss());
const { startTui } = await import("../src/ui/tui.ts");
const { newSession, SessionStore } = await import("../src/ui/sessions.ts");
const { createWebSearchTool } = await import("../src/tools/web.ts");
const { Agent } = await import("../src/agent/loop.ts");
const { createMockProvider, textResponse, toolCallResponse } = await import("../src/llm/mock.ts");
const root = await mkdtemp(path.join(tmpdir(), "harness-release-bench-"));
const originalDirectory = process.cwd();
const originalFetch = globalThis.fetch;
const stages = {};
const heap = {};
const requestPaths = [];
const blocked = [];
const chunksPerReply = 260;
const intervalMs = 7;
let streamed = 0;
let streamStart = 0;
let streamEnd = 0;
let peakRss = process.memoryUsage.rss();
const sample = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 20);
const mark = (name) => {
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
  stages[name] = mib(process.memoryUsage.rss());
  heap[name] = mib(process.memoryUsage().heapUsed);
};
const stdin = Object.assign(new PassThrough(), { setRawMode: () => {} });
const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 35 });
let writes = 0;
let busyReplyAt = 0;
let sentTextAt = 0;
let sessionFrames = 0;
let menuFrames = 0;
const latenciesMs = [];
stdout.on("data", (chunk) => {
  writes++;
  if (chunk.toString().includes("Select session")) menuFrames++;
  if (/saved-end-[AB]/.test(chunk.toString())) sessionFrames++;
  if (sentTextAt && /генерация идёт|запрос сохранён в поле ввода/.test(chunk.toString())) {
    busyReplyAt = performance.now();
    latenciesMs.push(Math.round((busyReplyAt - sentTextAt) * 100) / 100);
    sentTextAt = 0;
  }
});

function responseStream(response) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.flushHeaders();
  streamStart = performance.now();
  const timer = setInterval(() => {
    for (let i = 0; i < 2; i++) {
      streamed++;
      const event = streamed <= chunksPerReply
        ? { choices: [{ index: 0, delta: { content: " token" } }] }
        : { choices: [{ index: 0, finish_reason: "stop", delta: {} }], usage: { prompt_tokens: 950, completion_tokens: chunksPerReply } };
      response.write(`data: ${JSON.stringify(event)}\n\n`);
      if (streamed > chunksPerReply) {
        clearInterval(timer);
        response.end("data: [DONE]\n\n");
        streamEnd = performance.now();
        break;
      }
    }
  }, intervalMs);
  response.once("close", () => clearInterval(timer));
}

const server = createServer((request, response) => {
  request.resume();
  requestPaths.push(request.url);
  if (request.url === "/v1/chat/completions") responseStream(response);
  else response.writeHead(404).end();
});

async function until(test, name) {
  for (let i = 0; i < 400 && !test(); i++) await delay(20);
  if (!test()) throw new Error(`benchmark timeout: ${name}`);
}

try {
  process.chdir(root);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const local = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = async (target, options) => {
    const url = new URL(target instanceof Request ? target.url : target);
    if (url.origin !== local) {
      blocked.push(url.hostname);
      throw new Error("offline fixture: external network blocked");
    }
    return originalFetch(target, options);
  };
  const env = {
    HARNESS_CONFIG: path.join(root, "prefs.json"),
    HARNESS_PROVIDER: "openai", HARNESS_BASE_URL: local + "/v1",
    HARNESS_MODEL: "sse-fixture", HARNESS_CTX: "8192",
    HARNESS_PROTOCOL: "chat-completions",
  };
  const begin = performance.now();
  await startTui({ stdin, stdout, env, onExit() {} });
  const startupMs = Math.round((performance.now() - begin) * 100) / 100;
  mark("startup");
  const idleStart = performance.now();
  const cpu = process.cpuUsage();
  const idleWrites = writes;
  await delay(500);
  const idleWritesProduced = writes - idleWrites;
  const used = process.cpuUsage(cpu);
  const idleCpuPct = Math.round((used.user + used.system) * 10 / (performance.now() - idleStart)) / 100;
  mark("idle");
  stdin.write("synthetic streaming workload\r");
  await until(() => streamed >= 20, "start streaming");
  mark("streaming");
  for (let i = 0; i < 8; i++) {
    sentTextAt = performance.now();
    stdin.write("\x15input while streaming\r"); // Ctrl+U удаляет предыдущий черновик.
    await delay(45);
  }
  await until(() => streamEnd > 0, "SSE completion");
  await delay(120);
  stdin.write("\x15");
  mark("afterStreaming");

  const store = new SessionStore(env);
  const snapshots = ["Long test session A", "Long test session B"].map((title) => {
    const record = newSession();
    record.title = title;
    for (let i = 0; i < 240; i++) record.turns.push({
      prompt: `question ${i + 1}`, state: "done",
      events: [{ type: "text_delta", text: "example answer ".repeat(100) + `\nsaved-end-${title.at(-1)}` }],
    });
    store.save(root, record, []);
    return record.id;
  });
  stdin.write(`/session open ${snapshots[0]}\r`);
  await until(() => sessionFrames > 0, "open saved session");
  mark("longHistory");
  const switchStart = performance.now();
  for (let i = 0; i < 60; i++) {
    const previousSessionFrames = sessionFrames;
    stdin.write(`/session open ${snapshots[(i + 1) % 2]}\r`);
    await until(() => sessionFrames > previousSessionFrames, "render opened session");
    stdin.write("/sessions\r");
    await until(() => menuFrames > i, "render session menu");
    stdin.write("\x03");
    await until(() => sessionFrames > previousSessionFrames + 1, "return to session from menu");
  }
  const switchesMs = Math.round(performance.now() - switchStart);
  mark("afterSwitches");
  await delay(800);
  mark("settled");
  if (globalThis.gc) {
    globalThis.gc();
    await delay(100);
    mark("afterExplicitGc");
  }
  const web = createWebSearchTool({
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  const offlineStart = performance.now();
  if (blocked.length) throw new Error("unexpected external request before web_search");
  let offlineError = "";
  const offlineAgent = new Agent(createMockProvider([
    toolCallResponse("web_search", { query: "llama.cpp" }),
    textResponse("web unavailable"), textResponse("next turn completed"),
  ]), [web], {
    cwd: root,
    onEvent(event) {
      if (event.type === "tool_result" && !event.ok) offlineError = event.result;
    },
  });
  await offlineAgent.send("search the web");
  const nextTurn = await offlineAgent.send("continue locally");
  if (!blocked.length || !offlineError.includes("external network blocked") || nextTurn !== "next turn completed"
      || !streamEnd || latenciesMs.length !== 8 || menuFrames < 60) throw new Error("incomplete benchmark");
  const offlineMs = Math.round(performance.now() - offlineStart);
  stdin.write("/exit\r");
  console.log(JSON.stringify({
    platform: process.platform, arch: process.arch, node: process.version, runtimeMiB,
    sseTransport: "HTTP on loopback, real OpenAI-compatible SSE parser",
    startupMs, idleCpuPct, idleWrites: idleWritesProduced,
    rssMiB: stages, heapUsedMiB: heap, peakRssMiB: mib(peakRss), childUiProcesses: 0,
    sseChunks: chunksPerReply, chunksPerSecond: Math.round(chunksPerReply * 1000 / (streamEnd - streamStart)),
    inputRejectionLatencyMs: latenciesMs, switches: 60, switchesMs,
    requestPaths, offline: { blocked, elapsedMs: offlineMs, error: offlineError, nextTurn },
  }, null, 2));
} finally {
  clearInterval(sample);
  server.close();
  server.closeAllConnections();
  globalThis.fetch = originalFetch;
  process.chdir(originalDirectory);
  await rm(root, { recursive: true, force: true });
}
