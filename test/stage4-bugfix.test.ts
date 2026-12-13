// Регрессии bugfix-pass по замечаниям независимого ревью этапа 4 (пункты
// 1–10; пункт 11 — Linux/Node 22.16 — отложен по решению владельца).
// Тесты бьют по РЕАЛЬНОМУ потоку байтов в stdin (не прямым вызовом onKey),
// где замечание касается доставки через readline.

import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { homedir } from "node:os";

import { Screen, wrapStyled, surfaceRow, fitSides, layoutInputLines, BAR_WIDTH } from "../src/ui/screen.ts";
import { ScreenInput } from "../src/ui/screen-input.ts";
import { ChatView } from "../src/ui/chatview.ts";
import { sanitizeExternal, setColorEnabled, visibleLen } from "../src/ui/style.ts";

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeInput(cols = 60, rows = 24): {
  input: ScreenInput;
  stdin: PassThrough;
  writes: string[];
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
  return { input, stdin, writes, screen };
}

function makeChat(cols = 80, rows = 24): { chat: ChatView; writes: string[] } {
  const writes: string[] = [];
  const chat = new ChatView({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => rows });
  chat.start("mock", "cwd", "mock");
  return { chat, writes };
}

// ---- п.1: bracketed paste сохраняет регистр, пробелы, табы, CRLF ----

test("п.1: paste через реальный поток — регистр/пробелы/табу/CRLF сохранены", async () => {
  const { input, stdin } = makeInput();
  stdin.write("\x1b[200~He LLO\tWOR");
  await tick();
  stdin.write("\r\nx");
  await tick();
  stdin.write("\x1b[201~");
  await tick();
  assert.equal(input.currentState.lines.length, 2, "CRLF — один перенос, две строки");
  assert.equal(input.currentState.lines[0], "He LLO\tWOR", "регистр, пробелы и таб не потеряны");
  assert.equal(input.currentState.lines[1], "x");
  assert.equal(input.currentState.row, 1);
});

test("п.1: paste посимвольно (терминал шлёт дельты) — сборка точна", async () => {
  const { input, stdin } = makeInput();
  stdin.write("\x1b[200~");
  await tick();
  for (const ch of ["A", "b", " ", "C", "\t", "D", "\r", "E"]) stdin.write(ch);
  await tick();
  stdin.write("\x1b[201~");
  await tick();
  assert.equal(input.currentState.lines.join("\n"), "Ab C\tD\nE");
});

// ---- п.3: SGR/X10-мышь не просачивается в редактор (реальный поток) ----

test("п.3: SGR-мышь не попадает в редактор, колесо прокручивает", async () => {
  const { input, stdin, screen } = makeInput();
  for (let i = 0; i < 40; i++) screen.pushBlock("assistant", [`s${i}`]);
  screen.scrollToBottom();
  screen.render();
  const before = screen.scroll;
  stdin.write("\x1b[<64;10;10M"); // колесо вверх, один chunk
  await tick();
  assert.equal(input.currentState.lines[0], "", "цифры мыши не стали текстом");
  assert.ok(screen.scroll < before, "колесо прокрутило историю");
  // последовательность, разрезанная между chunks
  stdin.write("\x1b[<");
  await tick(10);
  stdin.write("65;1;1M");
  await tick();
  assert.equal(input.currentState.lines[0], "", "разрезанная SGR не просочилась");
  // клик игнорируется редактором
  stdin.write("\x1b[<0;5;5m");
  await tick();
  assert.equal(input.currentState.lines[0], "");
});

test("п.3: X10-мышь (ESC[M + 3 байта) не просачивается в редактор", async () => {
  const { input, stdin } = makeInput();
  stdin.write("\x1b[M" + String.fromCharCode(0x20, 0x01, 0x01));
  await tick();
  stdin.write("ok");
  await tick();
  assert.equal(input.currentState.lines[0], "ok", "в редакторе только напечатанный текст");
});

// ---- п.2: многострочный ввод ограничен по высоте, курсор видим ----

