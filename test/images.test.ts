import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { Agent } from "../src/agent/loop.ts";
import { droppedImagePaths, ImageQueue, readImage } from "../src/images.ts";
import { createOpenAICompatProvider } from "../src/llm/openai.ts";
import { createResponsesProvider } from "../src/llm/responses.ts";
import { builtinTools } from "../src/tools/registry.ts";
import { newSession, SessionStore } from "../src/ui/sessions.ts";
import { ScreenInput, type ImagePrompt } from "../src/ui/screen-input.ts";
import { Screen } from "../src/ui/screen.ts";
import { visibleLen } from "../src/ui/style.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const dataUrl = `data:image/png;base64,${png}`;
const image = { name: "private.png", dataUrl, bytes: Buffer.from(png, "base64").length };

test("paths from Explorer, a terminal or a file URI paste are recognized as a group", () => {
  const files = ["first one.png", "второй.webp", "other.jpg"].map((name) => path.resolve(name));
  assert.deepEqual(droppedImagePaths(files.map((name) => `"${name}"`).join(" ")), files);
  assert.deepEqual(droppedImagePaths(files.join("\r\n")), files);
  assert.deepEqual(droppedImagePaths(files.map((name) => pathToFileURL(name).href).join("\n")), files);
  assert.equal(droppedImagePaths(`explain ${files[2]}`), undefined);
  assert.equal(droppedImagePaths("https://example.org/img.png"), undefined);
  assert.equal(droppedImagePaths(`/image "${files[0]}"`), undefined);
});

test("inline images are atomic, wrap intact, renumber after edits and follow the cursor", (t) => {
  const stdin = new PassThrough();
  const screen = new Screen({ write() {} }, { cols: () => 24, rows: () => 27 });
  screen.start();
  let submitted: ImagePrompt | undefined;
  const editor = new ScreenInput(screen, stdin, new PassThrough(), {
    onSubmit(_text, prompt) { submitted = prompt; }, history: ["[Image 1] old"],
    onClear() {}, onCancel() {}, onEof() {},
  });
  editor.start();
  t.after(() => { editor.stop(); screen.stop(); });
  stdin.write("сюда вставить");
  editor.insertImages([image, { ...image, name: "last" }]);
  stdin.write("\x1b[D");
  editor.insertImages([{ ...image, name: "middle" }]);
  assert.deepEqual(editor.attachments.map((entry) => entry.name), ["private.png", "middle", "last"]);
  for (const label of ["[Image 1]", "[Image 2]", "[Image 3]"]) assert.ok(screen.frame().some((line) => line.includes(label)));
  assert.ok(screen.frame().every((line) => visibleLen(line) <= 24));
  stdin.write("\x7f");
  assert.deepEqual(editor.attachments.map((entry) => entry.name), ["private.png", "last"]);
  assert.ok(!screen.inputLines.join("").includes("[Image 3]"));
  stdin.write("\x1a\x1b[3~"); // undo Backspace, then Delete on the right
  assert.deepEqual(editor.attachments.map((entry) => entry.name), ["private.png", "middle"]);
  stdin.write("\x1b[A");
  assert.equal(editor.attachments.length, 0);
  stdin.write("\x1b[B\r");
  assert.equal(submitted?.display, "сюда вставить [Image 1] [Image 2]");
  assert.deepEqual(submitted?.images.map((entry) => entry.name), ["private.png", "middle"]);
  stdin.write("[Image 1]\r");
  assert.equal(submitted, undefined);
  stdin.write("до");
  const insert = editor.pasteTarget();
  stdin.write("после");
  insert(() => editor.insertImages([image]));
  assert.equal(screen.inputLines[0], "до [Image 1] после");
  assert.equal(screen.inputCursor?.col, screen.inputLines[0]?.length);
  stdin.write("\x1a");
  assert.equal(screen.inputLines[0], "допосле");
  assert.equal(editor.attachments.length, 0);
});

test("/image accepts multiple files, detects bytes and keeps the queue intact after invalid input", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lh-img-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "мой экран.jpg"), Buffer.from(png, "base64"));
  writeFileSync(path.join(dir, "invalid.png"), "not an image");
  const queue = new ImageQueue();
  assert.match(queue.command('"мой экран.jpg"', dir).notice!, /мой экран/);
  assert.throws(() => queue.command("invalid.png", dir), /не распознан/);
  assert.throws(() => readImage("missing.jpg", dir), /не найден/);
  assert.equal(queue.command('"мой экран.jpg" Сравни их', dir).question, "Сравни их");
  assert.deepEqual(queue.take().map((entry) => entry.dataUrl), [dataUrl, dataUrl]);
  assert.equal(queue.label, "");
  assert.equal(queue.command('"мой экран.jpg" "мой экран.jpg" сравни', dir).question, "сравни");
  assert.equal(queue.take().length, 2);
  for (let i = 0; i < 25; i++) queue.add(image);
  assert.equal(queue.take().length, 25);
  for (let i = 0; i < 6; i++) queue.add({ ...image, bytes: 10 * 1024 ** 2 });
  assert.throws(() => queue.add({ ...image, bytes: 5 * 1024 ** 2 }), /64 МБ/);
  queue.command("clear", dir);
  assert.deepEqual(queue.take(), []);
});

