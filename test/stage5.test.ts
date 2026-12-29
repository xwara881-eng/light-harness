// Этап 5: меню (N02/N05/N08/N09), workspace (N01–N04), модель/провайдер,
// палитра команд, настройки. Реальный поток байтов в stdin (фейковый TTY),
// mock-провайдер, без сети: fetch-заглушка или закрывшийся порт.

import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";

import { startTui } from "../src/ui/tui.ts";
import type { HarnessConfig } from "../src/ui/config.ts";
import { Menu } from "../src/ui/menus.ts";
import {
  addRecentWorkspace,
  removeRecentWorkspace,
  listRecentWorkspaces,
  resolveWorkspaceInput,
  listDirs,
  listWindowsDrives,
  RECENT_LIMIT,
} from "../src/ui/workspace.ts";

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
    if (plain(chunks).includes(text)) return true;
    await tick(20);
  }
  return plain(chunks).includes(text);
}

// Клавиши в байтах терминала.
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const BS = "\x7f";
const CTRL_P = "\x10";

/** Вывод без ANSI-последовательностей (для подстрочной проверки). */
function plain(chunks: string[]): string {
  return chunks
    .join("")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b./g, "");
}

/** Заглушка fetch: точный путь → ответ (как в resolve.test.ts). */
function stubFetch(map: Record<string, () => Response>): { restore: () => void } {
  const orig = globalThis.fetch;
  const entries = Object.entries(map).sort((a, b) => b[0].length - a[0].length);
  globalThis.fetch = (async (input: unknown) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    for (const [key, make] of entries) {
      if (url.endsWith(key)) return make();
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { restore: () => void (globalThis.fetch = orig) };
}

function mockEnv(cfgPath: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { HARNESS_PROVIDER: "mock", HARNESS_CONFIG: cfgPath, ...extra };
}

// ---- Меню: юнит-тесты ----

test("Menu: фильтр сужает список, выбор сбрасывается, confirm отдаёт выбранный пункт", () => {
  const m = new Menu("T", [
    { label: "alpha", value: "a" },
    { label: "beta", value: "b" },
    { label: "gamma", value: "c" },
  ]);
  assert.equal(m.selectCount, 3);
  m.key({ name: "g" });
  assert.equal(m.filter, "g");
  assert.equal(m.selectCount, 1, "остался только gamma");
  assert.equal(m.sel, 0);
  assert.deepEqual(m.key({ name: "enter", sequence: "\r" }), { type: "confirm", value: "c" });
});

test("Menu: up/down клампятся на границах; Enter подтверждает выбранный", () => {
  const m = new Menu("T", [
    { label: "a", value: "1" },
    { label: "b", value: "2" },
  ]);
  m.key({ name: "up" });
  assert.equal(m.sel, 0, "кламп сверху");
  m.key({ name: "down" });
  m.key({ name: "down" });
  assert.equal(m.sel, 1, "кламп снизу");
  assert.deepEqual(m.key({ name: "enter" }), { type: "confirm", value: "2" });
});

test("Menu: секции не выбираются; фильтр скрывает секции без совпадений", () => {
  const m = new Menu("T", [
    { label: "sec1", value: "", section: true },
    { label: "item-one", value: "1" },
    { label: "sec2", value: "", section: true },
    { label: "item-two", value: "2" },
  ]);
  assert.equal(m.selectCount, 2);
  assert.equal(m.rows().length, 4, "две секции + два пункта");
  m.key({ name: "t" });
  m.key({ name: "w" });
  m.key({ name: "o" }); // фильтр "two"
  assert.equal(m.selectCount, 1);
  const rows = m.rows();
  assert.equal(rows.length, 2, "секция sec1 скрыта, sec2 — с ребёнком");
  assert.deepEqual(m.key({ name: "enter" }), { type: "confirm", value: "2" });
});

test("Menu: Esc — отмена; Backspace убирает символ фильтра", () => {
  const m = new Menu("T", [{ label: "abc", value: "1" }]);
  m.key({ name: "a" });
  m.key({ name: "b" });
  assert.equal(m.filter, "ab");
  m.key({ name: "backspace" });
  assert.equal(m.filter, "a");
  assert.deepEqual(m.key({ name: "escape" }), { type: "cancel" });
});

test("Menu: пробел — часть фильтра; управляющие символы paste отбрасываются", () => {
  const m = new Menu("T", [{ label: "a b", value: "1" }]);
  m.key({ name: "space" });
  m.key({ name: "a" });
  assert.equal(m.filter, " a");
  m.key({ name: undefined, sequence: "x\r\ny" });
  assert.equal(m.filter, " axy", "переносы убраны");
});

test("Menu: длинный список — окно вокруг выбора и индикатор продолжения", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ label: `item-${i}`, value: String(i) }));
  const m = new Menu("T", items);
  m.sel = 30;
  const lines = m.lines(10, 80);
  assert.ok(lines.length <= 16, "меню компактно");
  const text = lines.join("\n");
  assert.ok(text.includes("item-30"), "выбранный пункт в окне");
  assert.ok(text.includes("↓ ещё"), "есть индикатор продолжения");
});

