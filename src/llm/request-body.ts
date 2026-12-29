import type { ChatMessage } from "../types.ts";

const STREAM_THRESHOLD = 256 * 1024;
const CHUNK_CHARS = 64 * 1024;
const NEEDS_JSON_ENCODING = /[^\x20-\x21\x23-\x5b\x5d-\x7e]/;

/** Preserve the JSON wire format and avoid materializing a second copy of large image data. */
export function jsonRequest(body: object, messages: readonly ChatMessage[]): {
  body: string | ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
  duplex?: "half";
} {
  const attachments = messages.flatMap(message => message.images?.map(image => image.dataUrl) ?? []);
  const size = attachments.reduce((sum, data) => sum + data.length, 0);
  if (size < STREAM_THRESHOLD) return { body: JSON.stringify(body) };

  // Only the small JSON envelope is serialized at once. The image parts
  // preserve their order and are encoded a chunk at a time under backpressure.
  const marker = `__lh_image_${crypto.randomUUID()}__`;
  const values: { data: string; needsEncoding: boolean }[] = [];
  const envelope = JSON.stringify(body, (key, value: unknown) => {
    if ((key !== "url" && key !== "image_url") || typeof value !== "string" || !attachments.includes(value)) return value;
    values.push({ data: value, needsEncoding: NEEDS_JSON_ENCODING.test(value) });
    return marker;
  });
  const segments = envelope.split(marker);
  function* imageChunks(value: (typeof values)[number]): Generator<string> {
    const { data, needsEncoding } = value;
    for (let offset = 0; offset < data.length; offset += CHUNK_CHARS) {
      const slice = data.slice(offset, offset + CHUNK_CHARS);
      yield needsEncoding ? JSON.stringify(slice).slice(1, -1) : slice;
    }
  }
  function* chunks(): Generator<string> {
    for (const [index, segment] of segments.entries()) {
      if (segment) yield segment;
      const value = values[index];
      if (value) yield* imageChunks(value);
    }
  }

  let length = Buffer.byteLength(envelope) - marker.length * values.length;
  for (const value of values) {
    if (!value.needsEncoding) length += value.data.length;
    else for (const chunk of imageChunks(value)) length += Buffer.byteLength(chunk);
  }
  const pending = chunks();
  return {
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = pending.next();
        if (next.done) controller.close();
        else controller.enqueue(Buffer.from(next.value));
      },
      cancel() { pending.return(undefined); },
    }),
    duplex: "half",
    headers: { "content-length": String(length) },
  };
}
