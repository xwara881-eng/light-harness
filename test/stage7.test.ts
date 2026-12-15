import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { newSession, SessionStore } from "../src/ui/sessions.ts";
import { startTui } from "../src/ui/tui.ts";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("session store isolates workspaces, redacts credentials, and recovers interrupted work", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lh-s7-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore({ HARNESS_SESSIONS_DIR: dir });
  const workspace = path.join(dir, "a");
  const other = path.join(dir, "b");
  const session = newSession();
  session.title = "task local-test-key";
  session.turns.push({
    prompt: "run task", state: "running",
    events: [{ type: "tool_result", id: "read1", name: "read_file", ok: true, result: "local-test-key" }],
  });
  store.save(workspace, session, ["local-test-key"]);
  const recovered = store.load(workspace, session.id);
  assert.equal(recovered.turns[0]?.state, "interrupted");
  assert.match(JSON.stringify(recovered), /\[скрыто\]/);
  assert.doesNotMatch(JSON.stringify(recovered), /local-test-key/);
  assert.deepEqual(store.list(other), []);
  assert.throws(() => store.load(other, session.id));
  assert.throws(() => store.remove(workspace, "../../outside"));
  const stale = store.load(workspace, session.id);
  session.title = "новое имя";
  store.save(workspace, session, []);
  assert.throws(() => store.save(workspace, stale, []), /другом окне/);
  const sub = readdirSync(dir, { withFileTypes: true }).find((it) => it.isDirectory())!;
  writeFileSync(path.join(dir, sub.name, session.id + ".json"), JSON.stringify(store.list(workspace)[0]) + "\n{");
  assert.throws(() => store.load(workspace, session.id));
  store.remove(workspace, session.id);
  assert.deepEqual(store.list(workspace), []);
});

test("TUI resumes a recorded tool result without performing its write again", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lh-s7-tui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "config.json");
  const env = {
    HARNESS_CONFIG: config,
    HARNESS_PROVIDER: "mock",
    HARNESS_MOCK_SCRIPT: JSON.stringify([
      { tool_calls: [{ id: "original", name: "write_file", arguments: '{"path":"marker.txt","content":"original"}' }] },
      { content: "первая задача выполнена" },
    ]),
  };
  const store = new SessionStore(env);
  async function terminal() {
    const stdin = Object.assign(new PassThrough(), { setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { columns: 112, rows: 35 });
    const chunks: string[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    await startTui({ stdin, stdout, env: { ...env }, onExit: () => {} });
    return { stdin, chunks };
  }
  const entry = path.join(dir, "marker.txt");
  const first = await terminal();
  first.stdin.write(`/workspace ${dir}\r`);
  await tick(100);
  first.stdin.write("Создай маркер\r");
  await tick(160);
  assert.equal(readFileSync(entry, "utf8"), "original");
  const id = store.list(dir)[0]!.id;
  assert.equal(store.load(dir, id).turns[0]?.state, "done");
  first.stdin.write("/exit\r");
  await tick(40);
  writeFileSync(entry, "changed independently");
  const second = await terminal();
  second.stdin.write(`/workspace ${dir}\r`);
  await tick(130);
  assert.match(second.chunks.join(""), /первая задача выполнена/);
  second.stdin.write("/tools last\r");
  await tick(80);
  assert.match(second.chunks.join(""), /записано 8 символов/);
  assert.equal(readFileSync(entry, "utf8"), "changed independently");
  second.stdin.write("/session rename Восстановленная задача\r");
  await tick(80);
  assert.equal(store.list(dir)[0]?.title, "Восстановленная задача");
  second.stdin.write("/session delete\r");
  await tick(80);
  assert.match(second.chunks.join(""), /Выберите сессию для удаления/);
  assert.equal(store.list(dir)[0]?.id, id, "открытие списка не удаляет сессию");
  second.stdin.write("\r");
  await tick(80);
  assert.equal(store.list(dir)[0]?.id, id, "выбор сессии ещё не удаляет её");
  second.stdin.write("\x1b[B\r");
  await tick(80);
  assert.deepEqual(store.list(dir), []);
  assert.equal(readFileSync(entry, "utf8"), "changed independently");
  second.stdin.write("/session off\r");
  await tick(80);
  second.stdin.write("черновик без истории\r");
  await tick(120);
  assert.deepEqual(store.list(dir), []);
  second.stdin.write("/session on\r");
  await tick(80);
  second.stdin.write("новый открытый запрос\r");
  await tick(120);
  const publicId = store.list(dir)[0]!.id;
  assert.deepEqual(store.load(dir, publicId).turns.map((turn) => turn.prompt), ["новый открытый запрос"]);
  second.stdin.write("/exit\r");
  await tick(40);
});