// ---- Workspace: юнит-тесты ----

test("recent: MRU, дедупликация и лимит", () => {
  const cfg: HarnessConfig = { recentWorkspaces: [] };
  for (let i = 0; i < RECENT_LIMIT + 5; i++) addRecentWorkspace(cfg, `/tmp/ws${i}`);
  assert.equal(cfg.recentWorkspaces!.length, RECENT_LIMIT, "лимит соблюдён");
  const top = `/tmp/ws${RECENT_LIMIT + 4}`;
  assert.equal(cfg.recentWorkspaces![0], top, "новая сверху");
  addRecentWorkspace(cfg, top); // повтор — без дубликата
  assert.equal(cfg.recentWorkspaces!.filter((x) => x === top).length, 1);
});

test("recent: удаление записи не трогает папку; пропавшие пропускаются", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-rec-"));
  try {
    const cfg: HarnessConfig = { recentWorkspaces: [dir, path.join(dir, "gone")] };
    removeRecentWorkspace(cfg, dir);
    assert.ok(!cfg.recentWorkspaces!.includes(dir), "запись удалена");
    assert.ok(existsSync(dir), "папка не удалена (N04)");
    assert.deepEqual(listRecentWorkspaces(cfg), [], "пропавшая запись пропущена");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWorkspaceInput: относительный путь, ~, кавычки, файл, отсутствие", () => {
  const base = mkdtempSync(path.join(tmpdir(), "harness-s5-res-"));
  try {
    const sub = path.join(base, "sub dir"); // с пробелом (N02)
    mkdirSync(sub);
    const file = path.join(base, "f.txt");
    writeFileSync(file, "x");
    const r1 = resolveWorkspaceInput("sub dir", base);
    assert.ok(r1.ok && r1.path === sub, "относительный путь с пробелом");
    const r2 = resolveWorkspaceInput(`"${sub}"`, base);
    assert.ok(r2.ok && r2.path === sub, "кавычки вокруг пути");
    const r3 = resolveWorkspaceInput("f.txt", base);
    assert.ok(!r3.ok && r3.error.includes("не папка"), "файл — не workspace");
    const r4 = resolveWorkspaceInput("no-such", base);
    assert.ok(!r4.ok && r4.error.includes("не найден"), "отсутствующий путь");
    const r5 = resolveWorkspaceInput("   ", base);
    assert.ok(!r5.ok, "пустая строка не принимается");
    const r6 = resolveWorkspaceInput("~", base);
    assert.ok(r6.ok && r6.path === homedir(), "~ — домашняя папка");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("listDirs: сортировка, лимит, родитель, ошибка для несуществующего", () => {
  const base = mkdtempSync(path.join(tmpdir(), "harness-s5-dir-"));
  try {
    mkdirSync(path.join(base, "zeta"));
    mkdirSync(path.join(base, "alpha"));
    writeFileSync(path.join(base, "file.txt"), "x");
    const l = listDirs(base);
    assert.deepEqual(l.entries, ["alpha", "zeta"], "только каталоги, сортировка");
    assert.equal(l.parent, path.dirname(base));
    const l2 = listDirs(base, 1);
    assert.equal(l2.entries.length, 1);
    assert.equal(l2.truncated, true, "лимит честен");
    const l3 = listDirs(path.join(base, "no-such"));
    assert.ok(l3.error, "ошибка для несуществующего");
    assert.deepEqual(l3.entries, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("listWindowsDrives: диски только на Windows", () => {
  const drives = listWindowsDrives();
  if (process.platform === "win32") assert.ok(drives.includes("C:\\"), "диск C найден");
  else assert.equal(drives.length, 0);
});

// ---- TUI: workspace (N02/N03/N04) ----

test("N02/N03: меню workspace — открытие, отмена, смена через ручной ввод, recent в конфиге", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-ws-"));
  const wsB = mkdtempSync(path.join(tmpdir(), "harness-s5-wsB-"));
  const wsC = mkdtempSync(path.join(tmpdir(), "harness-s5-wsC-"));
  try {
    const cfgPath = path.join(dir, "config.json");
    const env = mockEnv(cfgPath);
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    const cwd = process.cwd();
    stdin.write("\x17");
    await tick(150);
    let out = plain(chunks);
    assert.ok(out.includes("Choose workspace"), "меню открыто");
    assert.ok(out.includes("Search path"), "строка поиска");
    assert.ok(out.includes(cwd), "текущая директория видна");
    // Отмена: Esc (у.readline escapeCodeTimeout ~500 мс).
    stdin.write(ESC);
    await tick(900);
    out = plain(chunks);
    // Смена через «Ввести путь…»: сначала невалидный путь — повтор ввода.
    stdin.write("/workspace\r");
    assert.equal(await waitForText(chunks, "Choose workspace"), true, "меню снова доступно после отмены");
    stdin.write(DOWN);
    await tick(60);
    stdin.write(ENTER);
    await tick(150);
    out = plain(chunks);
    assert.ok(out.includes("путь к workspace"), "запрос пути");
    stdin.write("no-such-dir-xyz\r");
    await tick(150);
    out = plain(chunks);
    assert.ok(out.includes("путь не найден"), "невалидный путь отклонён");
    stdin.write(wsB + "\r");
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes(`(workspace: ${wsB}`), "смена выполнена");
    assert.ok(out.includes("сессия сброшена"), "уведомление о сбросе сессии");
    // Recent в конфиге (N04).
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { recentWorkspaces?: string[] };
    assert.ok(cfg.recentWorkspaces?.includes(wsB), "wsB в недавних");
    // wsB стал текущим — чтобы увидеть его среди недавних, переключаемся
    // ещё раз (на wsC) и открываем меню: wsB должен быть в списке недавних.
    stdin.write(`/workspace ${wsC}\r`);
    await tick(200);
    stdin.write("/workspace\r");
    await tick(150);
    out = plain(chunks);
    assert.ok(out.includes(wsB), "wsB виден в меню");
    assert.ok(out.includes("Choose workspace"), "недавний workspace виден в отдельном меню");
    stdin.write(ESC);
    await tick(900);
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
    rmSync(wsC, { recursive: true, force: true });
  }
});

test("N03: смена workspace во время генерации отклоняется", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-busy-"));
  const wsB = mkdtempSync(path.join(tmpdir(), "harness-s5-busyB-"));
  try {
    const env = mockEnv(path.join(dir, "config.json"), {
      HARNESS_MOCK_SCRIPT: JSON.stringify([{ content: "медленный ответ" }]),
      HARNESS_MOCK_DELAY: "300",
    });
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("запрос\r");
    await tick(80); // генерация идёт (задержка 300 мс)
    stdin.write(`/workspace ${wsB}\r`);
    await tick(100);
    let out = plain(chunks);
    assert.ok(out.includes("генерация идёт"), "отклонено с подсказкой");
    // По окончании генерации смена проходит.
    await tick(500);
    stdin.write(`/workspace ${wsB}\r`);
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes(`(workspace: ${wsB}`), "после окончания — смена");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  }
});

test("N03: файловые инструменты используют актуальный корень (изоляция)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-iso-"));
  const wsB = mkdtempSync(path.join(tmpdir(), "harness-s5-isoB-"));
  writeFileSync(path.join(wsB, "b-only.txt"), "СЕКРЕТ-Б");
  try {
    const env = mockEnv(path.join(dir, "config.json"), {
      HARNESS_MOCK_SCRIPT: JSON.stringify([
        { content: null, tool_calls: [{ id: "c1", name: "read_file", arguments: '{"path":"b-only.txt"}' }] },
        { content: "прочитал" },
        { content: null, tool_calls: [{ id: "c2", name: "read_file", arguments: '{"path":"b-only.txt"}' }] },
        { content: "больше не найду" },
      ]),
    });
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write(`/workspace ${wsB}\r`);
    await tick(150);
    stdin.write("читай файл\r");
    await tick(400);
    let out = plain(chunks);
    assert.ok(!out.includes("СЕКРЕТ-Б"), "результат по умолчанию свёрнут");
    stdin.write("/tools\r");
    assert.ok(await waitForText(chunks, "Результаты инструментов"));
    stdin.write("read_file" + ENTER);
    await tick(100);
    out = plain(chunks);
    assert.ok(out.includes("СЕКРЕТ-Б"), "read_file из нового корня workspace");
    // Возврат в старый корень: тот же файл уже не найден (изоляция).
    stdin.write(`/workspace ${dir}\r`);
    await tick(150);
    stdin.write("читай снова\r");
    await tick(400);
    stdin.write("/tools last\r");
    await tick(100);
    out = plain(chunks);
    assert.ok(out.includes("ENOENT"), "старый корень: файла нет");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  }
});