test("a batch of small PNGs fits the local context, images survive a follow-up beyond the old count cap", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lh-img-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "shot.png");
  writeFileSync(file, Buffer.from(png, "base64"));
  const small = readImage(file, dir);
  let calls = 0;
  const agent = new Agent({ name: "vision", async chat(messages) {
    assert.equal(messages.flatMap((m) => m.images ?? []).length, ++calls === 1 ? 16 : 17);
    return { content: "ok", tool_calls: [] };
  } }, [], { contextTokens: 4096 });
  assert.equal(await agent.send("batch", Array(16).fill(small)), "ok");
  assert.equal(await agent.send("compare", [small]), "ok");
});

test("Chat Completions and Responses send image content, keep text-only messages and omit filenames", async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    bodies.push(String(init.body));
    return Response.json({ choices: [{ message: { content: "ok" } }], status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  });
  const opts = { baseUrl: "https://example.org/v1", model: "test", stream: false };
  for (const provider of [createOpenAICompatProvider(opts), createResponsesProvider(opts)]) {
    const agent = new Agent(provider, []);
    await agent.send("describe", [image]);
    await agent.send("follow-up");
  }
  assert.equal(bodies.length, 4);
  assert.deepEqual(JSON.parse(bodies[1]!).messages[1].content, [
    { type: "text", text: "describe" }, { type: "image_url", image_url: { url: dataUrl } },
  ]);
  assert.deepEqual(JSON.parse(bodies[3]!).input[0].content, [
    { type: "input_text", text: "describe" }, { type: "input_image", image_url: dataUrl, detail: "auto" },
  ]);
  assert.equal(JSON.parse(bodies[3]!).input.at(-1).content, "follow-up");
  assert.doesNotMatch(bodies.join(""), /private\.png/);
});

test("Chat Plus keeps the image for the final answer, excludes base64 from tokenization and saved context", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lh-img-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const web = builtinTools().find((tool) => tool.spec.name === "web_search")!;
  let requests = 0;
  const agent = new Agent({ name: "vision", async chat(messages) {
    assert.equal(messages.at(-1)?.images?.[0]?.dataUrl, dataUrl);
    if (!requests++) return { content: null, tool_calls: [{ id: "web", name: "web_search", arguments: '{"query":"test"}' }] };
    assert.match(messages.at(-1)?.content ?? "", /Source excerpts/);
    return { content: "result", tool_calls: [] };
  } }, [{ ...web, async execute() { return "source"; } }], { mode: "chat-plus", maxSteps: 2, contextTokens: 8192,
    tokenCounter: { kind: "heuristic", async count(text) { assert.ok(!text.includes(png)); return 10; } },
  });
  assert.equal(await agent.send("look up the image online", [image]), "result");
  const store = new SessionStore({ HARNESS_SESSIONS_DIR: dir });
  const session = newSession();
  session.context = agent.history.slice(1);
  store.save(dir, session, []);
  const restored = store.load(dir, session.id);
  assert.ok(!JSON.stringify(restored).includes(png));
  assert.match(restored.context[0]!.content!, /недоступны/);
  assert.equal(agent.history[1]?.images?.length, 1);
});

test("failed image requests do not break the next text turn", async () => {
  const agent = new Agent({ name: "text", async chat(messages) {
    if (messages.some((message) => message.images)) throw new Error("Unsupported image input");
    return { content: "ok", tool_calls: [] };
  } }, []);
  await assert.rejects(agent.send("что это?", [image]), /Vision/);
  assert.equal(await agent.send("question"), "ok");
});

test("large images stream with exact JSON and Content-Length on both protocols and on retry", async (t) => {
  const dataUrl = `data:image/png;base64,${"a".repeat(330_000)}==`;
  const attachment = { dataUrl, bytes: 247_500, name: "private-filename.png" };
  const text = "Проверь 🌞";
  const requests: boolean[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.ok(init?.body instanceof ReadableStream);
    const wire = await new Response(init.body).text();
    assert.equal(new Headers(init.headers).get("content-length"), String(Buffer.byteLength(wire)));
    assert.ok(!wire.includes(attachment.name));
    const body = JSON.parse(wire);
    requests.push(body.stream);
    if (url.endsWith("/responses")) {
      assert.equal(body.input[0].content[0].text, text);
      assert.equal(body.input[0].content[1].image_url, dataUrl);
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
    }
    assert.equal(body.messages[0].content[0].text, text);
    assert.equal(body.messages[0].content[1].image_url.url, dataUrl);
    if (body.stream) return new Response("broken SSE", { status: 500 });
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  });
  const opts = { baseUrl: "https://example.org/v1", model: "fixture" };
  for (const provider of [createOpenAICompatProvider(opts), createResponsesProvider(opts)]) {
    assert.equal((await provider.chat([{ role: "user", content: text, images: [attachment] }], [])).content, "ok");
  }
  assert.deepEqual(requests, [true, false, true]);
});

test("a tight context drops older images but never silently drops the current image", async () => {
  let calls = 0;
  const agent = new Agent({ name: "vision", async chat(messages) {
    calls++;
    assert.equal(messages.filter((message) => message.images?.length).length, 1);
    assert.deepEqual(messages.at(-1)?.images, [image]);
    return { content: "ok", tool_calls: [] };
  } }, [], { contextTokens: 1800 });
  assert.equal(await agent.send("first", [image]), "ok");
  assert.equal(await agent.send("second", [image]), "ok");
  assert.match(agent.history[1]!.content!, /недоступны/);
  assert.match(await agent.send("third", [image, image]), /Контекст переполнен/);
  assert.equal(calls, 2);
  assert.equal(agent.history.at(-2)?.content, "second");
});
