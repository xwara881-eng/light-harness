// End-to-end tour of the 1.0 TUI in a disposable workspace.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startTui } from "../src/ui/tui.ts";
import { SessionStore } from "../src/ui/sessions.ts";

const mock = process.argv.includes("--mock");
const base = "http://127.0.0.1:1234";
const model = process.env.HARNESS_MODEL || "qwen3.5-2b";
if (!mock) {
  const response = await fetch(`${base}/api/v1/models`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`LM Studio model status: HTTP ${response.status}`);
  const { models } = await response.json();
  const entry = models.find((candidate) => candidate.key === model || candidate.id === model);
  if (!entry?.loaded_instances?.length && entry?.state !== "loaded" && entry?.loaded !== true) {
    throw new Error(`${model} is not loaded in LM Studio`);
  }
}

const originalDirectory = process.cwd();
const root = await mkdtemp(path.join(tmpdir(), "harness-poke-"));
const other = path.join(root, "second workspace");
const file = "poke-control.md";
const marker = "shell-marker.txt";
const timeoutMs = mock ? 3000 : 45000;
const stdin = Object.assign(new PassThrough(), { setRawMode() {} });
const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 35 });
const storeEnv = { HARNESS_CONFIG: path.join(root, "preferences.json") };
const store = new SessionStore(storeEnv);
let output = "";
let exitCode;
stdout.on("data", (chunk) => { output += chunk.toString().replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""); });

function tool(name, args) {
  return { tool_calls: [{ id: name, name, arguments: args }] };
}

const command = `echo poke-shell-ok > "${marker}"`;
const env = {
  ...storeEnv,
  HARNESS_PROVIDER: mock ? "mock" : "lmstudio",
  HARNESS_MODEL: mock ? "mock" : model,
  // run_shell is available in High; this tour accepts only its expected call.
  HARNESS_MODE: "high",
  ...(mock ? { HARNESS_MOCK_DELAY: "100", HARNESS_MOCK_SCRIPT: JSON.stringify([
    { content: "poke-ready" },
    tool("write_file", { path: file, content: "poke-original" }),
    tool("read_file", { path: file }), { content: "poke-read-ok" },
    tool("edit_file", { path: file, old_text: "poke-original", new_text: "poke-edited" }),
    { content: "poke-edit-ok" },
    tool("run_shell", { command }), { content: "poke-shell-done" },
    tool("read_file", { path: "missing-poke-file" }), { content: "poke-missing-ok" },
    { content: "should be cancelled" },
    { content: "poke-recovered" },
  ]) } : { HARNESS_BASE_URL: `${base}/v1` }),
};

async function until(check, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  throw new Error(`Timed out: ${label}`);
}

async function enter(text, rendered) {
  const start = output.length;
  stdin.write(`${text}\r`);
  await until(() => output.slice(start).includes(rendered), rendered);
  return output.slice(start);
}

async function turn(prompt, verify, expectedState = "done", cancel = false, confirmation) {
  const start = output.length;
  stdin.write(`${prompt}\r`);
  const record = () => {
    const latest = store.list(root)[0];
    if (!latest) return;
    const session = store.load(root, latest.id);
    const last = session.turns.at(-1);
    return last?.prompt === prompt && last.note !== "Прервано закрытием терминала" ? last : undefined;
  };
  if (cancel) {
    await until(() => output.slice(start).includes("Thinking"), "generation started");
    stdin.write("\x03");
  }
  if (confirmation) {
    await until(() => output.slice(start).includes(`выполнить? ${confirmation.tool}`), `${confirmation.tool} confirmation`);
    assert.ok(output.slice(start).includes(confirmation.command), "confirmation must show the expected command");
    stdin.write(`${confirmation.answer}\r`);
  }
  const last = await until(() => {
    const value = record();
    return value?.state !== "running" && value;
  }, prompt);
  assert.equal(last.state, expectedState, last.note);
  await verify(last.events);
  console.log(`PASS ${prompt}`);
}

function result(events, name, ok = true) {
  assert.ok(events.some((event) => event.type === "tool_result" && event.name === name && event.ok === ok), name);
}

let passed = false;
try {
  await mkdir(other);
  process.chdir(root);
  await startTui({ stdin, stdout, env, onExit: (code) => { exitCode = code; } });
  await until(() => output.includes("Light Harness"), "startup screen");
  await turn("Reply with poke-ready.", (events) => assert.ok(events.some((event) => event.type === "text_delta")));
  await turn(`Use write_file to put exactly poke-original in ${file}, then read_file to verify it.`, async (events) => {
    result(events, "write_file");
    result(events, "read_file");
    assert.equal((await readFile(file, "utf8")).trim(), "poke-original");
  });
  await turn(`Use edit_file on ${file} to replace poke-original with poke-edited.`, async (events) => {
    result(events, "edit_file");
    assert.match(await readFile(file, "utf8"), /^poke-edited\s*$/);
  });
  await turn(`Use run_shell with this exact command: ${command}`, async (events) => {
    result(events, "run_shell");
    assert.equal((await readFile(marker, "utf8")).trim(), "poke-shell-ok");
  }, "done", false, { tool: "run_shell", command, answer: "yes" });
  await turn("Call read_file on missing-poke-file and report its error.", (events) => result(events, "read_file", false));
  await turn("Write a long explanation of terminal rendering.", () => {}, "interrupted", true);
  await turn("Reply with poke-recovered.", (events) => assert.ok(events.some((event) => event.type === "text_delta")));
  if (!mock) {
    const otherModel = model === "qwen3.5-2b" ? "ornith-1.5-9b" : "qwen3.5-2b";
    const start = output.length;
    await enter("/model", "Select model");
    await until(() => output.slice(start).includes(otherModel), "model list from LM Studio");
    stdin.write("\x03");
    console.log(`PASS model catalog includes ${otherModel}`);
  }
  await enter("/mode minimal", "Minimal");
  await enter("/mode high", "High");
  await enter("/mode normal", "Normal");
  await enter("/sessions", "Select session");
  stdin.write("\x03");
  await enter(`/workspace ${other}`, "сессия сброшена");
  assert.equal(store.list(other).length, 0);
  await enter(`/workspace ${root}`, "сессия возобновлена");
  assert.equal(store.list(root).length, 1);
  stdin.write("/exit\r");
  await until(() => exitCode === 0, "/exit");
  console.log("PASS modes, session menu, workspace isolation, resume and exit");
  passed = true;
} finally {
  stdin.end();
  process.chdir(originalDirectory);
  if (passed) await rm(root, { recursive: true, force: true });
  else {
    await writeFile(path.join(root, "poke-transcript.txt"), output);
    console.error(`Transcript: ${path.join(root, "poke-transcript.txt")}`);
  }
}
