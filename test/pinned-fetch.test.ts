import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fetchPinned } from "../src/tools/pinned-fetch.ts";

test("pinned HTTP uses the checked address while preserving the requested Host", async (t) => {
  let receivedHost: string | undefined;
  const server = createServer((request, response) => {
    receivedHost = request.headers.host;
    if (request.url === "/empty") {
      response.statusCode = 204;
      response.end();
      return;
    }
    response.setHeader("content-type", "text/plain");
    response.end("pinned-response");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const hostname = "dns-rebinding-check.invalid";
  const response = await fetchPinned(`http://${hostname}:${address.port}/resource`, {}, [
    { address: "127.0.0.1", family: 4 },
  ]);

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "pinned-response");
  assert.equal(receivedHost, `${hostname}:${address.port}`);

  const empty = await fetchPinned(`http://${hostname}:${address.port}/empty`, {}, [
    { address: "127.0.0.1", family: 4 },
  ]);
  assert.equal(empty.status, 204);
  assert.equal(await empty.text(), "");
});

test("pinned HTTP aborts a response body that is still being read", async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("partial");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const controller = new AbortController();
  const response = await fetchPinned(`http://body-abort-check.invalid:${address.port}/`, {
    signal: controller.signal,
  }, [{ address: "127.0.0.1", family: 4 }]);
  const reading = response.text();
  await delay(20);
  controller.abort();
  await assert.rejects(reading, (error: Error) => error.name === "AbortError");
});

test("checked address remains authoritative even with NODE_USE_ENV_PROXY", async (t) => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  let proxyHits = 0;
  const proxy = createServer((_req, res) => { proxyHits++; res.end("proxy-not-target"); });
  const target = createServer((_req, res) => res.end("direct-target"));
  proxy.listen(0, "127.0.0.1"); target.listen(0, "127.0.0.1");
  await Promise.all([once(proxy, "listening"), once(target, "listening")]);
  t.after(() => { proxy.closeAllConnections(); target.closeAllConnections(); proxy.close(); target.close(); });
  const p = proxy.address(), d = target.address();
  assert.ok(p && typeof p === "object" && d && typeof d === "object");
  const url = `http://127.0.0.1:${p.port}`;
  const moduleUrl = new URL("../src/tools/pinned-fetch.ts", import.meta.url).href;
  const code = `import {fetchPinned} from ${JSON.stringify(moduleUrl)}; const result=await fetchPinned('http://pinned-fixture.invalid:${d.port}/',{},[{address:'127.0.0.1',family:4}]); console.log(await result.text());`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], {
    timeout: 5000,
    env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: url, http_proxy: url, NO_PROXY: "", no_proxy: "" },
  });
  assert.equal(stdout.trim(), "direct-target");
  assert.equal(proxyHits, 0);
});
