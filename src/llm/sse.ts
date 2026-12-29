// Минималистичный парсер Server-Sent Events поверх ReadableStream.
// Выдаёт сообщения {event?, data}; комментарии (:…) и пустые блоки пропускает.

export interface SSEMessage {
  event?: string;
  data: string;
}

export async function* parseSSE(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<SSEMessage> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let previousCR = false;
  function append(text: string): void {
    if (!text) return;
    // CR, LF and CRLF are all SSE line terminators. A CR at the end of
    // a chunk is already a newline; swallow exactly one following LF.
    const normalized = previousCR && text.startsWith("\n") ? text.slice(1) : text;
    previousCR = text.endsWith("\r");
    buf += normalized.replace(/\r\n?/g, "\n");
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      append(done ? decoder.decode() : decoder.decode(value, { stream: true }));
      let idx = buf.indexOf("\n\n");
      while (idx !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const msg = parseEventBlock(raw);
        if (msg) yield msg;
        idx = buf.indexOf("\n\n");
      }
      if (done) break;
    }
    // Preserve payload whitespace for a compatible EOF-terminated event.
    if (buf) {
      const msg = parseEventBlock(buf);
      if (msg) yield msg;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseEventBlock(raw: string): SSEMessage | null {
  const dataLines: string[] = [];
  let event: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      let d = line.slice(5);
      if (d.startsWith(" ")) d = d.slice(1);
      dataLines.push(d);
    }
    // иные поля (id:, retry:) игнорируем
  }
  if (!dataLines.length) return null;
  const msg: SSEMessage = { data: dataLines.join("\n") };
  if (event) msg.event = event;
  return msg;
}