test("п.2: 40-строчный ввод — окно вокруг курсора, курсор в пределах экрана", async () => {
  const { input, screen } = makeInput(60, 12);
  const lines = Array.from({ length: 40 }, (_, i) => `строка ${i}`);
  input.setValue(lines.join("\n"));
  await tick();
  assert.ok(screen.inputRows() <= screen.rows - 2, "ввод не съедает весь экран");
  const cur = screen.inputCursorPos();
  assert.ok(cur !== null, "позиция курсора вычислена");
  assert.ok(cur!.row >= screen.inputStartRow());
  assert.ok(cur!.row < screen.rows - 1, "курсор не за пределами кадра");
  // перемещение курсора вверх — окно следует, курсор снова виден
  input.setValue(lines.join("\n"));
  (input as unknown as { state: { row: number; col: number } }).state.row = 0;
  (input as unknown as { state: { row: number; col: number } }).state.col = 0;
  screen.inputCursor = { line: 0, col: 0, masked: false };
  const cur2 = screen.inputCursorPos();
  assert.ok(cur2!.row >= screen.inputStartRow() && cur2!.row < screen.rows - 1);
});

// ---- п.4: единый layout для рендера и курсора (переносы, широкие глифы) ----

test("п.4: layoutInputLines — перенос wide-глифов, курсор на строке переноса", async () => {
  // 12×«世界» = 24 глифа = 48 столбцов; avail=38 → первая физика 19 глифов
  // (38 столбцов, colStart=19 кодовых единиц), вторая 5 глифов (10 столбцов).
  const segs = layoutInputLines(["世界".repeat(12)], 38);
  assert.equal(segs.length, 2);
  assert.equal(segs[0]!.text.length, 19);
  assert.equal(segs[1]!.text.length, 5);
  assert.equal(segs[1]!.colStart, 19, "colStart — индекс кодовых единиц начала сегмента");

  const { input, screen } = makeInput(40, 24); // avail = 40-2 = 38
  input.setValue("世界".repeat(12));
  await tick();
  // курсор в самом конце (col=24) — на второй физической строке ввода
  const cur = screen.inputCursorPos();
  assert.ok(cur !== null);
  assert.equal(cur!.row, screen.inputStartRow() + 2, "курсор на второй строке после верхнего отступа");
  assert.equal(cur!.col, BAR_WIDTH + 10, "колонна = полоса + видимая ширина сегмента");
});

// ---- п.5: две короткие строки результата — обе видны; ошибки целиком ----

test("п.5: раскрытый результат инструмента показывает обе строки полностью", () => {
  const { chat } = makeChat();
  chat.toolCall("run", "{}");
  chat.toolResult("run", true, "первая\nвторая");
  chat.screen.blocks.find((block) => block.kind === "tool")!.activate!();
  const all = chat.screen.blocks.flatMap((b) => b.lines).join("\n");
  assert.ok(all.includes("первая"), "строка 1 видна");
  assert.ok(all.includes("вторая"), "строка 2 видна (раньше терялась)");
});

test("п.5: подробности ошибки инструмента раскрываются полностью", () => {
  const { chat } = makeChat();
  const err = "e1\ne2\ne3\ne4\ne5 очень-очень-длинная-строка-" + "x".repeat(200);
  chat.toolCall("run", "{}");
  chat.toolResult("run", false, err);
  const tool = chat.screen.blocks.find((block) => block.kind === "tool")!;
  assert.ok(tool.lines[0]!.includes("×"));
  assert.equal(tool.lines.length, 1);
  tool.activate!();
  const all = chat.screen.blocks.flatMap((b) => b.lines).join("\n");
  for (const part of ["e1", "e2", "e3", "e4", "e5"]) {
    assert.ok(all.includes(part), `строка ошибки ${part} видна`);
  }
  assert.ok(all.includes("x".repeat(200)), "длинная строка не усечена (перенесёт экран)");
});