test("N04: удаление недавней записи — запись исчезает, папка остаётся", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-forget-"));
  const wsB = mkdtempSync(path.join(tmpdir(), "harness-s5-forgetB-"));
  try {
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ recentWorkspaces: [wsB] }));
    const env = mockEnv(cfgPath);
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("/workspace\r");
    await tick(150);
    let out = plain(chunks);
    assert.ok(out.includes(wsB), "wsB в списке недавних");
    // Пункты: текущая(0), wsB(1), Ввести путь(2), Просмотреть(3), Удалить(4).
    for (let i = 0; i < 4; i++) {
      stdin.write(DOWN);
      await tick(30);
    }
    stdin.write(ENTER);
    await tick(150);
    out = plain(chunks);
    assert.ok(out.includes("папки не удаляются"), "меню удаления открыто");
    stdin.write(ENTER); // sel 0 = wsB
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("удалено из недавних"), "запись удалена");
    assert.ok(out.includes("папка не удалена"), "честное уведомление");
    assert.ok(existsSync(wsB), "папка на месте");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { recentWorkspaces?: string[] };
    assert.ok(!cfg.recentWorkspaces?.includes(wsB), "в конфиге wsB нет");
    // После удаления меню workspace переоткрылось — закрываем и выходим.
    stdin.write(ESC);
    await tick(900);
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  }
});

