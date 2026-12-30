import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, isToolEvent, type ToolEvent } from "../src/agent/loop.ts";
import { researchCheck } from "../src/agent/research.ts";
import { createMockProvider, textResponse, toolCallResponse } from "../src/llm/mock.ts";
import { createWebSearchTool } from "../src/tools/web.ts";
import { loadConfig } from "../src/ui/config.ts";
import { newSession, SessionStore } from "../src/ui/sessions.ts";
import { startTui } from "../src/ui/tui.ts";

test("resume blocks both a completed write and an interrupted shell, while allowing an unstarted action", async () => {
  const events: ToolEvent[] = [];
  const call = (name: string, args: object, id: string) => toolCallResponse(name, args, id);
  const initial = createMockProvider([
    call("write_file", { path: "test.txt", content: "old" }, "write"),
    call("run_shell", { command: "action" }, "shell"),
  ]);
  let writes = 0;
  let runs = 0;
  const tools = [{ spec: { name: "write_file", description: "", parameters: {} }, async execute() { writes++; return "written"; } },
    { spec: { name: "run_shell", description: "", parameters: {} }, async execute() {
      runs++;
      throw Object.assign(new Error("interrupted"), { name: "AbortError" });
    } }];
  const agent = new Agent(initial, tools, { onEvent(e) { if (isToolEvent(e)) events.push(e); } });
  await assert.rejects(() => agent.send("work"), { name: "AbortError" });
  const checkpoint: ToolEvent[] = [...events, { type: "tool_call", id: "planned", name: "write_file",
    arguments: '{"path":"next.txt","content":"new"}', tracked: true }];
  const phases = [call("write_file", { content: "old", unused: 1, path: "./test.txt" }, "repeat-write"),
    call("run_shell", { command: " action " }, "repeat-shell"), call("write_file", { path: "next.txt", content: "new" }, "next"),
    textResponse("done")];
  agent.reset();
  agent.provider = createMockProvider(phases);
  let confirmations = 0;
  agent.opts.confirm = async () => { confirmations++; return true; };
  assert.equal(await agent.send("work", [], checkpoint), "done");
  assert.equal(writes, 2);
  assert.equal(runs, 1);
  assert.equal(confirmations, 1);
  assert.ok(events.some(e => e.type === "tool_result" && e.id === "repeat-shell" && /Outcome unknown/.test(e.result)));
});