test("п.5: длинный результат инструмента открывается и снова сворачивается на месте", () => {
  const { chat } = makeChat();
  chat.toolCall("run", "{}");
  chat.toolResult("run", true, "l1\nl2\nl3\nl4\nl5");
  const tool = chat.screen.blocks.find((block) => block.kind === "tool")!;
  assert.equal(tool.lines.length, 1);
  tool.activate!();
  assert.ok(tool.lines.join("\n").includes("l5"), "конец результата доступен");
  tool.activate!();
  assert.equal(tool.lines.length, 1);
});

// ---- п.6: скрытый reasoning не теряется после генерации ----

test("п.6: скрытый reasoning раскрывается после завершения без потери данных", () => {
  const { chat } = makeChat();
  chat.reasoningDelta("тайный план\nшаг 2");
  chat.reasoningEnd();
  assert.ok(
    !chat.screen.blocks.some((b) => b.kind === "reasoning"),
    "по умолчанию скрыт",
  );
  chat.setReasoningExpanded(true);
  const reasoning = chat.screen.blocks.filter((b) => b.kind === "reasoning");
  assert.equal(reasoning.length, 1);
  const text = reasoning[0]!.lines.join("\n");
  assert.ok(text.includes("тайный план"), "содержимое сохранено и раскрыто");
  assert.ok(text.includes("шаг 2"));
  // сворачивание убирает блок, данные остаются в буфере — повторное раскрытие возможно
  chat.setReasoningExpanded(false);
  assert.equal(chat.screen.blocks.filter((b) => b.kind === "reasoning").length, 0);
  chat.setReasoningExpanded(true);
  const again = chat.screen.blocks.filter((b) => b.kind === "reasoning");
  assert.ok(again.some((b) => b.lines.join("\n").includes("тайный план")));
});

// ---- п.7: ANSI при переносах, вложенный RESET, санитизация ----

test("п.7: wrapStyled — перенос сохраняет активный SGR и гасит его в конце", () => {
  const prev = visibleLenSafe();
  try {
    setColorEnabled(true);
    const segs = wrapStyled("\x1b[31m" + "a".repeat(10) + "\x1b[0m", 4);
    assert.equal(segs.length, 3);
    for (const s of segs) {
      assert.ok(s.includes("\x1b[31m"), "продолжение несёт активный цвет");
      assert.ok(s.endsWith("\x1b[0m"), "каждый сегмент гасит стиль");
    }
  } finally {
    setColorEnabled(prev);
  }
});

test("п.7: surfaceRow — вложенный RESET не убивает подложку", () => {
  const prev = visibleLenSafe();
  try {
    setColorEnabled(true);
    const bg = "\x1b[48;2;17;17;17m"; // surface #111111
    const row = surfaceRow("a\x1b[0mb", 10);
    // после КАЖДОГО вложенного RESET немедленно восстанавливается фон surface
    assert.ok(row.includes("\x1b[0m" + bg), "подложка восстановлена сразу после RESET");
    // строка начинается с подложки и гасится в конце
    assert.ok(row.startsWith(bg));
    assert.ok(row.endsWith("\x1b[0m"));
    void prev;
  } finally {
    setColorEnabled(prev);
  }
});

test("п.7: sanitizeExternal — OSC/CSI/C0 удалены, текст и \t\n целы", () => {
  assert.equal(
    sanitizeExternal("\x1b]52;c;secret\x07текст\x1b[2J\x00\x1b[1Jконец\tтаб\nперенос"),
    "текстконец\tтаб\nперенос",
  );
  assert.equal(sanitizeExternal("обычный текст"), "обычный текст");
});

test("п.7: внешний текст с управляющими последовательностями санитизируется на экране", () => {
  const { chat } = makeChat();
  chat.streamDelta("нормальный\x1b[2Jвывод\x1b]52;c;x\x07");
  const all = chat.screen.blocks.flatMap((b) => b.lines).join("\n");
  assert.ok(all.includes("нормальный"), "текст сохранён");
  assert.ok(all.includes("вывод"), "текст после последовательностей сохранён");
  assert.ok(!all.includes("\x1b[2J"), "CSI-очистка удалена из данных");
  assert.ok(!all.includes("52;c"), "OSC-буфер обмена удалён");
});

function visibleLenSafe(): boolean {
  // цвета в юнит-тестах по умолчанию выключены (не-TTY); запоминаем состояние
  return false;
}

