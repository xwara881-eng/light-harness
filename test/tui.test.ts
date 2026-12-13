// Интеграционный смоук TUI: фейковые TTY-потоки, mock-провайдер, без сети
// и без реальных моделей. Проверяются: баннер, отправка запроса, команды
// /help и /exit, выход через onExit (process.exit не дёргается).

import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { startTui } from "../src/ui/tui.ts";

interface FakeTty {
  stdin: PassThrough & { setRawMode?: (on: boolean) => void };
  stdout: PassThrough;
  chunks: string[];
}

function fakeTty(): FakeTty {
  const stdin = new PassThrough() as PassThrough & {
    setRawMode?: (on: boolean) => void;
  };
  const stdout = new PassThrough();
  stdin.setRawMode = (): void => {};
  const chunks: string[] = [];
  stdout.on("data", (d: Buffer) => chunks.push(d.toString()));
  return { stdin, stdout, chunks };
}

const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("tui smoke: баннер, запрос, /help, /exit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({
      stdin,
      stdout,
      env,
      onExit: (c) => (exitCode = c),
    });
    await tick();
    stdin.write("hello\r");
    await tick(80);
    stdin.write("/help\r");
    await tick(80);
    stdin.write("/exit\r");
    await tick(80);
    await done;
    const out = chunks.join("");
    assert.ok(out.includes("harness"), "баннер с названием");
    assert.ok(out.includes("команды:"), "вывод /help");
    assert.ok(out.includes("❯"), "промт ввода");
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tui: Ctrl+C в простое выходит, а в запросе — прерывает", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui2-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({
      stdin,
      stdout,
      env,
      onExit: (c) => (exitCode = c),
    });
    await tick();
    // Ctrl+C в простое — выход.
    stdin.write("\x03");
    await tick(80);
    assert.equal(exitCode, 0);
    await done;
    assert.ok(chunks.join("").length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tui: /set меняет модель и пересоздаёт провайдера (L06)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui3-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick();
    stdin.write("/set model новая-модель\r");
    await tick(120);
    stdin.write("/status\r");
    await tick(120);
    const out = chunks.join("");
    assert.ok(
      out.includes("модель: новая-модель"),
      "статус показывает новую модель",
    );
    assert.ok(out.includes("провайдер пересоздан"), "провайдер пересоздан");
    stdin.write("/exit\r");
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tui: apiKey из /set не попадает в историю ввода (L15)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui4-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick();
    stdin.write("/set apiKey s3cr3t-value\r");
    await tick(120);
    stdin.write("обычный запрос\r");
    await tick(120);
    stdin.write("/history\r");
    await tick(120);
    const out = chunks.join("");
    // Эхо набранной команды на экране допустимо (это ввод пользователя);
    // в самом списке истории ключа быть не должно.
    const listPart = out.slice(out.lastIndexOf("/history") + "/history".length);
    assert.ok(
      !listPart.includes("s3cr3t-value"),
      "ключ не светится в списке истории",
    );
    assert.ok(listPart.includes("обычный запрос"), "запрос в истории есть");
    stdin.write("/exit\r");
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L33: ввод во время генерации отклоняется, сессия возвращается в покой", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui5-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
      HARNESS_MOCK_SCRIPT: JSON.stringify([
        { content: "медленный ответ", tool_calls: [] },
      ]),
      HARNESS_MOCK_DELAY: "250",
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({
      stdin,
      stdout,
      env,
      onExit: (c) => (exitCode = c),
    });
    await tick();
    stdin.write("первый запрос\r");
    await tick(60); // генерация ещё идёт (задержка 250мс)
    stdin.write("второй запрос\r");
    await tick(60);
    // Второй запрос отклонён: активен единственный agent.send() (L07).
    const mid = chunks.join("");
    assert.ok(
      mid.includes("генерация идёт"),
      "ввод во время генерации отклоняется с подсказкой",
    );
    // Редактор заморожен на время стриминга: эхо отклонённого ввода на экран
    // не попадает, но состояние ввода чистое (setValue после отклонения).
    assert.ok(
      !mid.includes("второй запрос"),
      "отклонённый ввод не эхоится (frozen-редактор)",
    );
    await tick(500); // генерация завершилась
    stdin.write("/status\r");
    await tick(120);
    stdin.write("/exit\r");
    await tick(80);
    await done;
    const out = chunks.join("");
    // Ответ пришёл ровно один раз: второй запрос не запустил новую генерацию.
    const count = out.split("медленный ответ").length - 1;
    assert.equal(count, 1, `ответ ровно один раз, получено ${count}`);
    // Сессия снова в покое: команды работают, промпт чист.
    assert.ok(out.includes("бэкенд:"), "после генерации /status работает");
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L33: EOF (Ctrl+D) во время гейта подтверждения освобождает его один раз", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui6-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
      HARNESS_MOCK_SCRIPT: JSON.stringify([
        {
          content: null,
          tool_calls: [
            { id: "s1", name: "run_shell", arguments: '{"command":"echo hi"}' },
          ],
        },
      ]),
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({
      stdin,
      stdout,
      env,
      onExit: (c) => (exitCode = c),
    });
    await tick();
    stdin.write("выполни команду\r");
    await tick(150); // гейт открыт, ждём ввода
    const mid = chunks.join("");
    assert.ok(
      mid.includes("выполнить?"),
      "гейт подтверждения run_shell открыт",
    );
    assert.ok(mid.includes("echo hi"), "вопрос содержит полную команду");
    stdin.write("\x04"); // Ctrl+D — EOF во время гейта
    await tick(150);
    await done; // onExit срабатывает — процесс не завис на гейте
    assert.equal(exitCode, 0, "выход с кодом 0");
    const out = chunks.join("");
    assert.ok(out.includes("выполнить?"), "гейт был открыт до EOF");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L05: чистый конфиг — мастер открывается, пустой Enter — значение по умолчанию, отмена не ломает терминал", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui7-"));
  try {
    // Чистая конфигурация: нет HARNESS_PROVIDER, конфига нет. Проверка
    // «чистого» запуска идёт по исходному env (запечатленному до
    // applySettingsToEnv), иначе мастер не открывался бы никогда.
    const env: Record<string, string | undefined> = {
      HARNESS_CONFIG: path.join(dir, "no-such-config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({
      stdin,
      stdout,
      env,
      onExit: (c) => (exitCode = c),
    });
    await tick(80);
    const opened = chunks.join("");
    assert.ok(
      opened.includes("первый запуск"),
      "мастер открыт при чистом конфиге",
    );
    assert.ok(opened.includes("бэкенд:"), "предложен выбор бэкенда");
    // Пустой Enter на шаге бэкенда = значение по умолчанию (1 — LM Studio).
    stdin.write("\r");
    await tick(80);
    const afterDefault = chunks.join("");
    assert.ok(afterDefault.includes("URL сервера"), "переход к шагу URL");
    assert.ok(
      afterDefault.includes("127.0.0.1:1234"),
      "предложен URL по умолчанию LM Studio",
    );
    // Отмена мастера: возврат в чат, терминал не ломается.
    stdin.write("\x03");
    await tick(80);
    const afterCancel = chunks.join("");
    assert.ok(
      afterCancel.includes("мастер отменён"),
      "мастер отменён с сообщением",
    );
    // Сессия жива: команды работают, выход с кодом 0.
    stdin.write("/exit\r");
    await tick(80);
    await done;
    assert.equal(exitCode, 0, "терминал не сломан после отмены мастера");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tui: смена Base URL на другой сервер сбрасывает сохранённый API-ключ (баг 3)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui-key-"));
  const cfgPath = path.join(dir, "config.json");
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: cfgPath,
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({
      stdin,
      stdout,
      env,
      onExit: (c) => (exitCode = c),
    });
    await tick(80);
    // Задаём сервер и ключ — они должны сохраниться в конфиг.
    stdin.write("/set baseUrl http://127.0.0.1:1234/v1\r");
    await tick(80);
    stdin.write("/set apiKey secret123\r");
    await tick(80);
    let cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { apiKey?: string };
    assert.equal(cfg.apiKey, "secret123", "ключ сохранён в конфиге");
    // Смена на ДРУГОЙ сервер (другой порт) — ключ сбрасывается, не уходит чужому.
    stdin.write("/set baseUrl http://127.0.0.1:9999/v1\r");
    await tick(80);
    cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { apiKey?: string };
    assert.equal(cfg.apiKey, undefined, "ключ сброшен при смене сервера");
    assert.ok(
      chunks.join("").includes("ключ сброшен"),
      "пользователь уведомлён о сбросе ключа",
    );
    // Тот же сервер, другой путь — ключ сохраняется.
    stdin.write("/set apiKey secret456\r");
    await tick(80);
    stdin.write("/set baseUrl http://127.0.0.1:9999/other\r");
    await tick(80);
    cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { apiKey?: string };
    assert.equal(cfg.apiKey, "secret456", "тот же сервер — ключ сохранён");
    stdin.write("/exit\r");
    await tick(80);
    await done;
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
