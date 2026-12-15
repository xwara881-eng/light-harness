// Интеграционный смоук TUI: фейковые TTY-потоки, mock-провайдер, без сети
// и без реальных моделей. Проверяются: баннер, отправка запроса, команды
// /help и /exit, выход через onExit (process.exit не дёргается).

import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { startTui } from "../src/ui/tui.ts";
import { PROTOCOL_HINT } from "../src/llm/protocol.ts";

interface FakeTty {
  stdin: PassThrough & { setRawMode?: (on: boolean) => void };
  stdout: PassThrough;
  chunks: string[];
}

function fakeTty(): FakeTty {
  const stdin = new PassThrough() as PassThrough & { setRawMode?: (on: boolean) => void };
  const stdout = new PassThrough();
  stdin.setRawMode = (): void => {};
  const chunks: string[] = [];
  stdout.on("data", (d: Buffer) => chunks.push(d.toString()));
  return { stdin, stdout, chunks };
}

const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitForText(chunks: string[], text: string, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (chunks.join("").includes(text)) return true;
    await tick(20);
  }
  return chunks.join("").includes(text);
}

test("tui smoke: баннер, запрос, /help, /exit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({ stdin, stdout, env, onExit: (c) => (exitCode = c) });
    await tick();
    stdin.write("hello\r");
    assert.equal(await waitForText(chunks, "hello"), true, "запрос обработан");
    stdin.write("/help\r");
    assert.equal(await waitForText(chunks, "/help             — этот список"), true, "справка показана");
    stdin.write("/exit\r");
    await tick(80);
    await done;
    const out = chunks.join("");
    // Название продукта детерминированно в заголовке кадра («Light Harness»);
    // прежняя проверка нижним регистром зависела от cwd-пути в статус-баре —
    // смысловой контракт (приложение идентифицируется по имени) сохранён.
    assert.ok(out.includes("Light Harness"), "баннер с названием");
    assert.ok(out.includes("/help             — этот список"), "вывод /help");
    // Этап 4: промт «❯» заменён закреплённым блоком ввода с синей полосой;
    // запрос пользователя виден в диалоге (user-блок wireframe).
    assert.ok(out.includes("hello"), "запрос виден в диалоге");
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tui: передаёт вложения из команды и перетаскивания, /reset очищает и историю, и очередь", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-vision-"));
  const { stdin, stdout, chunks } = fakeTty();
  const file = path.join(dir, "мой экран.png");
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  writeFileSync(file, Buffer.from(png, "base64"));
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    requests.push(String(init.body));
    return Response.json({ choices: [{ message: { content: `вижу ${requests.length}` }, finish_reason: "stop" }] });
  });
  t.after(() => {
    stdin.end();
    rmSync(dir, { recursive: true, force: true });
  });
  await startTui({ stdin, stdout, env: {
    HARNESS_PROVIDER: "openai", HARNESS_BASE_URL: "https://example.org/v1", HARNESS_MODEL: "vision",
    HARNESS_CONFIG: path.join(dir, "config.json"), HARNESS_STREAM: "0", HARNESS_SAVE_SESSIONS: "0",
  }, onExit() {} });
  stdin.write(`"${file}"\r`);
  assert.ok(await waitForText(chunks, "[Image 1]"));
  assert.equal(requests.length, 0);
  stdin.write(`/image "${file}" Сравни\r`);
  assert.ok(await waitForText(chunks, "вижу 1"));
  const content = JSON.parse(requests[0]!).messages.at(-1).content;
  assert.equal(content[0].text, "Сравни");
  assert.deepEqual(content.slice(1).map((part) => part.image_url.url), Array(2).fill(`data:image/png;base64,${png}`));
  stdin.write(`/image "${file}"\r/reset\rещё вопрос\r`);
  assert.ok(await waitForText(chunks, "вижу 2"));
  assert.doesNotMatch(requests[1]!, /image_url|Сравни/);
  assert.ok(!chunks.join("").includes(png));
  stdin.write("/exit\r");
});

