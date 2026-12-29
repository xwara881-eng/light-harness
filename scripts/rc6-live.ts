import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { Agent, isToolEvent, type ToolEvent } from "../src/agent/loop.ts";
import { readImage } from "../src/images.ts";
import { createOpenAICompatProvider } from "../src/llm/openai.ts";
import { writeFileTool } from "../src/tools/fs.ts";
import { createWebSearchTool } from "../src/tools/web.ts";

const baseUrl = process.env.HARNESS_BASE_URL ?? "http://127.0.0.1:1234/v1";
const endpoint = new URL(baseUrl);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname), "RC.6 live tests require a local model endpoint");
const model = process.env.HARNESS_MODEL;
assert.ok(model, "Set HARNESS_MODEL to the exact model ID exposed by the local server");
const provider = createOpenAICompatProvider({ baseUrl, model, apiKey: process.env.HARNESS_API_KEY, temperature: 0, maxTokens: 192 });
const timeout = 120_000;

test(`live ${model}: write_file and /resume through the real tool-call protocol`, { timeout }, async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "lh-rc6-live-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const output = path.join(cwd, "live.txt");
  const events: ToolEvent[] = [];
  let first = true;
  const agent = new Agent({
    name: provider.name,
    chat(messages, tools, options) {
      const required = first;
      first = false;
      return provider.chat(messages, required ? tools : [], { ...options, toolChoice: required ? "required" : undefined });
    },
  }, [writeFileTool], {
    cwd, maxSteps: 3, signal: AbortSignal.timeout(timeout - 1000),
    systemPrompt: "Use the tool when asked to write a file. Follow the specified path and contents exactly. After a tool result, reply with one short sentence.",
    onEvent(event) { if (isToolEvent(event)) events.push(event); },
  });
  const request = 'Call write_file with path "live.txt" and content "RC6 LIVE".';
  await agent.send(request);
  assert.equal(readFileSync(output, "utf8"), "RC6 LIVE");
  assert.ok(events.some(e => e.type === "tool_started"));
  writeFileSync(output, "edited after interruption");
  agent.reset();
  first = true;
  const split = events.length;
  await agent.send(request, [], events.slice());
  assert.equal(readFileSync(output, "utf8"), "edited after interruption");
  assert.ok(!events.slice(split).some(e => e.type === "tool_started"));
  assert.ok(events.slice(split).some(e => e.type === "tool_result" && e.result.includes("до /resume")), "Real model requested the same action and received its journal result");
});

test(`live ${model}: forced source read, evidence and final answer`, { timeout }, async () => {
  const url = "https://example.org/rc6-report";
  const web = createWebSearchTool({ lookupImpl: async () => [{ address: "93.184.215.14", family: 4 }],
    fetchImpl: async () => new Response(`<article><p>${"Background text. ".repeat(340)}</p><p>The solar share was 17.25%.</p></article>`,
      { headers: { "content-type": "text/html" } }) });
  const agent = new Agent(provider, [web], { mode: "chat-plus", maxSteps: 2, signal: AbortSignal.timeout(timeout - 1000) });
  const answer = await agent.send(`Open ${url}. Report the solar share as a percentage and cite that source URL.`);
  assert.match(answer, /17[.,]25\s*%/);
  assert.ok(answer.includes(url), answer);
  assert.doesNotMatch(answer, /\[Проверка источников\]/);
});

function redPng(): Buffer {
  const chunk = (type: string, data = Buffer.alloc(0)) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const size = 288;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  const stride = 1 + size * 3;
  const pixels = Buffer.alloc(stride * size);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) pixels[row * stride + 1 + col * 3] = 255;
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })), chunk("IEND")]);
}

test(`live ${model}: large image upload and visual follow-up`, { timeout, skip: process.env.HARNESS_RC6_VISION !== "1" }, async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "lh-rc6-vision-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const file = path.join(cwd, "fixture.png");
  writeFileSync(file, redPng());
  const image = readImage(file, cwd);
  assert.ok(image.dataUrl.length > 256 * 1024);
  const agent = new Agent(provider, [], { signal: AbortSignal.timeout(timeout - 1000), systemPrompt: "Answer visual questions in English with a single word." });
  assert.match(await agent.send("What is the dominant color?", [image]), /\bred\b/i);
  assert.match(await agent.send("What was the color of the same image?"), /\bred\b/i);
});
