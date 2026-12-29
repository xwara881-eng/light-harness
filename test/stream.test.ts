import test from "node:test";
import assert from "node:assert/strict";
import { parseSSE } from "../src/llm/sse.ts";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>) {
  const msgs: Array<{ event?: string; data: string }> = [];
  for await (const m of parseSSE(stream)) msgs.push(m);
  return msgs;
}

test("два сообщения в одном чанке", async () => {
  const msgs = await collect(streamOf(['data: {"a":1}\n\ndata: {"b":2}\n\n']));
  assert.deepEqual(msgs, [{ data: '{"a":1}' }, { data: '{"b":2}' }]);
});

test("сообщение порвано между чанками", async () => {
  const msgs = await collect(streamOf(['data: {"hel', 'lo": "world"}\n\ndata: [DONE]\n\n']));
  assert.deepEqual(msgs, [{ data: '{"hello": "world"}' }, { data: "[DONE]" }]);
});

test("event-поле и многострочный data", async () => {
  const msgs = await collect(streamOf(["event: update\ndata: line1\ndata: line2\n\n"]));
  assert.deepEqual(msgs, [{ event: "update", data: "line1\nline2" }]);
});

test("комментарии и пустые строки игнорируются", async () => {
  const msgs = await collect(streamOf([": keep-alive\n\ndata: x\n\n"]));
  assert.deepEqual(msgs, [{ data: "x" }]);
});

test("хвост без финальной пустой строки", async () => {
  const msgs = await collect(streamOf(["data: tail"]));
  assert.deepEqual(msgs, [{ data: "tail" }]);
});

test("сервер с \\r\\n\\r\\n в качестве разделителя событий", async () => {
  const msgs = await collect(streamOf(['data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n']));
  assert.deepEqual(msgs, [{ data: '{"a":1}' }, { data: '{"b":2}' }]);
});

test("\\r\\n, разорванный между чанками, тоже нормализуется", async () => {
  const msgs = await collect(streamOf(['data: {"a":1}\r', '\n\r\ndata: [DONE]\r\n\r\n']));
  assert.deepEqual(msgs, [{ data: '{"a":1}' }, { data: "[DONE]" }]);
});
test("CR-only SSE and mixed line endings work across chunk boundaries", async () => {
  const msgs = await collect(streamOf(['data: one\r', '\rdata: two\r\n', '\rdata: three\n\n']));
  assert.deepEqual(msgs, [{ data: "one" }, { data: "two" }, { data: "three" }]);
});

test("stopping after terminal SSE event cancels an open body", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); },
    cancel() { cancelled = true; },
  });
  for await (const event of parseSSE(stream)) { assert.equal(event.data, "[DONE]"); break; }
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});
