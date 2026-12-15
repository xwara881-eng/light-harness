import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { Agent } from "../src/agent/loop.ts";
import { changeConfirmPolicy, confirmationGate, confirmRule, resolveConfirmPolicy } from "../src/confirm.ts";
import { createMockProvider, textResponse, toolCallResponse } from "../src/llm/mock.ts";
import { modeTools } from "../src/tools/registry.ts";
import { loadConfig } from "../src/ui/config.ts";
import { startTui } from "../src/ui/tui.ts";
import { newSession, SessionStore } from "../src/ui/sessions.ts";
import type { ProviderResponse } from "../src/types.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "harness-confirm-modes-"));
  const original = process.cwd();
  t.after(() => {
    if (process.cwd() === dir) process.chdir(original);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function watchOutput(stream: NodeJS.ReadableStream) {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => { text += chunk; });
  return {
    get text() { return text; },
    async waitFor(token: string, offset = 0) {
      const signal = AbortSignal.timeout(6000);
      while (!text.slice(offset).includes(token)) {
        await once(stream, "data", { signal }).catch(() => assert.fail(`Missing ${token} in ${text.slice(-900)}`));
      }
    },
  };
}

async function terminal(t: TestContext, script: ProviderResponse[], extra: Record<string, string> = {}) {
  const dir = workspace(t);
  process.chdir(dir);
  const stdin = new PassThrough(), stdout = new PassThrough();
  const output = watchOutput(stdout);
  const env = { HARNESS_PROVIDER: "mock", HARNESS_MODE: "high", HARNESS_CONFIG: join(dir, "config.json"),
    HARNESS_SAVE_SESSIONS: "0", HARNESS_MOCK_SCRIPT: JSON.stringify(script), ...extra };
  const exited = Promise.withResolvers<void>();
  let exits = 0;
  await startTui({ stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    env, onExit() { exits++; exited.resolve(); } });
  t.after(() => {
    if (!exits) stdin.write("\x04");
    stdin.end();
  });
  return { dir, env, output, stdin, exited: exited.promise, get exits() { return exits; } };
}

test("presets, env override, custom rules and invalid settings", () => {
  const initial = resolveConfirmPolicy({}, {});
  assert.equal(confirmRule(initial, "run_shell"), "ask");
  assert.equal(confirmRule(initial, "edit_file"), "allow");
  assert.equal(confirmRule({ mode: "edits" }, "write_file"), "ask");
  assert.equal(confirmRule({ mode: "manual" }, "read_file"), "ask");
  assert.equal(confirmRule({ mode: "read-only" }, "web_search"), "deny");
  assert.equal(confirmRule({ mode: "read-only" }, "list_dir"), "allow");
  const policy = resolveConfirmPolicy({ confirmMode: "auto" }, { HARNESS_CONFIRM: "manual" });
  const edits = changeConfirmPolicy(policy, ["write_file", "allow"])!;
  const restricted = changeConfirmPolicy(edits, ["run_shell", "deny"])!;
  const auto = changeConfirmPolicy(restricted, ["auto"])!;
  assert.equal(confirmRule(auto, "run_shell"), "allow");
  assert.equal(confirmRule(auto, "future_tool"), "ask");
  const custom = changeConfirmPolicy(auto, ["custom"])!;
  assert.equal(confirmRule(custom, "write_file"), "allow");
  assert.equal(confirmRule(custom, "run_shell"), "deny");
  assert.equal(confirmRule(custom, "web_search"), "ask");
  assert.deepEqual(changeConfirmPolicy(custom, ["reset"]), initial);
  assert.equal(changeConfirmPolicy(custom, ["run_shell", "invalid"]), undefined);
  assert.equal(changeConfirmPolicy(custom, ["__proto__", "allow"]), undefined);
  assert.equal(resolveConfirmPolicy({}, { HARNESS_CONFIRM: "invalid" }).mode, "manual");
});

test("TUI default shell gate shows long commands, retries invalid input and refuses an empty answer", async (t) => {
  const command = `echo ${"x".repeat(210)} END-OF-COMMAND > denied.txt`;
  const { stdin, output, dir } = await terminal(t, [
    toolCallResponse("run_shell", { command }, "a"),
    toolCallResponse("run_shell", { command }, "b"),
    toolCallResponse("run_shell", { command: "echo ok > allowed.txt" }, "c"),
    textResponse("ход завершён"),
  ]);
  stdin.write("выполни\r");
  await output.waitFor("выполнить? run_shell");
  assert.match(output.text, /END-OF-COMMAND/);
  assert.equal(existsSync(join(dir, "denied.txt")), false);
  stdin.write("мимо\r");
  await output.waitFor("введите да или нет");
  const start = output.text.length;
  stdin.write("\r");
  await output.waitFor("allowed.txt", start);
  assert.equal(existsSync(join(dir, "denied.txt")), false);
  assert.equal(existsSync(join(dir, "allowed.txt")), false);
  stdin.write("да\r");
  await output.waitFor("ход завершён");
  assert.match(readFileSync(join(dir, "allowed.txt"), "utf8"), /ok/);
  assert.equal(existsSync(join(dir, "denied.txt")), false);
});

test("TUI prompts separately for batched edits, preserves a draft and ignores pasted tool instructions as answers", async (t) => {
  const { stdin, output, dir } = await terminal(t, [{ content: null, tool_calls: [
    { name: "write_file", id: "one", arguments: { path: "first.txt", content: "one" } },
    { name: "write_file", id: "two", arguments: { path: "second.txt", content: "two" } },
  ] }, textResponse("готово")], { HARNESS_CONFIRM: "edits", HARNESS_MOCK_DELAY: "75" });
  stdin.write("сделай\rмой черновик");
  await output.waitFor("выполнить? write_file");
  stdin.write("/confirm auto\r");
  await output.waitFor("введите да или нет");
  stdin.write("yes\r");
  await output.waitFor("second.txt");
  assert.equal(readFileSync(join(dir, "first.txt"), "utf8"), "one");
  const mark = output.text.length;
  stdin.write("нет\r");
  await output.waitFor("готово", mark);
  assert.match(output.text.slice(mark), /мой черновик/);
  assert.equal(existsSync(join(dir, "second.txt")), false);
});

for (const [key, event] of [["Ctrl+C", "\x03"], ["Esc", "\x1b"], ["EOF", ""]]) {
  test(`TUI ${key} during confirmation never runs the action`, { timeout: 9000 }, async (t) => {
    const { dir, stdin, output, exited } = await terminal(t, [
      toolCallResponse("write_file", { path: "bad.txt", content: "bad" }), textResponse("продолжение"),
    ], { HARNESS_CONFIRM: "manual" });
    stdin.write("проверка\r");
    await output.waitFor("выполнить? write_file");
    if (event) {
      stdin.write(event);
      await output.waitFor("прервано");
      stdin.write("другой вопрос\r");
      await output.waitFor("продолжение");
    } else {
      stdin.end();
      await exited;
    }
    assert.equal(existsSync(join(dir, "bad.txt")), false);
  });
}

test("TUI /resume after a terminal restart restores completed actions once", async t => {
  const dir = workspace(t);
  process.chdir(dir);
  const env = { HARNESS_PROVIDER: "mock", HARNESS_MODE: "high", HARNESS_CONFIG: join(dir, "config.json"),
    HARNESS_SESSIONS_DIR: join(dir, "sessions"), HARNESS_MOCK_SCRIPT: JSON.stringify([textResponse("работа завершена")]) };
  const store = new SessionStore(env);
  const session = newSession();
  session.title = "проект";
  session.turns.push({ prompt: "закончи проект", state: "running", resumable: true, events: [
    {type:"tool_call", id:"a", name:"write_file", arguments:JSON.stringify({path:"repeated.txt",content:"bad"})},
    {type:"tool_result", id:"a", name:"write_file", ok:true, result:"записано"},
  ] });
  store.save(dir,session,[]);
  const stdin = new PassThrough(), stdout = new PassThrough(), output = watchOutput(stdout);
  t.after(() => { stdin.end(); });
  await startTui({ stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream, env, onExit() {} });
  stdin.write("/resume\r");
  await output.waitFor("работа завершена");
  const saved = store.load(dir, session.id);
  assert.equal(saved.turns.length, 1);
  assert.equal(saved.turns[0]!.state,"done");
  assert.equal(saved.context.filter(m=>m.role==="tool" && m.content==="записано").length,1);
  assert.equal(existsSync(join(dir,"repeated.txt")), false);
});

test("Alt+C opens Confirm Modes and applies the filtered choice", async (t) => {
  const { env, output, stdin } = await terminal(t, []);
  stdin.write("\x1bc");
  await output.waitFor("Confirm Modes");
  stdin.write("manual\r");
  await output.waitFor("Подтверждения · manual");
  assert.equal(loadConfig(env).confirmMode, "manual");
  stdin.write("/confirm write_file\r");
  await output.waitFor("Правило · write_file");
  stdin.write("deny\r");
  await output.waitFor("Подтверждения · custom");
  assert.equal(loadConfig(env).confirmRules?.write_file, "deny");
});

test("TUI custom menu saves a deny rule, persists through mode changes and never prompts for denied tools", async (t) => {
  const { dir, env, output, stdin } = await terminal(t, [
    toolCallResponse("run_shell", { command: "echo nope > bad.txt" }), textResponse("завершено"),
  ]);
  stdin.write("/settings\r\x1b[F\r");
  await output.waitFor("Confirm Modes");
  stdin.write("\x1b[F\r");
  await output.waitFor("Свои правила");
  stdin.write("\r");
  await output.waitFor("Правило · run_shell");
  stdin.write("\x1b[F\r");
  assert.equal(loadConfig(env).confirmMode, undefined);
  stdin.write("\x1b[F\r");
  await output.waitFor("Подтверждения · custom");
  stdin.write("/mode normal\r/mode high\rзапусти\r");
  await output.waitFor("завершено");
  assert.equal(confirmRule(resolveConfirmPolicy(loadConfig(env), {}), "run_shell"), "deny");
  assert.doesNotMatch(output.text, /выполнить\?/);
  assert.match(output.text, /запрещён настройками/);
  assert.equal(existsSync(join(dir, "bad.txt")), false);
});

test("read-only rejects a repaired write and lets the agent keep reading", async (t) => {
  const dir = workspace(t);
  const provider = createMockProvider([
    toolCallResponse("write_file", '{"path":"bad.txt","content":"bad",}', "one"),
    toolCallResponse("list_dir", {}, "two"), textResponse("ok"),
  ]);
  const agent = new Agent(provider, modeTools("high"), {
    mode: "high", cwd: dir,
    confirm: confirmationGate(() => ({ mode: "read-only" }), async () => assert.fail("unexpected prompt")),
  });
  assert.equal(await agent.send("task"), "ok");
  assert.match(agent.history.find((m) => m.tool_call_id === "one")!.content!, /запрещён/);
  assert.doesNotMatch(agent.history.find((m) => m.tool_call_id === "two")!.content!, /запрещён/);
  assert.equal(existsSync(join(dir, "bad.txt")), false);
});

test("plain CLI: custom confirmation, then EOF during a second request", { timeout: 12000 }, async (t) => {
  const dir = workspace(t);
  const env = { ...process.env, HARNESS_PROVIDER: "mock", HARNESS_MODE: "normal", HARNESS_CONFIRM: "auto",
    HARNESS_CONFIG: join(dir, "config.json"), HARNESS_MOCK_SCRIPT: JSON.stringify([
      toolCallResponse("write_file", { path: "allowed.txt", content: "1" }, "one"),
      toolCallResponse("write_file", { path: "denied.txt", content: "2" }, "two"), textResponse("готово"),
    ]) };
  const proc = spawn(process.execPath, [cli, "--plain"], { cwd: dir, env });
  t.after(() => { if (proc.exitCode === null) proc.kill(); });
  const closed = once(proc, "close");
  const output = watchOutput(proc.stdout);
  proc.stdin.write("/confirm write_file ask\nfirst\n");
  await output.waitFor("выполнить?");
  assert.equal(existsSync(join(dir, "allowed.txt")), false);
  const mark = output.text.length;
  proc.stdin.write("YES\n");
  await output.waitFor("выполнить?", mark);
  proc.stdin.end();
  assert.equal((await closed)[0], 0);
  assert.equal(readFileSync(join(dir, "allowed.txt"), "utf8"), "1");
  assert.equal(existsSync(join(dir, "denied.txt")), false);
  assert.equal(existsSync(env.HARNESS_CONFIG), false);
  const single = spawnSync(process.execPath, [cli, "--plain"], { cwd: dir,
    env: { ...env, HARNESS_CONFIRM: "manual" }, encoding: "utf8", input: "request\n", timeout: 5000 });
  assert.equal(single.status, 0);
  assert.match(single.stdout, /отклонён|отменён пользователем/);
});