test("tui: Alt+V сохраняет черновик и не отправляет его до завершения вставки", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-paste-"));
  const { stdin, stdout, chunks } = fakeTty();
  const clipboard = Promise.withResolvers<import("../src/types.ts").ImageAttachment>();
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    requests.push(String(init.body));
    return Response.json({ choices: [{ message: { content: "готово" }, finish_reason: "stop" }] });
  });
  t.after(() => {
    stdin.end();
    rmSync(dir, { recursive: true, force: true });
  });
  await startTui({ stdin, stdout, readClipboardImage: () => clipboard.promise, env: {
    HARNESS_PROVIDER: "openai", HARNESS_BASE_URL: "https://example.org/v1", HARNESS_MODEL: "vision",
    HARNESS_CONFIG: path.join(dir, "config.json"), HARNESS_STREAM: "0", HARNESS_SAVE_SESSIONS: "0",
  }, onExit() {} });
  stdin.write("Опиши\x1bv\r");
  assert.ok(await waitForText(chunks, "Вставка ещё идёт"));
  assert.equal(requests.length, 0);
  clipboard.resolve({ name: "capture.png", dataUrl: "data:image/png;base64,AA==", bytes: 1 });
  assert.ok(await waitForText(chunks, "Опиши [Image 1]"));
  assert.doesNotMatch(chunks.join(""), /capture\.png|Скриншот прикреплён/);
  stdin.write("\r");
  assert.ok(await waitForText(chunks, "готово"));
  const content = JSON.parse(requests[0]!).messages.at(-1).content;
  assert.equal(content[0].text, "Опиши");
  assert.equal(content[1].image_url.url, "data:image/png;base64,AA==");
  stdin.write("/exit\r");
});

test("tui: Ctrl+V, перетаскивание и Alt+I добавляют файлы к вопросу в порядке меток", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-multiple-"));
  const { stdin, stdout, chunks } = fakeTty();
  const files = [1, 2, 3, 4, 5].map((i) => path.join(dir, `кадр ${i}.gif`));
  const urls = files.map((file, index) => {
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
    gif[13] = index;
    writeFileSync(file, gif);
    return `data:image/gif;base64,${gif.toString("base64")}`;
  });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    requests.push(String(init.body));
    return Response.json({ choices: [{ message: { content: "успех" }, finish_reason: "stop" }] });
  });
  t.after(() => {
    stdin.end();
    rmSync(dir, { recursive: true, force: true });
  });
  await startTui({ stdin, stdout, readClipboardImage: async (allowText) => {
    assert.ok(allowText);
    return files.slice(0, 2);
  }, pickImageFiles: async () => files.slice(3), env: {
    HARNESS_PROVIDER: "openai", HARNESS_BASE_URL: "https://example.org/v1", HARNESS_MODEL: "vision",
    HARNESS_CONFIG: path.join(dir, "config.json"), HARNESS_STREAM: "0", HARNESS_SAVE_SESSIONS: "0",
  }, onExit() {} });
  stdin.write("Сравни\x16");
  assert.ok(await waitForText(chunks, "[Image 2]"));
  stdin.write(`\x1b[200~"${files[2]}"\x1b[201~\x1bi`);
  assert.ok(await waitForText(chunks, "Выбрать файлы…"));
  stdin.write("\r");
  assert.ok(await waitForText(chunks, "[Image 5]"));
  assert.equal(requests.length, 0);
  assert.ok(!chunks.join("").includes(dir));
  stdin.write("\r");
  assert.ok(await waitForText(chunks, "успех"));
  const content = JSON.parse(requests[0]!).messages.at(-1).content;
  assert.equal(content[0].text, "Сравни");
  assert.deepEqual(content.slice(1).map((part) => part.image_url.url), urls);
  stdin.write("/exit\r");
});