test("N02: просмотр дерева папок — навигация и выбор workspace", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-browse-"));
  try {
    const env = mockEnv(path.join(dir, "config.json"));
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    const cwd = process.cwd();
    stdin.write("/workspace\r");
    await tick(150);
    // Пункты: текущая(0), Ввести путь(1), Просмотреть(2), Удалить(3).
    stdin.write(DOWN);
    await tick(30);
    stdin.write(DOWN);
    await tick(30);
    stdin.write(ENTER);
    await tick(200);
    let out = plain(chunks);
    assert.ok(out.includes(`Browse: ${cwd}`), "просмотр открыт в текущем каталоге");
    // Фильтр «src» — переход в каталог src (стабильный в проекте).
    stdin.write("src");
    await tick(100);
    stdin.write(ENTER);
    await tick(200);
    out = plain(chunks);
    const srcDir = path.join(cwd, "src");
    assert.ok(out.includes(srcDir), "перешли в src");
    // «Использовать как workspace» — единственный пункт по фильтру.
    stdin.write("Использовать");
    await tick(100);
    stdin.write(ENTER);
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes(`(workspace: ${srcDir}`), "workspace переключён на src");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- TUI: модель и провайдер (N05/N06/N07) ----

test("N05/N06: меню модели — список с сервера, выбор модели, статус", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-model-"));
  const stub = stubFetch({
    "/v1/models": () => Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] }),
  });
  try {
    const cfgPath = path.join(dir, "config.json");
    const env = mockEnv(cfgPath, {
      HARNESS_BASE_URL: "http://example.test/v1",
      HARNESS_MODEL: "base-model",
    });
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("\x1bm");
    await tick(300); // открытие + fetch (заглушка мгновенна)
    let out = plain(chunks);
    assert.ok(out.includes("Select model"), "меню модели открыто");
    assert.ok(out.includes("mock"), "секция текущего провайдера");
    assert.ok(out.includes("model-a") && out.includes("model-b"), "модели с сервера");
    // Выбор model-b через фильтр.
    stdin.write("model-b");
    await tick(100);
    stdin.write(ENTER);
    await tick(300);
    out = plain(chunks);
    assert.ok(out.includes("провайдер пересоздан"), "модель применена");
    stdin.write("/status\r");
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("модель: model-b"), "статус показывает новую модель");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    stub.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N06/N07: сервер недоступен — честная пометка и ручной ID модели", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-down-"));
  try {
    const env = mockEnv(path.join(dir, "config.json"), {
      HARNESS_BASE_URL: "http://127.0.0.1:1/v1", // закрытый порт: реальная ошибка сети
    });
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("/model\r");
    await tick(600); // fetch к закрытому порту падает быстро
    let out = plain(chunks);
    assert.ok(out.includes("(недоступно:"), "честная пометка о недоступности");
    // Ручной ID: fallback по N06.
    stdin.write("Ввести");
    await tick(100);
    stdin.write(ENTER);
    await tick(150);
    out = plain(chunks);
    assert.ok(out.includes("ID модели"), "запрос ID модели");
    stdin.write("hand-model\r");
    await tick(300);
    stdin.write("/status\r");
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("модель: hand-model"), "ручной ID применён");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N07: неверный ключ — настоящая HTTP-ошибка в меню модели", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-key-"));
  const stub = stubFetch({
    "/v1/models": () => new Response("unauthorized", { status: 401, statusText: "Unauthorized" }),
  });
  try {
    const env = mockEnv(path.join(dir, "config.json"), {
      HARNESS_BASE_URL: "http://example.test/v1",
    });
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("/model\r");
    await tick(300);
    const out = plain(chunks);
    assert.ok(out.includes("(недоступно:"), "пометка о недоступности");
    assert.ok(out.includes("HTTP 401"), "настоящая HTTP-ошибка показана");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    stub.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N07: отмена меню не теряет старую конфигурацию", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-cancel-"));
  try {
    const cfgPath = path.join(dir, "config.json");
    const env = mockEnv(cfgPath, { HARNESS_BASE_URL: "http://127.0.0.1:1/v1" });
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("/set model old-model\r");
    await tick(250);
    stdin.write("/model\r");
    await tick(500);
    stdin.write(ESC);
    await tick(900);
    const out = plain(chunks);
    assert.ok(out.includes("Select model"), "меню модели открывалось");
    stdin.write("/status\r");
    await tick(200);
    const out2 = plain(chunks);
    assert.ok(out2.includes("модель: old-model"), "старая модель на месте");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { model?: string };
    assert.equal(cfg.model, "old-model", "конфиг не изменён отменой");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N07: выбор сохраняется после перезапуска (конфиг, не env)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-restart-"));
  const cfgPath = path.join(dir, "config.json");
  try {
    const env1: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: cfgPath,
      HARNESS_BASE_URL: "http://127.0.0.1:1/v1",
    };
    const t1 = fakeTty();
    const done1 = startTui({ ...t1, env: env1, onExit: () => {} });
    await tick(80);
    t1.stdin.write("/model\r");
    await tick(500);
    t1.stdin.write("Ввести");
    await tick(100);
    t1.stdin.write(ENTER);
    await tick(150);
    t1.stdin.write("persist-model\r");
    await tick(300);
    t1.stdin.write("/exit\r");
    await tick(80);
    await done1;
    // Перезапуск со СВЕЖИМ env (без HARNESS_MODEL): модель должна прийти из конфига.
    const env2: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: cfgPath,
      HARNESS_BASE_URL: "http://127.0.0.1:1/v1",
    };
    const t2 = fakeTty();
    const done2 = startTui({ ...t2, env: env2, onExit: () => {} });
    await tick(80);
    t2.stdin.write("/status\r");
    await tick(200);
    const out = plain(t2.chunks);
    assert.ok(out.includes("модель: persist-model"), "модель из конфига после перезапуска");
    t2.stdin.write("/exit\r");
    await tick(80);
    await done2;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N07: запрос реально уходит на новую модель (openai + fetch-заглушка)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-real-"));
  const requests: Array<{ url: string; body: { model?: string } }> = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "old-m" }, { id: "new-m" }] });
    }
    if (url.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url, body });
      if (body.model === "incompatible") {
        return new Response("unsupported model", { status: 400, statusText: "Bad Request" });
      }
      return Response.json({
        id: "x",
        object: "chat.completion",
        created: 1,
        model: "new-m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok-stub" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const env: Record<string, string | undefined> = {
      HARNESS_PROVIDER: "openai",
      HARNESS_BASE_URL: "http://example.test/v1",
      HARNESS_MODEL: "old-m",
      HARNESS_PROTOCOL: "chat-completions",
      HARNESS_CONFIG: path.join(dir, "config.json"),
    };
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    // Смена модели через меню: фильтр «new-m».
    stdin.write("/model\r");
    await tick(300);
    stdin.write("new-m");
    await tick(100);
    stdin.write(ENTER);
    await tick(300);
    stdin.write("привет\r");
    await tick(400);
    const out = plain(chunks);
    assert.ok(out.includes("ok-stub"), "ответ заглушки отрисован");
    assert.equal(requests.length, 1, "ровно один запрос к серверу");
    assert.equal(requests[0]!.body.model, "new-m", "запрос ушёл на НОВУЮ модель");
    assert.ok(requests[0]!.url.endsWith("/v1/chat/completions"), "эндпоинт chat-completions");
    stdin.write("/set baseUrl http://other.test/v1\r");
    await tick(150);
    stdin.write("/set model incompatible\r");
    await tick(150);
    stdin.write("проверить другую модель\r");
    await tick(250);
    assert.equal(requests.at(-1)?.url, "http://other.test/v1/chat/completions");
    assert.equal(requests.at(-1)?.body.model, "incompatible");
    assert.match(plain(chunks), /HTTP 400/);
    assert.match(plain(chunks), /unsupported model/);
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N05: добавление OpenAI-compatible провайдера — имя, URL, ключ, протокол, модель", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-add-"));
  const stub = stubFetch({
    "/v1/models": () => Response.json({ data: [{ id: "srv-model" }] }),
  });
  try {
    const cfgPath = path.join(dir, "config.json");
    const env = mockEnv(cfgPath);
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("/model\r");
    await tick(300);
    stdin.write("Добавить");
    await tick(100);
    stdin.write(ENTER);
    await tick(200);
    let out = plain(chunks);
    assert.ok(out.includes("Добавить провайдера"), "меню провайдеров открыто");
    stdin.write("Другой");
    await tick(100);
    stdin.write(ENTER);
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("имя провайдера"), "запрос имени");
    stdin.write("myprov\r");
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("URL сервера"), "запрос URL");
    stdin.write("http://example.test/v1\r");
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("API-ключ"), "запрос ключа");
    stdin.write("secret\r");
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("Протокол API"), "меню протокола");
    stdin.write(ENTER); // Auto (sel 0)
    await tick(400); // fetch моделей (заглушка)
    out = plain(chunks);
    assert.ok(out.includes("Модель для myprov"), "меню моделей нового провайдера");
    stdin.write(ENTER); // srv-model (sel 0)
    await tick(400);
    out = plain(chunks);
    assert.ok(out.includes("провайдер добавлен: myprov"), "провайдер добавлен и активен");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      providers?: Record<string, { model?: string; baseUrl?: string; apiKey?: string }>;
      activeProvider?: string;
      backend?: string;
    };
    assert.equal(cfg.providers?.myprov?.model, "srv-model");
    assert.equal(cfg.providers?.myprov?.apiKey, "secret");
    assert.equal(cfg.activeProvider, "myprov");
    assert.equal(cfg.backend, "openai", "kind провайдера сохранён");
    // Статус: сервер нового провайдера.
    stdin.write("/status\r");
    await tick(250);
    out = plain(chunks);
    assert.ok(out.includes("сервер: http://example.test/v1"), "статус из нового провайдера");
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    stub.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- TUI: настройки (N09) и палитра (N08) ----

