// Регрессии подтверждения (L28–L33): семантика ответов TUI/plain, видимость
// ввода, отмена, последовательные гейты, реальные побочные эффекты на диске
// в изолированном временном workspace, границы путей.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import readline from "node:readline";
import { parseConfirmAnswer } from "../src/confirm.ts";
import { createConfirmGate } from "../src/cli.ts";
import { safePath } from "../src/tools/fs.ts";
import { startTui } from "../src/ui/tui.ts";

test("confirm: единая семантика y/yes/да/n/no/пустого/неизвестного", () => {
  for (const raw of ["y", "Y", "yes", "YES", " yes ", "да", "ДА"]) {
    assert.equal(parseConfirmAnswer(raw), "allow", raw);
  }
  for (const raw of ["", "  ", "n", "N", "no", "NO", "нет", " нет "]) {
    assert.equal(parseConfirmAnswer(raw), "deny", raw);
  }
  for (const raw of ["maybe", "yes please", "y1", "конечно", "a"]) {
    assert.equal(parseConfirmAnswer(raw), "unknown", raw);
  }
});

test("confirm: plain — неизвестный ответ повторяет вопрос, да/нет работают", async () => {
  const input = new PassThrough();
  const rl = readline.createInterface({ input });
  const gate = createConfirmGate(rl, () => new AbortController());
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((d: string) => {
    chunks.push(String(d));
    return true;
  }) as typeof process.stdout.write;
  let pending: Promise<boolean> | undefined;
  pending = gate("run_shell", "echo hi");
  await new Promise((r) => setTimeout(r, 20));
  input.write("maybe\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    chunks.join("").includes("неизвестный ответ"),
    true,
    "вопрос повторён",
  );
  input.write("yes\n");
  assert.equal(await pending, true);
  process.stdout.write = origWrite;
  rl.close();

  const input2 = new PassThrough();
  const rl2 = readline.createInterface({ input: input2 });
  const gate2 = createConfirmGate(rl2, () => new AbortController());
  let pending2: Promise<boolean> | undefined;
  const origWrite2 = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  pending2 = gate2("run_shell", "echo hi");
  await new Promise((r) => setTimeout(r, 20));
  input2.write("\n"); // пустой Enter — отказ (вариант по умолчанию No)
  assert.equal(await pending2, false);
  process.stdout.write = origWrite2;
  rl2.close();
});

test("confirm: safePath — «..notes» внутри проекта, выход за корень отклоняется", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "harness-confirm-"));
  try {
    const ctx = { cwd: tmp, signal: undefined };
    // On Windows, synchronous and asynchronous realpath can resolve junctions differently.
    const root = await realpath(tmp);
    const inside = await safePath(ctx, "..notes.md");
    assert.equal(relative(root, inside), "..notes.md");
    const nested = await safePath(ctx, join("a", "..notes.md"));
    assert.equal(relative(root, nested), join("a", "..notes.md"));
    await assert.rejects(safePath(ctx, "../outside.md"), /вне рабочей области/);
    await assert.rejects(
      safePath(ctx, "a/../../outside.md"),
      /вне рабочей области/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("confirm: Esc на гейте отменяет вызов без побочного эффекта", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "harness-tui-esc-"));
  const prevCwd = process.cwd();
  process.chdir(tmp);
  const script = JSON.stringify([
    {
      tool_calls: [
        {
          id: "c1",
          name: "run_shell",
          arguments: { command: "echo x > e.txt" },
        },
      ],
    },
    { content: "продолжаем" },
  ]);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (d) => chunks.push(d.toString()));
  const done = startTui({
    stdin,
    stdout,
    env: {
      HARNESS_PROVIDER: "mock",
      HARNESS_MOCK_SCRIPT: script,
      HARNESS_CONFIG: join(tmp, "cfg.json"),
    },
    onExit: () => {},
  });
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await tick(100);
  stdin.write("запрос\r");
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !chunks.join("").includes("выполнить?"))
    await tick(50);
  stdin.write("\x1b"); // Esc
  const deadline2 = Date.now() + 15000;
  while (Date.now() < deadline2 && !chunks.join("").includes("прерван"))
    await tick(50);
  assert.equal(chunks.join("").includes("прерван"), true, "отмена показана");
  assert.equal(existsSync(join(tmp, "e.txt")), false, "побочного эффекта нет");
  void done;
  process.chdir(prevCwd);
  rmSync(tmp, { recursive: true, force: true });
});

