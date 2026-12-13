import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importLegacyPreferences } from "../src/ui/config.ts";
import { runShellTool } from "../src/tools/shell.ts";
import { createPrinter } from "../src/cli.ts";
import { ChatView } from "../src/ui/chatview.ts";
import { renderMarkdown } from "../src/ui/markdown.ts";
import { colorsEnabled, setColorEnabled } from "../src/ui/style.ts";

test("imports preferences into a separate file without copying secrets or overwriting newer settings", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-rc-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, "legacy.json");
  const target = path.join(dir, "v1", "preferences.json");
  const original = JSON.stringify({
    backend: "openai", apiKey: "legacy-top-secret", model: "model-a",
    providers: { local: { model: "model-b", apiKey: "legacy-profile-secret" } },
  });
  writeFileSync(legacy, original);
  assert.deepEqual(importLegacyPreferences(legacy, target), {
    backend: "openai", model: "model-a", providers: { local: { model: "model-b" } },
  });
  assert.equal(readFileSync(legacy, "utf8"), original);
  assert.doesNotMatch(readFileSync(target, "utf8"), /secret|apiKey/);
  writeFileSync(target, JSON.stringify({ model: "new" }));
  assert.deepEqual(importLegacyPreferences(legacy, target), { model: "new" });
});

test("shell tools do not inherit the configured harness API key", async (t) => {
  const previous = process.env.HARNESS_API_KEY;
  process.env.HARNESS_API_KEY = "fixture-secret-only";
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_API_KEY;
    else process.env.HARNESS_API_KEY = previous;
  });
  const output = await runShellTool.execute({
    command: 'node -e "process.stdout.write(String(Boolean(process.env.HARNESS_API_KEY)))"',
  }, { cwd: process.cwd() });
  assert.equal(output, "false");
});

test("plain output strips terminal controls from streamed model text, reasoning and tools", (t) => {
  const controls = "\x1b]52;c;fixture\x07\x1b[2J\x9b1J";
  let output = "";
  t.mock.method(process.stdout, "write", (chunk: string) => { output += chunk; return true; });
  const printer = createPrinter();
  printer.printEvent({ type: "text_delta", text: "visible " + controls });
  printer.printEvent({ type: "text_delta", text: "answer\x1b" });
  printer.flush();
  printer.printEvent({ type: "reasoning", text: controls + "reason" });
  printer.printEvent({ type: "tool_call", id: "1", name: controls + "read_file", arguments: controls + "args" });
  printer.printEvent({ type: "tool_result", id: "1", name: "read_file", ok: true, result: controls + "file contents" });
  printer.printEvent({ type: "tool_result", id: "2", name: "run_shell", ok: true, result: controls + "command output" });
  assert.doesNotMatch(output, /[\x1b\x07\x9b]|fixture/);
  for (const text of ["visible answer", "reason", "read_file(args)", "file contents", "command output"]) {
    assert.ok(output.includes(text), text);
  }
});

test("TUI tool detail views sanitize names as well as payloads", () => {
  const view = new ChatView({ write() {} }, { cols: () => 80, rows: () => 24 });
  const name = "\x1b]52;c;fixture\x07tool";
  view.toolResult(name, true, "\x1b[2Jresult", "1");
  view.printToolResult(1);
  view.printLastFullResult();
  const lines = view.screen.blocks.flatMap((block) => block.lines).join("\n");
  assert.doesNotMatch(lines, /\x1b\]|\x1b\[2J|fixture/);
  assert.match(lines, /результат #1: tool/);
  assert.match(lines, /последний результат: tool/);
});

test("TUI retains Markdown styles in every frame of a streamed reply", async (t) => {
  const previousColors = colorsEnabled();
  setColorEnabled(true);
  t.after(() => setColorEnabled(previousColors));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes: string[] = [];
  let cols = 100;
  const chat = new ChatView({ write: (frame) => writes.push(frame) }, { cols: () => cols, rows: () => 24 });
  chat.start("mock", "workspace", "mock");
  t.after(() => chat.stop());
  let answer = "## Heading\n**bold text** and `inline code`\n```diff\n+ highlighted line";
  chat.streamDelta(answer);
  await Promise.resolve();
  const block = chat.screen.blocks.find((item) => item.kind === "assistant")!;
  const styled = renderMarkdown(answer);
  assert.deepEqual(block.lines, styled);
  assert.ok(styled.every((line) => line.includes("\x1b[")));

  writes.length = 0;
  for (const delta of [" while", " streaming"]) {
    answer += delta;
    chat.streamDelta(delta);
    await Promise.resolve();
    assert.deepEqual(block.lines, styled);
  }
  assert.equal(writes.length, 0, "no intermediate unformatted frame");
  t.mock.timers.tick(40);
  await Promise.resolve();
  assert.deepEqual(block.lines, renderMarkdown(answer));
  assert.ok(writes.some((frame) => frame.includes("while streaming")));

  const resizeDelta = " and resizing";
  answer += resizeDelta;
  chat.streamDelta(resizeDelta);
  cols = 80;
  chat.onResize();
  await Promise.resolve();
  assert.deepEqual(block.lines, renderMarkdown(answer));

  const lastDelta = "\n```\n**complete**";
  answer += lastDelta;
  chat.streamDelta(lastDelta);
  chat.endStream();
  await Promise.resolve();
  assert.deepEqual(block.lines, renderMarkdown(answer));
  writes.length = 0;
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.equal(writes.length, 0, "no pending frame after completion");
});