// ---- п.8: переполнение статус-бара/футера, resize во время генерации ----

test("п.8: fitSides — строка никогда не шире cols при длинных частях", () => {
  const long = "путь/к/очень/длинному/каталогу/".repeat(5);
  const row = fitSides(long, long, 60);
  assert.ok(visibleLen(row) <= 60, `ширина ${visibleLen(row)} ≤ 60`);
  assert.ok(row.includes("…") || visibleLen(row) <= 60);
  // правая часть приоритетнее
  const row2 = fitSides(long, "короткое", 60);
  assert.ok(row2.endsWith("короткое"));
});

test("п.8: resize во время генерации — кадр перестраивается, блоки целы", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cols = 80;
  const writes: string[] = [];
  const chat = new ChatView({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => 24 });
  chat.start("mock", "cwd", "mock");
  chat.streamDelta("строка ".repeat(30));
  await Promise.resolve();
  cols = 40; // сужение во время «генерации»
  chat.onResize();
  await Promise.resolve();
  chat.streamDelta(" и ещё");
  t.mock.timers.tick(40);
  await Promise.resolve();
  const all = chat.screen.blocks.flatMap((b) => b.lines).join("\n");
  assert.ok(all.includes("строка"), "контент генерации не потерян при resize");
  assert.ok(all.includes("и ещё"), "стрим продолжил после resize");
});

test("Web: свёрнутая серия показывает счётчики, пояснения видны после раскрытия", () => {
  const { chat } = makeChat();
  chat.user("Проверь поиск");
  const frame = () => chat.screen.frame().map(sanitizeExternal).join("\n");
  for (let i = 1; i <= 10; i++) {
    if (i === 6) chat.streamDelta("Проверю ещё один источник.");
    chat.toolCall("web_search", JSON.stringify({ query: `запрос ${i}` }), String(i));
    if (i === 2) assert.match(frame(), /2 запроса\s+✓ 1 · × 0 · … 1/);
    if (i === 10) assert.match(frame(), /10 запросов\s+✓ 2 · × 7 · … 1/);
    chat.toolResult("web_search", i <= 2, i <= 2 ? "Готово" : "Сервис недоступен", String(i));
  }
  const group = chat.screen.blocks.find((block) => block.kind === "tool")!;
  assert.match(frame(), /10 запросов\s+✓ 2 · × 8/);
  assert.doesNotMatch(frame(), /Сервис недоступен/);
  assert.doesNotMatch(frame(), /Проверю ещё один источник/);
  chat.screen.activateVisible();
  const expanded = chat.screen.blocks.map((block) => sanitizeExternal(block.lines.join("\n"))).join("\n");
  assert.match(expanded, /запрос 5[\s\S]*Проверю ещё один источник[\s\S]*запрос 6/);
  assert.match(frame(), /Сервис недоступен/);
  assert.equal(chat.listToolCalls().length, 10);
  chat.screen.activateVisible();
  assert.equal(chat.screen.blocks.filter((block) => block.kind === "tool").length, 1);
  assert.equal(chat.screen.blocks.find((block) => block.kind === "tool"), group);
  chat.stop();
});

test("Thinking: короткий ответ без reasoning чистый, поздний reasoning раскрывается", () => {
  const { chat } = makeChat();
  chat.user("Первый запрос");
  chat.waiting(true);
  chat.streamDelta("Первый ответ.");
  chat.waiting(false);
  chat.endStream();
  assert.ok(!chat.screen.blocks.some((block) => block.kind === "thinking"));

  chat.user("Второй запрос");
  chat.waiting(true);
  chat.streamDelta("Второй ответ.");
  chat.reasoningDelta("Рассуждение пришло после текста.");
  chat.waiting(false);
  chat.endStream();
  assert.match(chat.screen.blocks.find((block) => block.kind === "thinking")!.lines[0]!, /▸ Thinking/);
  assert.equal(chat.toggleSegment(1), "ok");
  assert.match(chat.screen.blocks.find((block) => block.kind === "reasoning")!.lines[0]!, /после текста/);
  chat.stop();
});

