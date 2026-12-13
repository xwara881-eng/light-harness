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
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      // Серверы шлют события и через \r\n\r\n: нормализуем переносы, иначе
      // блоки не распознаются и поток «молча» отдаёт пустой ответ.
      buf = buf.replaceAll("\r\n", "\n");
      let idx = buf.indexOf("\n\n");
      while (idx !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const msg = parseEventBlock(raw);
        if (msg) yield msg;
        idx = buf.indexOf("\n\n");
      }
    }
    const tail = buf.trim();
    if (tail) {
      const msg = parseEventBlock(tail);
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