test("confirm: TUI — ввод виден, неизвестный ответ повтор, yes выполняет, второй гейт пустым Enter отклоняет", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "harness-tui-confirm-"));
  const prevCwd = process.cwd();
  process.chdir(tmp);
  const script = JSON.stringify([
    {
      tool_calls: [
        {
          id: "c1",
          name: "run_shell",
          arguments: { command: "echo x > a.txt" },
        },
      ],
    },
    {
      tool_calls: [
        {
          id: "c2",
          name: "run_shell",
          arguments: { command: "echo y > b.txt" },
        },
      ],
    },
    { content: "готово" },
  ]);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (d) => chunks.push(d.toString()));
  const done = startTui({
    stdin,
    stdout,
    env: {
      HARNESS_PROVIDER: "mock",
      HARNESS_MOCK_SCRIPT: script,
      HARNESS_CONFIG: join(tmp, "cfg.json"),
    },
    onExit: () => {},
  });
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const text = () => chunks.join("");
  const waitUntil = async (mark: number, needle: string, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (text().slice(mark).includes(needle)) return true;
      await tick(50);
    }
    return false;
  };
  await tick(100);
  const mark = text().length;
  stdin.write("выполни команды\r");
  // Первый гейт: вопрос + видимый чистый ввод.
  assert.equal(await waitUntil(mark, "выполнить?"), true, "вопрос показан");
  const markQ = text().indexOf("выполнить?");
  assert.equal(
    await waitUntil(markQ, "❯"),
    true,
    "чистый ввод виден во время подтверждения",
  );
  // Неизвестный ответ — повтор вопроса, команды нет.
  stdin.write("maybe\r");
  assert.equal(await waitUntil(mark, "неизвестный ответ"), true);
  assert.equal(
    existsSync(join(tmp, "a.txt")),
    false,
    "до решения команда не выполнена",
  );
  // yes — выполняет именно показанный вызов.
  stdin.write("yes\r");
  const aDeadline = Date.now() + 15000;
  while (Date.now() < aDeadline && !existsSync(join(tmp, "a.txt")))
    await tick(50);
  assert.equal(
    existsSync(join(tmp, "a.txt")),
    true,
    "побочный эффект первого вызова",
  );
  // Второй гейт в том же ходу: пустой Enter — отказ (вариант по умолчанию No).
  const secondQ = text().lastIndexOf("выполнить?");
  assert.ok(secondQ > markQ, "второй вопрос задан");
  stdin.write("\r");
  assert.equal(await waitUntil(mark, "📊"), true, "ход завершён после отказа");
  assert.equal(
    existsSync(join(tmp, "b.txt")),
    false,
    "отказ не выполняет команду",
  );
  void done;
  process.chdir(prevCwd);
  rmSync(tmp, { recursive: true, force: true });
});

test("confirm: Ctrl+C на гейте отменяет вызов без побочного эффекта", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "harness-tui-cancel-"));
  const prevCwd = process.cwd();
  process.chdir(tmp);
  const script = JSON.stringify([
    {
      tool_calls: [
        {
          id: "c1",
          name: "run_shell",
          arguments: { command: "echo x > c.txt" },
        },
      ],
    },
    { content: "продолжаем" },
  ]);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (d) => chunks.push(d.toString()));
  const done = startTui({
    stdin,
    stdout,
    env: {
      HARNESS_PROVIDER: "mock",
      HARNESS_MOCK_SCRIPT: script,
      HARNESS_CONFIG: join(tmp, "cfg.json"),
    },
    onExit: () => {},
  });
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await tick(100);
  stdin.write("запрос\r");
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !chunks.join("").includes("выполнить?"))
    await tick(50);
  stdin.write("\x03");
  const deadline2 = Date.now() + 15000;
  while (Date.now() < deadline2 && !chunks.join("").includes("прерван"))
    await tick(50);
  assert.equal(chunks.join("").includes("прерван"), true, "отмена показана");
  assert.equal(existsSync(join(tmp, "c.txt")), false, "побочного эффекта нет");
  void done;
  process.chdir(prevCwd);
  rmSync(tmp, { recursive: true, force: true });
});
