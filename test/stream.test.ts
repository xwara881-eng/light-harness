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
  const msgs = await collect(
    streamOf(['data: {"hel', 'lo": "world"}\n\ndata: [DONE]\n\n']),
  );
  assert.deepEqual(msgs, [{ data: '{"hello": "world"}' }, { data: "[DONE]" }]);
});

test("event-поле и многострочный data", async () => {
  const msgs = await collect(
    streamOf(["event: update\ndata: line1\ndata: line2\n\n"]),
  );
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
  const msgs = await collect(
    streamOf(['data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n']),
  );
  assert.deepEqual(msgs, [{ data: '{"a":1}' }, { data: '{"b":2}' }]);
});

test("\\r\\n, разорванный между чанками, тоже нормализуется", async () => {
  const msgs = await collect(
    streamOf(['data: {"a":1}\r', "\n\r\ndata: [DONE]\r\n\r\n"]),
  );
  assert.deepEqual(msgs, [{ data: '{"a":1}' }, { data: "[DONE]" }]);
});

test("SSE: CR-only event delimiters and trailing payload spaces are retained", async () => {
  assert.deepEqual(await collect(streamOf(["data: x\r", "\rdata: y\r\r"])), [
    {data:"x"},{data:"y"},
  ]);
  assert.deepEqual(await collect(streamOf(["data: trailing  "])), [{data:"trailing  "}]);
});

test("SSE: mixed CR/CRLF/LF delimiters split across multiple chunks", async () => {
  assert.deepEqual(await collect(streamOf(["data: a\r","\n\r","data: b\r\n","\n"])), [
    {data:"a"},{data:"b"},
  ]);
});

test("SSE: UTF-8 bytes split across chunks are decoded without loss", async () => {
  const enc=new TextEncoder(), bytes=enc.encode("data: кириллица🙂\n\n");
  const stream=new ReadableStream<Uint8Array>({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b)); c.close();}});
  assert.deepEqual(await collect(stream),[{data:"кириллица🙂"}]);
});

test("SSE: EOF flush handles an incomplete UTF-8 sequence deterministically", async () => {
  const enc=new TextEncoder();
  const stream=new ReadableStream<Uint8Array>({start(c){c.enqueue(enc.encode("data: x"));c.enqueue(Uint8Array.of(0xd0));c.close();}});
  assert.deepEqual(await collect(stream),[{data:"x\uFFFD"}]);
});
