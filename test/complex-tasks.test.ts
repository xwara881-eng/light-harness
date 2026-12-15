import test from "node:test";
import assert from "node:assert/strict";
import { Agent, type AgentEvent } from "../src/agent/loop.ts";
import { createMockProvider, textResponse, toolCallResponse } from "../src/llm/mock.ts";
import { modeTools } from "../src/tools/registry.ts";
import { createWebSearchTool } from "../src/tools/web.ts";
import { spawnSync } from "node:child_process";

for (const contextTokens of [2048, 159744]) {
  test(`research retains late figures and reports unsupported claims (${contextTokens})`, async () => {
    const events: AgentEvent[] = [];
    for (let i = 0; i < 24; i++) {
      const id = String(i), name = "web_search";
      events.push({ type: "tool_call", name, id, arguments: JSON.stringify({ query: id }) },
        { type: "tool_result", id, name, ok: true, result: `Source ${i}\n${"background ".repeat(270)}\nSolar PV increased by 0.6%` });
    }
    const provider = createMockProvider([textResponse("Solar PV −2% https://example.org/unseen")]);
    const agent = new Agent(provider, modeTools("chat-plus"), { mode: "chat-plus", contextTokens });
    const result = await agent.send("Открой минимум два первоисточника о Solar PV", [], events);
    const final = provider.lastMessages!.at(-1)!.content!;
    assert.match(final, /Solar PV increased by 0.6%/);
    if (contextTokens > 10000) assert.ok(final.length > 60000);
    else assert.ok(final.length < 8192);
    assert.match(result, /Открыто страниц 0 из запрошенных 2/);
    assert.match(result, /без прямого открытия/);
    assert.match(result, /нет точных значений -2%/);
  });
}

test("an early draft is withheld while the agent opens requested sources", async () => {
  const calls = ["https://example.org/a", "https://example.org/b"];
  const provider = createMockProvider([toolCallResponse("web_search", { query: "prices" }), textResponse("draft"),
    ...calls.map(url => toolCallResponse("web_search", {url})), textResponse(calls.join(" "))]);
  const web = createWebSearchTool();
  const events: AgentEvent[] = [];
  const agent = new Agent(provider, [{...web, async execute(args) { return args.url ? `Источник: ${args.url}\ntext` : "search"; }}],
    { mode: "chat-plus", onEvent: e => events.push(e) });
  assert.equal(await agent.send("Открой два источника"), calls.join(" "));
  assert.ok(!events.some(e => e.type === "text_delta" && e.text === "draft"));
});

for (const decision of [false, "deny"] as const) {
  test(`repeat guard stops declined actions (${decision}) and closes the batch`, async () => {
    const request = (id: string) => toolCallResponse("run_shell", { command: "node --test" }, id);
    const provider = createMockProvider([request("a"), request("b"), { content: null, tool_calls: [
      ...request("c").tool_calls!, ...request("d").tool_calls!,
    ] }]);
    let prompts = 0;
    const agent = new Agent(provider, modeTools("high"), { confirm: async () => { prompts++; return decision; } });
    assert.match(await agent.send("test"), /цикл/);
    assert.equal(prompts, 1);
    assert.deepEqual(agent.history.filter(m => m.role === "tool").map(m => m.tool_call_id), ["a", "b", "c", "d"]);
  });
}

test("a nonzero child exit is a failed event and retains the diagnostics", async () => {
  const provider = createMockProvider([toolCallResponse("run_shell", { command: `node -e "console.log('x'.repeat(6000));process.exitCode=7"` }), textResponse("done")]);
  const events: AgentEvent[] = [];
  await new Agent(provider, modeTools("high"), { onEvent: e => events.push(e) }).send("check");
  assert.ok(events.some(e => e.type === "tool_result" && !e.ok && e.result.includes("код выхода: 7")));
});

test("resume supplies completed and uncertain actions without replaying either", async () => {
  const provider = createMockProvider([textResponse("inspect first")]);
  const agent = new Agent(provider, modeTools("high"), { confirm: async () => assert.fail("no dispatch") });
  const call = { type: "tool_call", name: "write_file", arguments: '{"path":"a","content":"data"}' } as const;
  await agent.send("finish", [], [{ ...call, id: "1" }, { type: "tool_result", name: call.name, id: "1", ok: true, result: "written" }, { ...call, id: "2" }]);
  assert.deepEqual(provider.lastMessages!.filter(m => m.role === "tool").map(m => m.content), ["written", "[harness] Outcome unknown after interruption. Inspect state before retrying."]);
});

test("web_search can read a PDF and select the relevant page", async t => {
  const pdf = spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", `
import pymupdf as pdf, sys
d=pdf.open()
for i in range(10):
    d.new_page().insert_text((50,50), 'Solar LCOE 0.6%' if i==9 else 'intro')
sys.stdout.buffer.write(d.tobytes())`]);
  if (pdf.error || pdf.stderr.toString().includes("ModuleNotFoundError")) return t.skip("requires Python + PyMuPDF");
  assert.equal(pdf.status, 0);
  const web = createWebSearchTool({ lookupImpl: async () => [{address:"8.8.8.8", family:4}],
    fetchImpl: async () => new Response(pdf.stdout, {headers:{"content-type":"application/pdf"}}) });
  const result = await web.execute({ url:"https://example.org/energy.pdf", focus:"LCOE" }, {cwd:process.cwd()});
  assert.match(result, /недоверенное/);
  assert.match(result, /с\. 10\] Solar LCOE 0.6%/);
});