test("Esc отменяет добавление провайдера после ошибки URL, на ключе и при загрузке моделей", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-provider-esc-"));
  const cfgPath = path.join(dir, "config.json");
  const preferences = { backend: "mock", model: "current-model" };
  writeFileSync(cfgPath, JSON.stringify(preferences));
  const { stdin, stdout, chunks } = fakeTty();
  const originalFetch = globalThis.fetch;
  const { promise: models, resolve: resolveModels } = Promise.withResolvers<Response>();
  let lookupSignal: AbortSignal | null | undefined;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "http://example.test/v1/models") {
      lookupSignal = init?.signal;
      return models;
    }
    return Response.json({ data: [] });
  };
  t.after(() => {
    resolveModels(Response.json({ data: [] }));
    globalThis.fetch = originalFetch;
    stdin.end();
    rmSync(dir, { recursive: true, force: true });
  });
  await startTui({ stdin, stdout, env: mockEnv(cfgPath, { HARNESS_SAVE_SESSIONS: "0" }), onExit() {} });
  const typeAndWait = async (keys: string, label: string) => {
    chunks.length = 0;
    stdin.write(keys);
    assert.ok(await waitForText(chunks, label), `ожидался экран «${label}»`);
  };
  const openUrl = async () => {
    await typeAndWait("/model\r", "Select model");
    await typeAndWait("Добавить\r", "Другой OpenAI-compatible");
    await typeAndWait("Другой\r", "имя провайдера");
    await typeAndWait("new-provider\r", "URL сервера");
  };
  await openUrl();
  await typeAndWait("wrong-url\r", "URL должен начинаться");
  await typeAndWait(ESC, "Light Harness 1.0");
  assert.doesNotMatch(plain(chunks), /URL должен начинаться/);

  await openUrl();
  await typeAndWait("http://example.test/v1\r", "API-ключ");
  await typeAndWait("draft-secret" + ESC, "Light Harness 1.0");
  assert.doesNotMatch(plain(chunks), /draft-secret/);

  await openUrl();
  await typeAndWait("http://example.test/v1\r", "API-ключ");
  await typeAndWait(ENTER, "Протокол API");
  await typeAndWait(ENTER, "Получаю список моделей");
  await typeAndWait(ESC, "Light Harness 1.0");
  assert.equal(lookupSignal?.aborted, true);
  resolveModels(Response.json({ data: [{ id: "late-model" }] }));
  await tick();
  assert.doesNotMatch(plain(chunks), /late-model|Модель для new-provider/);
  assert.deepEqual(JSON.parse(readFileSync(cfgPath, "utf8")), preferences);
  stdin.write("/exit\r");
});

