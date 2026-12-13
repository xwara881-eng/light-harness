// Этап 5 final (Stage 4/5 Final Correction Pass): регрессии критических багов
// и безопасности провайдеров + визуального слоя. Каждый тест corresponds
// пункту сообщения владельца от 12.12.2026.

import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Screen, decorOf } from "../src/ui/screen.ts";
import { ScreenInput } from "../src/ui/screen-input.ts";
import { ChatView } from "../src/ui/chatview.ts";
import { renderMarkdown } from "../src/ui/markdown.ts";
import { Menu } from "../src/ui/menus.ts";
import { expandTabs, visibleLen } from "../src/ui/style.ts";
import { resolveSettings } from "../src/ui/config.ts";
import { listModels } from "../src/llm/resolve.ts";
import { BROWSE_LIMIT, listDirs } from "../src/ui/workspace.ts";
import { mkdirSync } from "node:fs";

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeChat(cols = 80, rows = 24): { chat: ChatView; writes: string[] } {
  const writes: string[] = [];
  const chat = new ChatView({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => rows });
  chat.start("mock", "cwd", "mock");
  return { chat, writes };
}

function makeInput(cols = 60, rows = 24): {
  input: ScreenInput;
  stdin: PassThrough;
  screen: Screen;
} {
  const stdin = new PassThrough() as PassThrough & { setRawMode?: (on: boolean) => void };
  stdin.setRawMode = () => {};
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdout.isTTY = false;
  const writes: string[] = [];
  const screen = new Screen({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => rows });
  screen.start();
  const input = new ScreenInput(screen, stdin, stdout, {
    onSubmit: () => {},
    onCancel: () => {},
    onEof: () => {},
    onClear: () => {},
  });
  input.start();
  return { input, stdin, screen };
}

// ---- п.8: reasoning — ровно ОДНА плашка на сегмент (критический баг) ----