test("resize удерживает начало видимого запроса в длинной истории", () => {
  let cols = 48;
  const screen = new Screen({ write: () => {} }, { cols: () => cols, rows: () => 24 });
  let anchor;
  for (let i = 0; i < 2000; i++) {
    const block = screen.pushBlock("user", [`Запрос №${i}`, "Проверка изменения ширины терминала ".repeat(3)]);
    if (i === 1000) anchor = block;
  }
  screen.scrollToBlock(anchor!);
  const firstUser = () => screen.frame().find((line) => line.includes("Запрос №"));
  assert.match(firstUser()!, /Запрос №1000/);
  cols = 95;
  assert.match(firstUser()!, /Запрос №1000/);
});

test("возврат к сессии переиспользует её готовые строки только при той же геометрии", () => {
  let cols = 80;
  const screen = new Screen({ write: () => {} }, { cols: () => cols, rows: () => 24 });
  let layouts = 0;
  const saved = screen.pushBlock("assistant", []);
  saved.reflow = (width) => {
    layouts++;
    return [`Колонки: ${width}`];
  };
  screen.frame();
  screen.resetContent();
  screen.blocks = [saved];
  assert.ok(screen.frame().some((line) => line.includes("Колонки: 80")));
  assert.equal(layouts, 1);
  screen.resetContent();
  cols = 48;
  screen.blocks = [saved];
  assert.ok(screen.frame().some((line) => line.includes("Колонки: 48")));
  assert.equal(layouts, 2);
});

// ---- п.10: стартовый экран по PDF-референсу ----

test("рабочая папка видна на стартовом экране и в диалоге", () => {
  const { chat } = makeChat();
  chat.setContextHints(homedir(), "LM Studio");
  const status = () => sanitizeExternal(chat.screen.frame().at(-1)!).trim();
  assert.ok(status().startsWith(`📁 ${homedir()} `));
  assert.match(status(), /LM Studio$/);
  chat.setContextHints(homedir() + "/harness", "LM Studio");
  assert.match(status(), /^📁 ~\/harness\s+.*LM Studio$/);
  chat.user("Первый запрос");
  chat.updateMetrics({ speed: 19, contextUsed: 403, contextTotal: 13056 });
  assert.match(status(), /^📁 ~\/harness\s+19 t\/s · 403\/13\.1K · 3%$/);
  chat.setContextHints(homedir(), "LM Studio");
  assert.ok(status().startsWith(`📁 ${homedir()} `));
  assert.match(status(), /19 t\/s · 403\/13\.1K · 3%$/);
  chat.clear();
  assert.ok(status().startsWith(`📁 ${homedir()} `));
  assert.match(status(), /LM Studio$/);
  chat.stop();
});

test("п.10: старт — центрированный title, подсказка в пустом вводе, без крупного логотипа", async () => {
  const { chat, writes } = makeChat();
  await tick(10);
  const frame = writes.join("");
  assert.ok(frame.includes("Light Harness 1.0"), "title виден");
  assert.ok(!frame.includes("█"), "крупного логотипа нет");
  // подсказка «Ask anything…» живёт внутри блока ввода
  const { input, screen } = makeInput();
  assert.equal(screen.inputPlaceholder, "спросите что угодно…");
  input.setValue("текст");
  await tick();
  assert.equal(screen.inputPlaceholder, "", "при вводе подсказка исчезает");
  void chat;
});

// ==== Регрессии повторного ревью (оценка 8.4) ====

// ---- R1: SGR-последовательность, разрезанная сразу после ESC ----

test("R1: мышь, разрезанная после ESC (\\x1b + [<64;…), не просачивается в редактор", async () => {
  const { input, stdin, screen } = makeInput();
  for (let i = 0; i < 40; i++) screen.pushBlock("assistant", [`s${i}`]);
  screen.scrollToBottom();
  screen.render();
  const before = screen.scroll;
  stdin.write("\x1b"); // чанк 1: только ESC
  await tick(2); // внутри окна удержания
  stdin.write("[<64;10;10M"); // чанк 2: остаток SGR-последовательности
  await tick();
  assert.equal(input.currentState.lines[0], "", "остаток последовательности не стал текстом");
  assert.ok(screen.scroll < before, "колесо сработало по собранной последовательности");
});

