import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

export interface PinnedAddress {
  address: string;
  family: number;
}

/** HTTP(S) request that uses only the DNS addresses already checked by caller. */
export function fetchPinned(
  input: string,
  init: RequestInit,
  resolvedAddresses: readonly PinnedAddress[],
): Promise<Response> {
  const url = new URL(input);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(new Error(`недопустимый протокол: ${url.protocol}`));
  }
  if (!resolvedAddresses.length) return Promise.reject(new Error(`нет проверенного адреса: ${url.hostname}`));
  if (init.signal?.aborted) return Promise.reject(abortError());

  const lookup = ((
    _hostname: string,
    options: number | { all?: boolean; family?: number },
    callback: (...args: any[]) => void,
  ): void => {
    const family = typeof options === "number" ? options : options.family;
    const matching = family
      ? resolvedAddresses.filter((address) => address.family === family)
      : resolvedAddresses;
    if (!matching.length) {
      callback(Object.assign(new Error("нет проверенного адреса указанного семейства"), { code: "ENOTFOUND" }));
      return;
    }
    if (typeof options === "object" && options.all) callback(null, matching.map((address) => ({ ...address })));
    else callback(null, matching[0]!.address, matching[0]!.family);
  }) as (...args: any[]) => void;

  const body = init.body === undefined || init.body === null
    ? undefined
    : typeof init.body === "string"
      ? Buffer.from(init.body)
      : init.body instanceof Uint8Array
        ? Buffer.from(init.body)
        : init.body instanceof ArrayBuffer
          ? Buffer.from(init.body)
          : undefined;
  if (init.body !== undefined && init.body !== null && !body) {
    return Promise.reject(new Error("неподдерживаемое тело HTTP-запроса"));
  }

  const headers = new Headers(init.headers);
  if (body && !headers.has("content-length")) headers.set("content-length", String(body.byteLength));
  const options = {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port || undefined,
    method: init.method ?? "GET",
    path: `${url.pathname}${url.search}`,
    headers: Object.fromEntries(headers.entries()),
    // Do not reuse the global HTTP agent: Node may give it an environment
    // proxy which resolves the target again, bypassing our checked lookup.
    // A one-shot direct agent also prevents pooling a socket from a different
    // DNS check. TLS still validates the original hostname.
    agent: false as const,
    lookup,
    ...(init.signal ? { signal: init.signal } : {}),
  };
  const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let incomingResponse: import("node:http").IncomingMessage | undefined;
    const removeAbortListener = (): void => init.signal?.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      request.destroy();
      incomingResponse?.destroy(abortError());
      if (!settled) {
        settled = true;
        removeAbortListener();
        reject(abortError());
      }
    };
    const request = requestFn(options, (incoming) => {
      incomingResponse = incoming;
      if (settled) {
        incoming.destroy();
        return;
      }
      settled = true;
      const code = incoming.statusCode ?? 200;
      const noBody = code === 204 || code === 205 || code === 304;
      const stream = noBody ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      if (noBody) incoming.resume();
      incoming.once("end", removeAbortListener);
      incoming.once("close", removeAbortListener);
      incoming.once("error", removeAbortListener);
      try {
        resolve(new Response(stream, {
          status: code,
          statusText: incoming.statusMessage ?? "",
          headers: new Headers(Object.entries(incoming.headers).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value]])),
        }));
      } catch (error) {
        removeAbortListener();
        incoming.destroy();
        reject(error);
      }
    });
    request.once("error", (error) => {
      if (settled) return;
      settled = true;
      removeAbortListener();
      reject(error);
    });
    if (init.signal) {
      init.signal.addEventListener("abort", onAbort, { once: true });
      if (init.signal.aborted) onAbort();
    }
    if (body && !settled) request.write(body);
    if (!settled) request.end();
  });
}

function abortError(): Error {
  const error = new Error("операция отменена");
  error.name = "AbortError";
  return error;
}
