import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "../src/agent/loop.ts";
import { AGENT_MODES, systemPromptForMode } from "../src/agent/modes.ts";
import { loadedContextTokens, loadedModelIds, listModels } from "../src/llm/resolve.ts";
import { builtinTools, toolSpecs } from "../src/tools/registry.ts";
import { resolveSettings } from "../src/ui/config.ts";
import type { ChatMessage, ProviderResponse, ToolSpec } from "../src/types.ts";

test("mode defaults to Normal and validates config and environment", () => {
  assert.equal(resolveSettings({}, {}).mode, "normal");
  assert.equal(resolveSettings({ mode: "high" }, { HARNESS_MODE: " Minimal " }).mode, "minimal");
  assert.equal(resolveSettings({ mode: "high" }, { HARNESS_MODE: "invalid" }).mode, "high");
});

test("changing mode replaces the only system message, preserves history and honors the turn boundary", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const requests: ChatMessage[][] = [];
  const agent = new Agent({
    name: "test",
    async chat(messages) {
      requests.push([...messages]);
      await pending;
      return { content: "ok", tool_calls: [] };
    },
  }, builtinTools(), { mode: "normal" });
  const turn = agent.send("first");
  assert.throws(() => agent.setMode("high"), /генерация/);
  release();
  await turn;
  agent.setMode("high");
  await agent.send("second");
  assert.equal(requests[0]![0]!.content, systemPromptForMode("normal"));
  assert.equal(requests[1]![0]!.content, systemPromptForMode("high"));
  assert.equal(requests[1]!.filter((message) => message.role === "system").length, 1);
  assert.deepEqual(requests[1]!.slice(1).map((message) => message.content), ["first", "ok", "second"]);
  agent.reset();
  assert.equal(agent.history[0]!.content, systemPromptForMode("high"));
});

test("small context accounts for an explicit output limit and a rejected first message can be retried", async () => {
  let sent = 0;
  const agent = new Agent({
    name: "test",
    async chat() {
      sent++;
      return { content: "ok", tool_calls: [] };
    },
  }, builtinTools(), { mode: "high", contextTokens: 2200, generationReserve: 900 });
  assert.match(await agent.send("retry this"), /Контекст переполнен/);
  assert.equal(sent, 0);
  assert.equal(agent.history.length, 1);
  agent.setMode("minimal");
  assert.equal(await agent.send("retry this"), "ok");
  assert.equal(sent, 1);
});

for (const mode of AGENT_MODES) {
  test(`${mode}: same schemas, compacted history, malformed call recovery, read and edit`, async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "harness-s6-"));
    const file = path.join(cwd, "fixture.txt");
    const call = (id: string, name: string, args: string): ProviderResponse =>
      ({ content: "", tool_calls: [{ id, name, arguments: args }] });
    const responses = [
      call("bad", "read_file", '{"path":'),
      call("read", "read_file", '{"path":"fixture.txt"}'),
      call("edit", "edit_file", '{"path":"fixture.txt","old_text":"before","new_text":"after"}'),
      { content: "done", tool_calls: [] },
    ];
    const tools = builtinTools();
    const errors: string[] = [];
    try {
      await writeFile(file, "before");
      const agent = new Agent({
        name: "test",
        async chat(messages: ChatMessage[], specs: ToolSpec[]) {
          assert.deepEqual(specs, toolSpecs(tools));
          assert.equal(messages.filter((message) => message.role === "system").length, 1);
          assert.equal(messages[0]!.content, systemPromptForMode(mode));
          assert.ok(messages.some((message) => message.role === "user" && message.content === "edit fixture"));
          const callIds = messages.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? []);
          const resultIds = messages.flatMap((message) => message.tool_call_id ? [message.tool_call_id] : []);
          assert.deepEqual(resultIds, callIds);
          return responses.shift()!;
        },
      }, tools, {
        mode, cwd, contextTokens: 4096, generationReserve: 512,
        onEvent: (e) => { if (e.type === "tool_parse_error") errors.push(e.name); },
      });
      agent.history.push({ role: "user", content: "initial task" });
      for (let i = 0; i < 10; i++) agent.history.push({ role: "assistant", content: "old details ".repeat(600) });
      assert.equal(await agent.send("edit fixture"), "done");
      assert.deepEqual(errors, ["read_file"]);
      assert.equal(await readFile(file, "utf8"), "after");
      assert.ok(agent.compactionStats.droppedBlocks > 0);
    } finally {
      await rm(file, { force: true });
      await rmdir(cwd);
    }
  });
}

test("model-list timeout covers a stalled response body", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, init) => ({
    ok: true,
    json: () => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
  }));
  await assert.rejects(listModels("http://127.0.0.1:1234/v1", undefined, {
    throwOnError: true, timeoutMs: 20,
  }), /таймаут/);
});

test("LM Studio only labels an explicitly loaded instance", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    models: [
      { key: "available", max_context_length: 262144, loaded_instances: [] },
      { key: "alias", max_context_length: 262144, loaded_instances: [{ id: "loaded", config: { context_length: 12032 } }] },
    ],
  }));
  assert.deepEqual(await loadedModelIds("http://127.0.0.1:1234/v1"), new Set(["loaded"]));
  assert.equal(await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "loaded"), 12032);
  assert.equal(await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "missing"), undefined);
  assert.equal(await loadedContextTokens("http://127.0.0.1:1234/v1", undefined, "available"), undefined);
});