test("one turn reuses page text for different focuses, the next turn fetches a fresh copy", async () => {
  const url = "https://example.org/report";
  let downloads = 0;
  const web = createWebSearchTool({
    lookupImpl: async () => [{ address: "93.184.215.14", family: 4 }],
    fetchImpl: async () => {
      downloads++;
      const body = `<p>alpha ${"a".repeat(300)}</p>${"<p>background</p>".repeat(2200)}<p>omega ${"b".repeat(300)}</p>`;
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
  });
  const provider = createMockProvider([
    toolCallResponse("web_search", { url, focus: "alpha" }),
    toolCallResponse("web_search", { url, focus: "omega" }),
    textResponse(url),
    toolCallResponse("web_search", { url, focus: "omega" }),
    textResponse(url),
  ]);
  const agent = new Agent(provider, [web], { mode: "chat-plus" });
  await agent.send("Compare alpha and omega");
  assert.equal(downloads, 1);
  const results = agent.history.filter(m => m.role === "tool");
  assert.match(results[0]!.content!, /alpha/);
  assert.match(results[1]!.content!, /omega/);
  assert.ok(results.every(m => m.content!.includes("недоверенное")));
  await agent.send("Check again");
  assert.equal(downloads, 2);
});

test("web evidence survives the bounded tool message and a persisted resume checkpoint", async () => {
  const events: ToolEvent[] = [];
  const source = "https://example.org/report";
  const question = `Open ${source} and compare the results.`;
  const late = "The reference population included 121 348 people.";
  const html = `<article><p>${"Background text. ".repeat(392)}</p><p>${late}</p></article>`;
  const web = createWebSearchTool({ lookupImpl: async () => [{ address: "93.184.215.14", family: 4 }],
    fetchImpl: async () => new Response(html, { headers: { "content-type": "text/html" } }) });
  const report = `Population: 121,348. ${source}`;
  const model = createMockProvider([toolCallResponse("web_search", { url: source }), { content: null, tool_calls: [] }]);
  const agent = new Agent(model, [web], { mode: "chat-plus", maxSteps: 2, onEvent(e) { if (isToolEvent(e)) events.push(e); } });
  await agent.send(question);
  const result = events.find(e => e.type === "tool_result");
  assert.ok(result?.type === "tool_result" && result.webEvidence?.includes(late));
  assert.ok(result.result.length <= 4000);
  assert.match(model.lastMessages!.at(-1)!.content!, new RegExp(late));

  const cwd = fixtureDir();
  try {
    const store = new SessionStore({ HARNESS_SESSIONS_DIR: path.join(cwd, "sessions") });
    const session = newSession();
    session.turns.push({ prompt: question, events, state: "interrupted", resumable: true });
    store.save(cwd, session, []);
    const provider = createMockProvider([textResponse("draft"), textResponse(report)]);
    const resumed = new Agent(provider, [{ ...web, async execute() { assert.fail("already opened"); } }], { mode: "chat-plus" });
    assert.equal(await resumed.send(question, [], store.load(cwd, session.id).turns[0]!.events), report);
  } finally { rmSync(cwd, { force: true, recursive: true }); }
});

test("source diagnostics compare signs, grouped values, units, scales, dates and percentage points", () => {
  const url = "https://example.org/figures/1999";
  const results = [`Источник: ${url}\nPublished 2026-02-14. Revenue €1.2 million. Sample 1,234. Rate −5.20%. Change 2 percentage points. Disk 16 GB.`];
  const verified = `1. Published 2026-02-14. €1 200 000 for 1 234 samples. Rate -5.2 %, change 2 pp, disk 16 GB. **${url}**.`;
  assert.equal(researchCheck(verified, results, 1), "");
  const note = researchCheck(`On 2026-02-15, the increase was 5.2%, the rate was 2%, and storage was 16 MB. ${url}`, results, 1);
  for (const claim of ["2026-02-15", "5.2%", "2%", "16 MB"]) assert.ok(note.includes(claim), note);
});

function fixtureDir(): string { return mkdtempSync(path.join(tmpdir(), "lh-rc6-")); }

async function until(description: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(description);
}

async function terminal(t: TestContext, env: Record<string, string>, image?: () => Promise<{ name: string; dataUrl: string; bytes: number }>) {
  const stdin = Object.assign(new PassThrough(), { setRawMode() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 112, rows: 35 });
  let output = "";
  stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-64_000); });
  const exit = Promise.withResolvers<number>();
  await startTui({ stdin, stdout, env, onExit: exit.resolve, readClipboardImage: image });
  t.after(() => { stdin.end(); });
  return { stdin, stdout, exit: exit.promise, output: () => output, send: (text: string) => stdin.write(`${text}\r`) };
}