test("N09: меню настроек — reasoning, валидация контекста, глифы, режим (этап 6)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-set-"));
  try {
    const cfgPath = path.join(dir, "config.json");
    const env = mockEnv(cfgPath);
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(180);
    stdin.write("/settings\r");
    await tick(150);
    let out = plain(chunks);
    assert.ok(out.includes("Settings"), "меню настроек открыто");
    // Настройка Reasoning открывает отдельное меню.
    stdin.write("Reasoning");
    await tick(100);
    stdin.write(ENTER);
    assert.ok(await waitForText(chunks, "Отображение reasoning"));
    stdin.write(DOWN + ENTER);
    assert.ok(await waitForText(chunks, "(reasoning раскрывается)"));
    out = plain(chunks);
    // Контекст: невалидное → повтор; валидное → применено.
    stdin.write("/settings\r");
    await tick(150);
    stdin.write("Контекст");
    await tick(100);
    stdin.write(ENTER);
    assert.ok(await waitForText(chunks, "Контекст в токенах"), "меню контекста");
    stdin.write(DOWN + ENTER);
    assert.ok(await waitForText(chunks, "Контекст в токенах (Esc"), "запрос контекста");
    stdin.write("abc\r");
    await tick(350);
    out = plain(chunks);
    assert.ok(out.includes("целое число >0"), `невалидное значение отклонено (N09): ${out}`);
    stdin.write("32768\r");
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("контекст 32768 токенов"), "значение применено");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { contextTokens?: number };
    assert.equal(cfg.contextTokens, 32768, "сохранено в конфиге");
    // Глифы: подменю → nerd.
    stdin.write("/settings\r");
    await tick(150);
    stdin.write("Глифы");
    await tick(100);
    stdin.write(ENTER);
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("Глифы (icons)"), "подменю глифов");
    stdin.write(ENTER); // sel 0 = nerd
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("(глифы: nerd)"), "глифы применены");
    stdin.write("/set icons auto\r");
    assert.ok(await waitForText(chunks, "📁"), "значок папки применён");
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).icons, "auto");
    // Режим агента доступен из того же меню и сохраняется.
    stdin.write("/settings\r");
    await tick(150);
    stdin.write("Режим");
    await tick(100);
    stdin.write(ENTER);
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("Select mode"), "открыт выбор режима");
    stdin.write(DOWN);
    stdin.write(ENTER);
    await tick(160);
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).mode, "high");
    stdin.write("черновик\t");
    await tick(120);
    assert.ok(plain(chunks).split("Select mode").length >= 3, "Tab с черновиком открывает выбор режима");
    const beforeCancel = chunks.length;
    stdin.write(ESC);
    await tick(700);
    assert.match(plain(chunks.slice(beforeCancel)), /черновик/);
    stdin.write("\x15/effort\r");
    assert.ok(await waitForText(chunks, "Поиск уровня…"));
    stdin.write("medium" + ENTER);
    assert.ok(await waitForText(chunks, "сохранено в конфиг; провайдер пересоздан"));
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).reasoningEffort, "medium");
    stdin.write("/settings\rПровайдер модели\r");
    assert.ok(await waitForText(chunks, "Поиск провайдера…"));
    stdin.write(CTRL_P + "/set\rprotocol\r");
    assert.ok(await waitForText(chunks, "Поиск протокола…"));
    stdin.write("responses" + ENTER);
    await tick();
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).protocol, "responses");
    stdin.write("/set contextTokens\rauto\r");
    assert.ok(await waitForText(chunks, "контекст определяется автоматически"));
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).contextTokens, undefined);
    assert.equal(env.HARNESS_CTX, undefined);
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI switches and persists the search provider without printing its key", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-search-"));
  const cfgPath = path.join(dir, "config.json");
  const { stdin, stdout, chunks } = fakeTty();
  const { promise: exited, resolve } = Promise.withResolvers<void>();
  try {
    const env = mockEnv(cfgPath, { HARNESS_SEARCH_PROVIDER: "builtin", BRAVE_SEARCH_API_KEY: "fake-hidden-token", HARNESS_SAVE_SESSIONS: "0" });
    await startTui({ stdin, stdout, env, onExit: () => resolve() });
    stdin.write("/search status\r");
    assert.ok(await waitForText(chunks, "builtin → встроенный поиск"));
    const beforeMenu = chunks.length;
    stdin.write("/search\r");
    assert.ok(await waitForText(chunks, "Провайдер веб-поиска"));
    assert.match(plain(chunks.slice(beforeMenu)), /› +Встроенный поиск/);
    stdin.write("brave");
    stdin.write(ENTER);
    assert.ok(await waitForText(chunks, "brave → Brave Search API"));
    const config = readFileSync(cfgPath, "utf8");
    assert.equal(JSON.parse(config).searchProvider, "brave");
    assert.doesNotMatch(config + plain(chunks), /fake-hidden-token/);
    stdin.write("/search builtin\r");
    await tick();
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).searchProvider, "builtin");
    const beforeShortcut = chunks.length;
    stdin.write("черновик\x1bs");
    await tick();
    assert.match(plain(chunks.slice(beforeShortcut)), /Провайдер веб-поиска/);
    const beforeCancel = chunks.length;
    stdin.write(CTRL_P);
    await tick();
    assert.match(plain(chunks.slice(beforeCancel)), /черновик/);
  } finally {
    stdin.write("\x03");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI selects Chat Plus and opens the log of a background job", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-chat-plus-"));
  const cfgPath = path.join(dir, "config.json");
  const { stdin, stdout, chunks } = fakeTty();
  const { promise: exited, resolve } = Promise.withResolvers<void>();
  try {
    await startTui({ stdin, stdout, env: mockEnv(cfgPath, { HARNESS_SAVE_SESSIONS: "0" }), onExit: () => resolve() });
    stdin.write("/mode chat plus\r");
    assert.ok(await waitForText(chunks, "Chat Plus"));
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).mode, "chat-plus");
    stdin.write("/jobs start echo job-output-marker\r");
    assert.ok(await waitForText(chunks, "/jobs log 1"));
    stdin.write("/jobs\r");
    assert.ok(await waitForText(chunks, "Фоновые задачи"));
    assert.ok(await waitForText(chunks, "echo job-output-marker"));
    const beforeLog = chunks.length;
    stdin.write(CTRL_P + "/jobs log\r");
    assert.ok(await waitForText(chunks, "Журнал фоновой задачи"));
    stdin.write("job-output-marker" + ENTER);
    // The Windows supervisor can still be starting when the menu is opened.
    // Reopen the log until the job reports its final status.
    const deadline = Date.now() + 5000;
    while (!plain(chunks.slice(beforeLog)).includes("код 0") && Date.now() < deadline) {
      await tick(120);
      stdin.write("/jobs log 1\r");
    }
    assert.ok(await waitForText(chunks, "код 0"));
    assert.match(plain(chunks.slice(beforeLog)), /job-output-marker/);
  } finally {
    stdin.write("\x03");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N08: Ctrl+P — палитра команд, фильтр, выполнение, toggle", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-pal-"));
  try {
    const env = mockEnv(path.join(dir, "config.json"));
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write(CTRL_P);
    await tick(150);
    let out = plain(chunks);
    assert.ok(out.includes("Команды"), "палитра открыта");
    // Повторный Ctrl+P — закрыть.
    const beforeClose = chunks.length;
    stdin.write(CTRL_P);
    await tick(200);
    out = plain(chunks.slice(beforeClose));
    assert.ok(out.includes("Light Harness 1.0"), "toggle вернул стартовый экран");
    assert.ok(!out.includes("(отменено)"), "закрытие меню не добавляет запись");
    // Снова открыть, отфильтровать и выполнить /workspace.
    stdin.write(CTRL_P);
    await tick(150);
    stdin.write("work");
    await tick(100);
    stdin.write(ENTER);
    await tick(200);
    out = plain(chunks);
    assert.ok(out.includes("Choose workspace"), "палитра выполнила /workspace");
    stdin.write(ESC);
    await tick(700);
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("пустая сессия сохраняет главный экран после настройки, отчёта и отмены ручного ввода", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-home-return-"));
  const env = mockEnv(path.join(dir, "config.json"), { HARNESS_SAVE_SESSIONS: "0" });
  const { stdin, stdout, chunks } = fakeTty();
  await startTui({ stdin, stdout, env, onExit: () => {} });
  const rows = new Map<number, string>();
  let nextChunk = 0;
  const frame = () => {
    for (const chunk of chunks.slice(nextChunk)) {
      for (const match of chunk.matchAll(/\x1b\[(\d+)H((?:(?!\x1b\[\d+H)[^\r\n])*?)\x1b\[K/g)) {
        rows.set(Number(match[1]), plain([match[2]!]));
      }
    }
    nextChunk = chunks.length;
    return [...rows.values()].join("\n");
  };
  try {
    assert.match(frame(), /Light Harness 1\.0/);
    stdin.write("/set model changed-model\r");
    await tick(150);
    assert.match(frame(), /Light Harness 1\.0[\s\S]*changed-model|changed-model[\s\S]*Light Harness 1\.0/);

    stdin.write("/status\r");
    await tick();
    assert.match(frame(), /модель: changed-model/);
    stdin.write("/clear\r");
    await tick();
    assert.match(frame(), /Light Harness 1\.0/);

    stdin.write("/workspace\r");
    assert.equal(await waitForText(chunks, "Choose workspace"), true, "меню workspace открыто");
    stdin.write("Ввести\r");
    assert.equal(await waitForText(chunks, "путь к workspace"), true, "запрос пути открыт");
    assert.match(frame(), /путь к workspace/);
    stdin.write("draft-value" + ESC);
    await tick(750);
    assert.match(frame(), /Light Harness 1\.0/);
    assert.doesNotMatch(frame(), /путь к workspace|draft-value|\(отменено\)/);

    stdin.write("first-chat-prompt\r");
    await tick();
    assert.match(frame(), /first-chat-prompt/);
    assert.doesNotMatch(frame(), /Light Harness 1\.0/);
    stdin.write("/settings\r");
    await tick();
    stdin.write("\x03");
    await tick();
    assert.match(frame(), /first-chat-prompt/);
    assert.doesNotMatch(frame(), /Light Harness 1\.0/);
    stdin.write("/clear\r");
    await tick();
    assert.match(frame(), /Light Harness 1\.0/);
    assert.doesNotMatch(frame(), /first-chat-prompt/);
  } finally {
    stdin.write("/exit\r");
    stdin.end();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N08: меню во время генерации недоступно с подсказкой", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-s5-palbusy-"));
  try {
    const env = mockEnv(path.join(dir, "config.json"), {
      HARNESS_MOCK_SCRIPT: JSON.stringify([{ content: "медленный" }]),
      HARNESS_MOCK_DELAY: "300",
    });
    const { stdin, stdout, chunks } = fakeTty();
    const done = startTui({ stdin, stdout, env, onExit: () => {} });
    await tick(80);
    stdin.write("запрос\r");
    await tick(80);
    stdin.write(CTRL_P);
    await tick(100);
    const out = plain(chunks);
    assert.ok(out.includes("генерация идёт"), "палитра отклонена во время генерации");
    await tick(500);
    stdin.write("/exit\r");
    await tick(80);
    await done;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