test("R1: X10-мышь, разрезанная после ESC, не просачивается", async () => {
  const { input, stdin } = makeInput();
  stdin.write("\x1b");
  await tick(2);
  stdin.write("[M" + String.fromCharCode(0x20, 0x01, 0x01));
  await tick();
  stdin.write("ok");
  await tick();
  assert.equal(input.currentState.lines[0], "ok", "только напечатанный текст");
});

test("R1: одиночный Esc по-прежнему доставляется (таймер сброса удержания)", async () => {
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
  // Смысл Esc — отмена на гейте подтверждения (L29); в idle отмена = Ctrl+C.
  input.enterConfirmMode();
  stdin.write("\x1b"); // реальный Esc: продолжения не будет
  // Задержка складывается: окно удержания фильтра (12 мс) + собственный
  // escapeCodeTimeout readline (500 мс, GNU keyseq-timeout) — как и до фильтра.
  await tick(700);
  assert.equal(cancelled, 1, "Esc доставлен как cancel");
  input.exitConfirmMode(false);
  stdin.write("x");
  await tick();
  assert.equal(input.currentState.lines[0], "x", "ввод после Esc работает");
  input.stop();
});

test("R1: стрелка вверх, разрезанная после ESC, доставляется как одна клавиша", async () => {
  const { input, stdin } = makeInput();
  input.addHistory("старый");
  stdin.write("\x1b");
  await tick(2);
  stdin.write("[A"); // остаток CSI стрелки
  await tick();
  assert.equal(input.currentState.lines[0], "старый", "↑ собран из двух чанков");
});

// ---- R2: строгий бюджет reasoning, включая один огромный сегмент ----

test("R2: один сегмент reasoning > 256K усечён до бюджета", () => {
  const { chat } = makeChat();
  chat.reasoningDelta("х".repeat(300_000));
  chat.reasoningEnd();
  chat.setReasoningExpanded(true);
  const reasoning = chat.screen.blocks.filter((b) => b.kind === "reasoning");
  assert.equal(reasoning.length, 1);
  const text = reasoning[0]!.lines.at(-1)!.replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(text.length <= 256_000, `сегмент ≤ бюджета: ${text.length}`);
  assert.ok(text.endsWith("х"), "сохранён хвост (самое свежее)");
  // факт усечения зафиксирован при раскрытии
  const all = chat.screen.blocks.flatMap((b) => b.lines).join("\n");
  assert.ok(all.includes("бюджет"), "пометка об отброшенной части есть");
});

// ---- R3: визуальная ширина табуляции; C1-санитизация ----

test("R3: табуляция считается до следующего табу-стопа (шаг 4)", () => {
  assert.equal(visibleLen("\t"), 4, "таб с нуля — 4 столбца");
  assert.equal(visibleLen("a\tb"), 5, "a + таб до столбца 4 + b");
  assert.equal(visibleLen("aaaa\tb"), 9, "на границе стопа таб идёт на 4 столбца вперёд");
});

test("R3: wrapStyled/layoutInputLines учитывают табуляцию", () => {
  const segs = layoutInputLines(["a\tb"], 10);
  assert.equal(segs.length, 1);
  // «a\tb» шириной 5 при avail=4: «a»+таб (до столбца 4) влезают, «b» — нет
  const segs2 = layoutInputLines(["a\tb"], 4);
  assert.equal(segs2.length, 2);
  assert.equal(segs2[0]!.text, "a\t");
  assert.equal(segs2[1]!.text, "b");
});

test("R3: sanitizeExternal удаляет C1-контролы (включая 0x9B = однобайтовый CSI)", () => {
  assert.equal(sanitizeExternal("a\x9b2Jb\x80c\x9dd"), "abcd");
  assert.equal(sanitizeExternal("текст\tс\tтабами"), "текст\tс\tтабами", "табы сохраняются");
});