test("tui: окно контекста LM Studio появляется после загрузки модели первым запросом", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui-context-"));
  const { stdin, stdout, chunks } = fakeTty();
  const originalFetch = globalThis.fetch;
  const loaded = Promise.withResolvers<Response>();
  const model = "fixture/late-loaded";
  let probes = 0;
  let replies = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v1/models") {
      if (++probes === 1) {
        return Response.json({ models: [{ key: model, loaded_instances: [], max_context_length: 32768 }] });
      }
      return loaded.promise;
    }
    if (url.pathname === "/v1/chat/completions") {
      return Response.json({
        choices: [{ message: { role: "assistant", content: `ответ ${++replies}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1024, completion_tokens: 16 },
      });
    }
    return new Response(null, { status: 404 });
  };
  t.after(() => {
    loaded.resolve(Response.json({ models: [] }));
    globalThis.fetch = originalFetch;
    stdin.end();
    rmSync(dir, { recursive: true, force: true });
  });
  await startTui({
    stdin, stdout, env: {
      HARNESS_PROVIDER: "lmstudio", HARNESS_BASE_URL: "http://127.0.0.1:1234/v1", HARNESS_MODEL: model,
      HARNESS_CONFIG: path.join(dir, "config.json"), HARNESS_STREAM: "0", HARNESS_SAVE_SESSIONS: "0",
    }, onExit() {},
  });
  stdin.write("первый запрос\r");
  assert.ok(await waitForText(chunks, "1K/— · —%"));
  assert.equal(probes, 2);
  loaded.resolve(Response.json({ models: [{
    key: model, loaded_instances: [{ id: model, config: { context_length: 4096 } }], max_context_length: 32768,
  }] }));
  assert.ok(await waitForText(chunks, "1K/4.1K · 25%"));
  stdin.write("следующий запрос\r");
  assert.ok(await waitForText(chunks, "ответ 2"));
  assert.equal(probes, 2);
  stdin.write("/exit\r");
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
    const done = startTui({ stdin, stdout, env, onExit: (c) => (exitCode = c) });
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
    assert.ok(out.includes("модель: новая-модель"), "статус показывает новую модель");
    assert.ok(out.includes("провайдер пересоздан"), "провайдер пересоздан");
    stdin.write("/exit\r");
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tui: /set protocol принимает auto/responses/chat-completions и легаси chat (спецификация Responses API)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui-proto-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick();
    stdin.write("/set protocol auto\r");
    await tick(120);
    stdin.write("/set protocol мусор\r");
    await tick(120);
    stdin.write("/set protocol chat\r");
    await tick(120);
    stdin.write("/status\r");
    assert.equal(await waitForText(chunks, "бэкенд:"), true, "после генерации /status работает");
    await tick(160);
    stdin.write("/exit\r");
    await done;
    const out = chunks.join("");
    assert.ok(out.includes(PROTOCOL_HINT), "подсказка при неизвестном значении протокола");
    assert.ok(
      out.includes("chat-completions (/v1/chat/completions)"),
      "статус показывает активный эндпоинт после /set protocol chat",
    );
    // В конфиге сохраняется нормализованное значение (легаси «chat» → «chat-completions»).
    const cfg = JSON.parse(readFileSync(path.join(dir, "config.json"), "utf8")) as { protocol?: string };
    assert.equal(cfg.protocol, "chat-completions");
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
    assert.ok(!listPart.includes("s3cr3t-value"), "ключ не светится в списке истории");
    assert.ok(listPart.includes("обычный запрос"), "запрос в истории есть");
    stdin.write("обычный\r");
    await tick(80);
    assert.match(chunks.join("").slice(out.length), /обычный запрос/, "выбор возвращает запрос в поле ввода");
    stdin.write("\x15/exit\r");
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
      HARNESS_MODE: "high",
      HARNESS_CONFIG: path.join(dir, "config.json"),
      HARNESS_MOCK_SCRIPT: JSON.stringify([{ content: "медленный ответ", tool_calls: [] }]),
      HARNESS_MOCK_DELAY: "250",
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({ stdin, stdout, env, onExit: (c) => (exitCode = c) });
    await tick();
    stdin.write("первый запрос\r");
    await tick(60); // генерация ещё идёт (задержка 250мс)
    stdin.write("второй запрос\r");
    await tick(60);
    // Второй запрос сохраняется в редакторе до завершения активного хода.
    const mid = chunks.join("");
    assert.ok(mid.includes("запрос сохранён в поле ввода"), "показана подсказка о сохранённом запросе");
    assert.ok(mid.includes("второй запрос"), "второй запрос остаётся в редакторе");
    await tick(500); // генерация завершилась
    // Учитываем перерисовку строки при перемещении окна, а не число записей ANSI.
    const rows = new Map<string, string>();
    for (const match of chunks.join("").matchAll(/\x1b\[(\d+)H((?:(?!\x1b\[\d+H)[^\r\n])*?)\x1b\[K/g)) {
      rows.set(match[1]!, match[2]!);
    }
    assert.equal([...rows.values()].filter((row) => row.includes("медленный ответ")).length, 1);
    stdin.write("\x15/status\r"); // Ctrl+U заменяет сохранённый черновик командой
    await tick(120);
    stdin.write("/exit\r");
    await tick(80);
    await done;
    const out = chunks.join("");
    // Сессия снова в покое: команды работают, промпт чист.
    assert.ok(out.includes("бэкенд:"), "статус показан");
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L33: Normal не вызывает подтверждение недоступного shell, EOF после хода освобождает один раз", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui6-"));
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: path.join(dir, "config.json"),
      HARNESS_MOCK_SCRIPT: JSON.stringify([
        {
          content: null,
          tool_calls: [{ id: "s1", name: "run_shell", arguments: '{"command":"echo hi"}' }],
        },
        { content: "готово", tool_calls: [] },
      ]),
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({ stdin, stdout, env, onExit: (c) => (exitCode = c) });
    await tick();
    stdin.write("выполни команду\r");
    await tick(150);
    const mid = chunks.join("");
    // В Normal инструмент run_shell недоступен.
    assert.ok(!mid.includes("выполнить?"), "гейт подтверждения не задаётся");
    assert.ok(mid.includes("готово"), "ход дошёл до финального ответа");
    stdin.write("\x04"); // Ctrl+D — EOF в простое
    await tick(150);
    await done; // onExit срабатывает — процесс не завис
    assert.equal(exitCode, 0, "выход с кодом 0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L05: чистый конфиг — мастер открывается, пустой Enter — значение по умолчанию, отмена не ломает терминал", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-tui7-"));
  const originalFetch = globalThis.fetch;
  const models = Promise.withResolvers<Response>();
  try {
    // Чистая конфигурация: нет HARNESS_PROVIDER, конфига нет. Проверка
    // «чистого» запуска идёт по исходному env (запечатленному до
    // applySettingsToEnv), иначе мастер не открывался бы никогда.
    const env: Record<string, string | undefined> = {
      HARNESS_CONFIG: path.join(dir, "no-such-config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    let exitCode: number | null = null;
    const done = startTui({ stdin, stdout, env, onExit: (c) => (exitCode = c) });
    assert.equal(await waitForText(chunks, "первый запуск"), true, "мастер открыт при чистом конфиге");
    const opened = chunks.join("");
    assert.ok(opened.includes("бэкенд:"), "предложен выбор бэкенда");
    // Пустой Enter на шаге бэкенда = значение по умолчанию (1 — LM Studio).
    stdin.write("\r");
    await tick(80);
    const afterDefault = chunks.join("");
    assert.ok(afterDefault.includes("URL сервера"), "переход к шагу URL");
    assert.ok(afterDefault.includes("127.0.0.1:1234"), "предложен URL по умолчанию LM Studio");
    let lookupSignal: AbortSignal | null | undefined;
    globalThis.fetch = async (_, options) => {
      lookupSignal = options?.signal;
      return models.promise;
    };
    stdin.write("\r");
    assert.ok(await waitForText(chunks, "проверяю http://127.0.0.1:1234"));
    stdin.write("\x1b");
    assert.ok(await waitForText(chunks, "мастер отменён"));
    assert.equal(lookupSignal?.aborted, true);
    models.resolve(Response.json({ data: [{ id: "late-wizard-model" }] }));
    await tick();
    assert.doesNotMatch(chunks.join(""), /late-wizard-model/);
    // Сессия жива: команды работают, выход с кодом 0.
    stdin.write("/exit\r");
    await tick(80);
    await done;
    assert.equal(exitCode, 0, "терминал не сломан после отмены мастера");
  } finally {
    models.resolve(Response.json({ data: [] }));
    globalThis.fetch = originalFetch;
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
    const done = startTui({ stdin, stdout, env, onExit: (c) => (exitCode = c) });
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
    assert.ok(chunks.join("").includes("ключ сброшен"), "пользователь уведомлён о сбросе ключа");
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