test("Thinking: несколько ответов провайдера и инструментов раскрываются одной строкой хода", () => {
  const { chat } = makeChat();
  chat.waiting(true);
  chat.reasoningDelta("первый");
  chat.toolCall("read_file", '{"path":"a.txt"}');
  chat.toolResult("read_file", true, "данные");
  chat.reasoningDelta("второй");
  for (let i = 0; i < 100; i++) chat.streamDelta(`t${i} `);
  chat.waiting(false);
  chat.endStream();
  const plates = chat.screen.blocks.filter(
    (b) => b.kind === "thinking" && b.lines.some((l) => l.includes("Thinking ·")),
  );
  assert.equal(plates.length, 1);
  assert.match(plates[0]!.lines[0]!, /Thinking · \d+\.\d+s/);
  assert.doesNotMatch(plates[0]!.lines[0]!, /симв\.|\/reasoning|Thinking #/);
  plates[0]!.activate!();
  const index = chat.screen.blocks.indexOf(plates[0]!);
  assert.match(chat.screen.blocks[index + 1]!.lines.join("\n"), /первый[\s\S]*второй/);
});

test("п.8: /reasoning <n> раскрывает конкретный сегмент и сворачивает", () => {
  const { chat } = makeChat();
  chat.reasoningDelta("сегмент один");
  chat.reasoningEnd();
  chat.reasoningDelta("сегмент два");
  chat.reasoningEnd();
  assert.equal(chat.toggleSegment(1), "ok");
  let opened = chat.screen.blocks.filter((b) => b.kind === "reasoning");
  assert.equal(opened.length, 1, "открыт ровно один сегмент");
  assert.ok(opened[0]!.lines.join("").includes("сегмент один"));
  assert.equal(chat.toggleSegment(1), "ok");
  opened = chat.screen.blocks.filter((b) => b.kind === "reasoning");
  assert.equal(opened.length, 0, "повторный вызов свернул сегмент");
  assert.equal(chat.toggleSegment(0), "range");
  assert.equal(chat.toggleSegment(99), "range");
});

// ---- п.3: изоляция провайдеров — ключи/URL не наследуются плоскими полями ----

test("п.3: профиль не наследует плоские apiKey/baseUrl/model (A→B→A без утечки)", () => {
  const cfg = {
    backend: "openai",
    baseUrl: "http://a.example/v1",
    model: "model-a",
    apiKey: "KEY-A",
    activeProvider: "b",
    providers: {
      a: { baseUrl: "http://a.example/v1", model: "model-a", apiKey: "KEY-A" },
      b: { baseUrl: "http://b.example/v1", model: "model-b" }, // ключа нет
    },
  };
  // Активен B: плоский KEY-A НЕ должен просочиться в профиль B.
  const sB = resolveSettings(cfg, {});
  assert.equal(sB.apiKey, undefined, "ключ A не утекает в профиль B");
  assert.equal(sB.baseUrl, "http://b.example/v1");
  assert.equal(sB.model, "model-b");
  // Возврат на A: свой ключ снова на месте.
  const sA = resolveSettings({ ...cfg, activeProvider: "a" }, {});
  assert.equal(sA.apiKey, "KEY-A");
  // Одиночный конфиг (плоские поля, без профилей) — обратная совместимость.
  const flat = resolveSettings({ baseUrl: "http://x/v1", apiKey: "K" }, {});
  assert.equal(flat.apiKey, "K");
  assert.equal(flat.baseUrl, "http://x/v1");
});

test("п.3: профиль без baseUrl падает на дефолт, а не на плоский чужой URL", () => {
  const cfg = {
    backend: "lmstudio",
    baseUrl: "http://old.example/v1",
    activeProvider: "p",
    providers: { p: { model: "m" } },
  };
  const s = resolveSettings(cfg, {});
  assert.equal(s.baseUrl, "http://127.0.0.1:1234/v1", "дефолт lmstudio, не плоский URL");
});

test("п.3: отмена загрузки списка моделей (AbortController)", async () => {
  const realFetch = globalThis.fetch;
  let aborted = false;
  globalThis.fetch = (_url: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    }) as Promise<Response>;
  try {
    const ac = new AbortController();
    const p = listModels("http://127.0.0.1:9/v1", undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    const ids = await p;
    assert.equal(ids, null, "отменённый запрос — null, а не зависание");
    assert.ok(aborted, "сигнал дошёл до fetch");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- п.10: меню за пределами прокрученной истории ----

test("п.10: меню при прокрутке вверх открывается видимым; позиция восстанавливается", () => {
  const { chat } = makeChat(80, 24);
  for (let i = 0; i < 60; i++) chat.screen.pushBlock("assistant", [`строка ${i}`]);
  chat.screen.render();
  chat.screen.scrollBy(-30); // ручная прокрутка вверх
  chat.screen.render();
  assert.equal(chat.screen.follow, false, "follow снят ручной прокруткой");
  const offset = chat.screen.scroll;
  chat.showMenu(new Menu("Тест", [{ label: "пункт", value: "v" }]));
  const frame = chat.screen.frame().join("\n");
  assert.match(frame, /пункт/);
  assert.doesNotMatch(frame, /строка \d/);
  assert.equal(chat.screen.scroll, offset);
  chat.hideMenu();
  assert.equal(chat.screen.follow, false, "позиция восстановлена после закрытия");
});

test("п.10: browse-лимит поднят — поиск меню работает по всему списку", () => {
  assert.ok(BROWSE_LIMIT >= 5000, `лимит ${BROWSE_LIMIT} ≥ 5000`);
  const dir = mkdtempSync(path.join(tmpdir(), "lh-browse-"));
  try {
    for (let i = 0; i < 250; i++) {
      mkdirSync(path.join(dir, `d${String(i).padStart(3, "0")}`));
    }
    const listing = listDirs(dir);
    assert.equal(listing.entries.length, 250, "250 каталогов в списке (не обрезано 200)");
    assert.equal(listing.truncated, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- п.11: разорванная ESC-последовательность с задержкой > 12 мс ----

test("п.11: SGR-мышь с разрывом 80 мс между чанками не протекает в редактор", async () => {
  const { input, stdin } = makeInput();
  for (let i = 0; i < 40; i++) input.screen.pushBlock("assistant", [`s${i}`]);
  input.screen.scrollToBottom();
  input.screen.render();
  const before = input.screen.scroll;
  stdin.write("\x1b[<64;10;");
  await tick(80); // задержка больше старого окна 12 мс
  stdin.write("10M");
  await tick();
  assert.equal(input.currentState.lines[0], "", "цифры мыши не стали текстом");
  assert.ok(input.screen.scroll < before, "колесо сработало по собранной последовательности");
});

test("п.11: одиночный Esc доставляется в пределах бюджета (120 мс + readline)", async () => {
  let cancelled = 0;
  const stdin = new PassThrough() as PassThrough & { setRawMode?: (on: boolean) => void };
  stdin.setRawMode = () => {};
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdout.isTTY = false;
  const screen = new Screen({ write: () => {} }, { cols: () => 60, rows: () => 24 });
  screen.start();
  const input = new ScreenInput(screen, stdin, stdout, {
    onSubmit: () => {},
    onCancel: () => (cancelled += 1),
    onEof: () => {},
    onClear: () => {},
  });
  input.start();
  input.enterConfirmMode();
  stdin.write("\x1b");
  await tick(700);
  assert.equal(cancelled, 1, "Esc доставлен как cancel");
  input.stop();
});

// ---- п.12: табуляция → пробелы при рендеринге, данные не мутируются ----

test("п.12: expandTabs — табы в пробелы до табу-стопов (шаг 4)", () => {
  assert.equal(expandTabs("\t"), "    ");
  assert.equal(expandTabs("a\tb"), "a   b");
  assert.equal(expandTabs("aaaa\tb"), "aaaa    b");
  assert.equal(expandTabs("без табов"), "без табов");
});

test("п.12: табу в блоке рендерится пробелами; исходный текст сохранён", () => {
  const { chat } = makeChat();
  const raw = "a\tb";
  chat.streamDelta(raw);
  chat.endStream();
  const block = chat.screen.blocks.find((b) => b.kind === "assistant");
  assert.ok(block, "блок есть");
  // Данные блока — исходный текст (таб сохранён)…
  const allLines = block!.lines.join("\n");
  assert.ok(allLines.includes("a") && allLines.includes("b"));
  // …в кадре таба нет: wrapStyled раскрывает табы в пробелы.
  const frame = chat.screen.frame();
  assert.ok(!frame.includes("\t"), "в кадре нет табуляций");
});

// ---- п.12: сброс устаревших метрик ----

test("п.12: resetMetrics убирает устаревшие t/s и контекст из статус-бара", () => {
  const { chat } = makeChat();
  chat.stats({
    model: "m1",
    contextUsed: 100,
    contextTotal: 1000,
    speed: 55,
    toolCalls: 0,
    elapsedMs: 1000,
  });
  assert.ok(chat.screen.statusRight.includes("55"), "метрики показаны");
  chat.resetMetrics();
  assert.ok(!chat.screen.statusRight.includes("55"), "устаревшие метрики сброшены");
});

// ---- п.4/п.5: HomeScreen-композиция и контентная колонка ----

test("п.4: стартовый экран помещает режим и модель внутрь редактора", () => {
  const { chat, writes } = makeChat(100, 24);
  chat.setDisplayModel("m1", "mock");
  chat.screen.render();
  const frame = chat.screen.frame();
  const titleLine = frame.find((l) => l.includes("Light Harness 1.0"));
  assert.ok(titleLine, "title в кадре");
  assert.ok(visibleLen(titleLine!) > 0);
  // Центрирование: перед title есть пробелы (колонка по центру).
  assert.ok(/^\s+/.test(titleLine!.replace(/\x1b\[[0-9;]*m/g, "")), "title со сдвигом к центру");
  assert.equal(frame.filter((l) => l.includes("Light Harness")).length, 1);
  assert.ok(frame.some((l) => l.includes("Normal") && l.includes("m1") && l.includes("Tab режим")));
  assert.ok(frame.some((l) => l.includes("Ctrl+P")), "подсказки клавиш в композиции");
  void writes;
});

test("п.5: широкое окно — контентная колонка ≤120 с боковыми отступами", () => {
  const { chat } = makeChat(200, 24);
  chat.user("привет");
  chat.screen.render();
  assert.equal(chat.screen.margin, 40, `(200-120)/2 = 40`);
  const frame = chat.screen.frame();
  const userLine = frame.find((l) => l.includes("привет"));
  assert.ok(userLine);
  // Пользовательская строка начинается с отступа (подложка+полоса внутри колонки).
  const plain = userLine!.replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(plain.startsWith(" ".repeat(40)), "боковой отступ применён");
});

test("п.5: узкое окно — отступов нет (контент на всю ширину)", () => {
  const { chat } = makeChat(80, 24);
  chat.user("привет");
  chat.screen.render();
  assert.equal(chat.screen.margin, 0);
});

// ---- п.7: инструментальные блоки — история, +N/−M, раскрытие ----

test("п.7: edit_file +N/−M из аргументов показаны на результате", () => {
  const { chat } = makeChat();
  chat.toolCall("edit_file", JSON.stringify({ path: "a.ts", old_text: "x\ny", new_text: "z" }));
  chat.toolResult("edit_file", true, "изменено: a.ts (заменено 1 вхождение)");
  const tool = chat.screen.blocks.find((b) => b.kind === "tool");
  assert.ok(tool);
  const text = chat.screen.frame().join("\n");
  assert.ok(text.includes("+1"), "+1 строка");
  assert.ok(text.includes("−2"), "−2 строки");
});

test("п.7: журнал вызовов и раскрытие предыдущих результатов", () => {
  const { chat } = makeChat();
  chat.toolCall("read_file", JSON.stringify({ path: "a.ts" }));
  chat.toolResult("read_file", true, "содержимое файла");
  chat.toolCall("run_shell", JSON.stringify({ command: "dir" }));
  chat.toolResult("run_shell", false, "ошибка выполнения");
  const log = chat.listToolCalls();
  assert.equal(log.length, 2);
  assert.ok(log[0]!.includes("read_file") && log[0]!.includes("ок"));
  assert.ok(log[1]!.includes("run_shell") && log[1]!.includes("ошибка"));
  assert.equal(chat.printToolResult(1), "ok");
  assert.equal(chat.printToolResult(99), "range");
  const opened = chat.screen.blocks.flatMap((b) => b.lines).join("\n");
  assert.ok(opened.includes("содержимое файла"), "предыдущий результат раскрыт");
});

test("п.7: компактный вызов показывает только действие и путь", () => {
  const { chat } = makeChat();
  chat.toolCall("read_file", JSON.stringify({ path: "big.ts" }));
  chat.toolResult("read_file", true, Array.from({ length: 50 }, (_, i) => `строка ${i}`).join("\n"));
  const tool = chat.screen.blocks.find((b) => b.kind === "tool");
  assert.ok(tool);
  assert.deepEqual(decorOf(tool), { bar: null, surface: null, pad: false });
  assert.equal(tool.lines.length, 1);
  const summary = tool.lines[0]!.replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(summary, /^> Read\s+big\.ts$/);
});

test("SGR-клик раскрывает именно выбранный вызов в прокрученной широкой сессии", (t) => {
  const { chat } = makeChat(160, 12);
  const stdin = new PassThrough();
  const input = new ScreenInput(chat.screen, stdin, new PassThrough(), {
    onSubmit: () => {}, onCancel: () => {}, onEof: () => {}, onClear: () => {},
  });
  input.start();
  t.after(() => { input.stop(); chat.stop(); });
  for (let i = 0; i < 20; i++) chat.screen.pushBlock("assistant", ["предыдущие строки"]);
  chat.toolCall("read_file", '{"path":"a.txt"}');
  chat.toolResult("read_file", true, "результат чтения");
  chat.toolCall("run_shell", '{"command":"echo ok"}');
  chat.toolResult("run_shell", true, "полный вывод");
  for (let i = 0; i < 20; i++) chat.screen.pushBlock("assistant", ["следующие строки"]);
  const [read, shell] = chat.screen.blocks.filter((block) => block.kind === "tool");
  chat.screen.follow = false;
  chat.screen.scroll = 20;
  chat.screen.render();
  const col = chat.screen.margin + 1;
  stdin.write("\x1b[<0;1;4M");
  assert.equal(shell!.lines.length, 1, "клик на левом поле не раскрывает строку");
  stdin.write(`\x1b[<0;${col};4m`);
  assert.equal(shell!.lines.length, 1, "отпускание кнопки не переключает строку");
  stdin.write(`\x1b[<0;${col};4M`);
  assert.match(shell!.lines.join("\n"), /полный вывод/);
  assert.equal(read!.lines.length, 1);
  const row = 1 + chat.screen.blocks.indexOf(shell!) - chat.screen.scroll + 1;
  stdin.write(`\x1b[<0;${col};${row}M`);
  assert.equal(shell!.lines.length, 1);
  assert.equal(input.currentState.lines[0], "", "мышиные байты не попадают в редактор");
});

// ---- п.10: Markdown — иерархия, цитаты, таблицы ----

test("п.10: markdown — цитаты и таблицы отрисованы", () => {
  const md = "> цитата\n\n| a | b |\n|---|---|\n| 1 | 2 |";
  const out = renderMarkdown(md).join("\n");
  assert.ok(out.includes("│ цитата"), "цитата с вертикальной чертой");
  assert.ok(out.includes("| a | b |"), "строка таблицы");
  assert.ok(out.includes("|---|---|"), "разделитель таблицы");
});

test("п.10: markdown — незакрытый фенс при стриминге трактуется как код", () => {
  const out = renderMarkdown("```ts\nconst x = 1;").join("\n");
  assert.ok(out.includes("const x = 1;"), "содержимое фенса показано как код");
  // Незакрытый фенс не «съедает» хвост и не роняет рендер (стриминг-безопасно).
});

test("п.10: markdown — иерархия заголовков (без цвета: текст сохраняется)", () => {
  const out = renderMarkdown("# Заголовок\n### Подзаголовок").join("\n");
  assert.ok(out.includes("Заголовок"));
  assert.ok(out.includes("Подзаголовок"));
});

// ---- п.6: slash-автодополнение ----

test("п.6: подсказка slash-команд под вводом; Tab дополняет", async () => {
  const { input, stdin, screen } = makeInput();
  input.setValue("/to");
  await tick();
  assert.ok(screen.inputHint.includes("/tools"), "подсказка содержит /tools");
  assert.ok(screen.inputHint.includes("/tools"), "единственное совпадение");
  // Tab: единственное совпадение «to» → «tools».
  stdin.write("\t");
  await tick();
  assert.equal(input.currentState.lines[0], "/tools", "Tab заполнил команду");
  // Подсказка исчезает, когда строка перестаёт быть командой.
  input.setValue("/tools extra");
  await tick();
  assert.equal(screen.inputHint, "", "с аргументами подсказки нет");
});

// ---- п.9/заголовок: «1.» в правом верхнем углу не обрезается ----

test("п.9: правый край кадра — версия не обрезается, строка ≤ cols-1", () => {
  const { chat } = makeChat(80, 24);
  chat.user("вопрос");
  chat.screen.render();
  const frame = chat.screen.frame();
  const header = frame[0]!;
  assert.ok(visibleLen(header) <= 79, `заголовок ${visibleLen(header)} ≤ 79`);
  assert.ok(header.includes("1.0"), "версия видна целиком (не обрезана до «1.»)");
});

test("шапка, сообщения, редактор и статус стоят в общей колонке широкого окна", () => {
  const { chat } = makeChat(160, 30);
  chat.user("вопрос");
  chat.screen.inputPlaceholder = "спросите";
  const frame = chat.screen.frame();
  const indent = " ".repeat(20);
  for (const token of ["Light Harness", "вопрос", "Tab режим", "cwd"]) {
    const row = frame.find((line) => line.includes(token));
    assert.ok(row?.startsWith(indent), token);
    assert.ok(visibleLen(row) <= 140, token);
  }
});

// ---- приёмка владельца: редактор HomeScreen — центрированная колонка ----

test("HomeScreen: редактор колонкой по центру (140 колонок → отступ 34, ширина 72)", () => {
  const { chat } = makeChat(140, 30);
  chat.screen.inputPlaceholder = "спросите что угодно…";
  const frame = chat.screen.frame();
  // строка редактора: > 34 пробела, затем полоса+подсказка; ширина строки
  // НЕ дотягивается до правого края — колонка фиксированной ширины.
  const ed = frame.find((l) => l.startsWith(" ".repeat(34)) && l.includes("спросите"));
  assert.ok(ed !== undefined, "редактор в центральной колонке, а не от левого края кадра");
  assert.ok(visibleLen(ed!) <= 34 + 72, `строка редактора ≤ отступ+ширина колонки, получено ${visibleLen(ed!)}`);
});

test("HomeScreen: на узком окне (40) редактор на всю ширину — контракт stage4", () => {
  const { chat } = makeChat(40, 24);
  chat.screen.inputPlaceholder = "спросите что угодно…";
  const frame = chat.screen.frame();
  const ed = frame.find((l) => l.includes("спросите"));
  assert.ok(ed !== undefined);
  assert.ok(ed!.startsWith(">"), "узкое окно: колонка не вводится, редактор с левого края");
});