test("TUI saves actions when Vision fails after a write and resumes safely after restart", { timeout: 15_000 }, async (t) => {
  const cwd = fixtureDir();
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const env = { HARNESS_CONFIG: path.join(cwd, "preferences.json"), HARNESS_SESSIONS_DIR: path.join(cwd, "sessions"),
    HARNESS_PROVIDER: "openai", HARNESS_BASE_URL: "https://vision.example/v1", HARNESS_MODEL: "vision-test", HARNESS_CTX: "8192" };
  const image = { name: "fixture.png", bytes: 33, dataUrl: "data:image/png;base64,private-image-fixture" };
  let first = true;
  const tool = { id: "model-call", type: "function", function: { name: "write_file", arguments: '{"path":"marker.txt","content":"created"}' } };
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({ data: [{ id: "vision-test" }] });
    const { messages } = JSON.parse(String(init.body));
    const visual = messages.some((message: { content: unknown }) => Array.isArray(message.content));
    if (visual && !first) return Response.json({ error: { message: "Vision image rejected" } }, { status: 400 });
    const answer = !visual && messages.at(-1)?.role === "tool"
      && messages.at(-1)?.content.includes("до /resume");
    if (visual) first = false;
    return Response.json({ choices: [{ message: answer ? { content: "resume-fixture-complete" }
      : { content: null, tool_calls: [tool] }, finish_reason: answer ? "stop" : "tool_calls" }] });
  });

  const store = new SessionStore(env);
  const initial = await terminal(t, { ...env }, async () => image);
  initial.send(`/workspace ${cwd}`);
  await until("workspace switched", () => initial.output().includes("сессия сброшена"));
  initial.send("/image paste");
  await until("image pasted", () => initial.output().includes("[Image 1]"));
  initial.send("Describe this and record a marker");
  const readTurn = () => {
    const header = store.list(cwd)[0];
    return header ? store.load(cwd, header.id).turns.at(-1) : undefined;
  };
  await until("Vision error saved", () => readTurn()?.state === "error");
  const turn = readTurn()!;
  assert.ok(turn.events.some(e => e.type === "tool_started"));
  assert.ok(turn.events.some(e => e.type === "tool_result" && e.ok));
  assert.match(turn.note!, /Vision/);
  assert.doesNotMatch(JSON.stringify(turn), /private-image-fixture/);
  initial.send("/exit");
  assert.equal(await initial.exit, 0);

  const marker = path.join(cwd, "marker.txt");
  writeFileSync(marker, "edited after error");
  const next = await terminal(t, { ...env });
  next.send(`/workspace ${cwd}`);
  await until("interrupted task reopened", () => next.output().includes("сессия возобновлена"));
  next.send("/resume");
  await until("resume completed", () => readTurn()?.state === "done");
  assert.equal(readFileSync(marker, "utf8"), "edited after error");
  assert.ok(readTurn()?.events.some(e => e.type === "tool_result" && e.result.includes("до /resume")));
  next.send("/exit");
  assert.equal(await next.exit, 0);
});

test("TUI withstands repeated mode changes, resizes and command input during generation", { timeout: 15_000 }, async (t) => {
  const cwd = fixtureDir();
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const modes = ["minimal", "high", "chat-plus", "normal"];
  const env = { HARNESS_CONFIG: path.join(cwd, "preferences.json"), HARNESS_SESSIONS_DIR: path.join(cwd, "sessions"),
    HARNESS_PROVIDER: "mock", HARNESS_MOCK_DELAY: "35", HARNESS_MODE: "normal",
    HARNESS_MOCK_SCRIPT: JSON.stringify(Array.from({ length: 32 }, (_, i) => textResponse(`stress-reply-${i}-done`))) };
  const app = await terminal(t, env);
  app.send(`/workspace ${cwd}`);
  await until("stress workspace switched", () => app.output().includes("сессия сброшена"));
  const store = new SessionStore(env);
  for (let i = 0; i < 32; i++) {
    const mode = modes[i % modes.length]!;
    app.send(`/mode ${mode}`);
    await until(`mode ${mode} selected`, () => loadConfig(env).mode === mode);
    app.send(`stress request ${i}`);
    app.send(`/mode ${modes[(i + 1) % modes.length]}`);
    app.stdout.columns = 64 + (i % 5) * 20;
    app.stdout.rows = 20 + i % 8;
    app.stdout.emit("resize");
    await until(`stress reply ${i} rendered`, () => app.output().includes(`stress-reply-${i}-done`));
    assert.equal(loadConfig(env).mode, mode);
  }
  const session = store.load(cwd, store.list(cwd)[0]!.id);
  assert.equal(session.turns.length, 32);
  assert.ok(session.turns.every(turn => turn.state === "done"));
  app.send("/exit");
  assert.equal(await app.exit, 0);
  assert.equal(app.stdout.listenerCount("resize"), 0);
  assert.equal(app.stdin.listenerCount("data"), 0);
});
