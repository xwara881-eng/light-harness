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
  let trailingCR = false;
  let eof = false;
  // Normalize only the incoming text; preserve a trailing CR until the next
  // chunk so split CRLF is one newline, while bare CR is valid SSE too.
  const normalize = (text: string, last = false): string => {
    if (trailingCR) text = "\r" + text;
    trailingCR = !last && text.endsWith("\r");
    if (trailingCR) text = text.slice(0, -1);
    return text.replace(/\r\n|\r/g, "\n");
  };
  try {
    while (!eof) {
      const { done, value } = await reader.read();
      eof = done;
      buf += normalize(done ? decoder.decode() : decoder.decode(value, { stream: true }), done);
      let idx = buf.indexOf("\n\n");
      while (idx !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const msg = parseEventBlock(raw);
        if (msg) yield msg;
        idx = buf.indexOf("\n\n");
      }
    }
    if (buf.trim()) {
      const msg = parseEventBlock(buf);
      if (msg) yield msg;
    }
  } finally {
    // Consumers stop on a terminal event even when the server keeps the
    // connection open. Release the body, not just its reader lock.
    if (!eof) void reader.cancel().catch(() => {});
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