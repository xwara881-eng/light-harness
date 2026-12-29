// Gate U (этап 4): короткие текстовые/ANSI-снимки основных экранов нового TUI.
// Прогоняет сценарии через мини-эмулятор терминала (как visual-debug.mjs),
// сохраняет кадр-текст и сырой ANSI в reports/u-screens/. Это dev-инструмент:
// зависимостей не добавляет, сеть не использует (mock-провайдер).
//
// Запуск: node scripts/snapshot-ui.mjs

import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startTui } from "../src/ui/tui.ts";
import { ChatView } from "../src/ui/chatview.ts";
import { setColorEnabled } from "../src/ui/style.ts";
import { resolveIconMode } from "../src/ui/glyphs.ts";

setColorEnabled(true);
const iconMode = resolveIconMode(process.env);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.argv[2] ?? join(ROOT, "reports", "u-screens");
mkdirSync(OUT, { recursive: true });
const configDir = mkdtempSync(join(tmpdir(), "harness-visual-snap-"));
process.on("exit", () => rmSync(configDir, { recursive: true, force: true }));
const VISCFG = join(configDir, "preferences.json");

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(check, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await tick(20);
  }
  throw new Error(`Не дождались: ${label}`);
}

class Term {
  constructor(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.lines = Array.from({ length: rows }, () => "");
    this.row = 0;
    this.col = 0;
    // Отложенный перенос (как в реальном VT): последняя колонка занята,
    // но перевод строки произойдёт только при следующем печатаемом символе.
    // Иначе EL (`\x1b[K`) после полноширинной строки стирал бы уже СЛЕДУЮЩУЮ строку.
    this.wrapPending = false;
  }
  put(ch) {
    if (this.wrapPending) {
      this.col = 0;
      this.newline();
      this.wrapPending = false;
    }
    const line = this.lines[this.row];
    this.lines[this.row] = line.slice(0, this.col) + ch + line.slice(this.col + 1);
    this.col += 1;
    if (this.col >= this.cols) {
      this.col = this.cols - 1;
      this.wrapPending = true;
    }
  }
  newline() {
    // TUI позиционируется абсолютными H/G и печатает строки ровно по cols;
    // «прокрутки» здесь нет —clamp (как отложенный перенос реального терминала,
    // где последняя строка не сдвигает экран).
    this.row = Math.min(this.rows - 1, this.row + 1);
  }
  feed(s) {
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "\x1b") {
        if (s[i + 1] === "[") {
          let j = i + 2;
          let params = "";
          while (j < s.length && /[0-9;? ]/.test(s[j])) params += s[j++];
          const cmd = s[j];
          const nums = params.split(";").map((p) => (p === "" ? 0 : Number(p)));
          if (cmd === "A") this.row = Math.max(0, this.row - (nums[0] || 1));
          else if (cmd === "B") this.row = Math.min(this.rows - 1, this.row + (nums[0] || 1));
          else if (cmd === "C") this.col = Math.min(this.cols - 1, this.col + (nums[0] || 1));
          else if (cmd === "D") this.col = Math.max(0, this.col - (nums[0] || 1));
          else if (cmd === "G") this.col = Math.max(0, (nums[0] || 1) - 1);
          else if (cmd === "H" || cmd === "f") {
            this.row = Math.max(0, (nums[0] || 1) - 1);
            this.col = Math.max(0, (nums[1] || 1) - 1);
          } else if (cmd === "J") {
            const mode = nums[0] || 0;
            if (mode === 2) this.lines = Array.from({ length: this.rows }, () => "");
            else {
              for (let r = this.row; r < this.rows; r += 1) {
                const cut = r === this.row ? this.col : 0;
                this.lines[r] = r === this.row ? this.lines[r].slice(0, cut) : "";
              }
            }
          } else if (cmd === "K") {
            const mode = nums[0] || 0;
            // При отложенном переносе хвост текущей строки уже пуст (курсор
            // «за последним символом») — стирать нечего.
            if (this.wrapPending && mode === 0) {
              // no-op
            } else if (mode === 0) this.lines[this.row] = this.lines[this.row].slice(0, this.col);
            else if (mode === 1) this.lines[this.row] = this.lines[this.row].slice(this.col);
            else this.lines[this.row] = "";
          }
          // Абсолютное позиционирование снимает отложенный перенос.
          if (cmd === "H" || cmd === "f" || cmd === "G") this.wrapPending = false;
          i = j + 1;
          continue;
        }
        i += 2;
        continue;
      }
      if (ch === "\n") {
        this.wrapPending = false;
        this.newline();
        i += 1;
        continue;
      }
      if (ch === "\r") {
        this.col = 0;
        this.wrapPending = false;
        i += 1;
        continue;
      }
      if (ch === "\x03" || ch === "\x08") {
        i += 1;
        continue;
      }
      this.put(ch);
      i += 1;
    }
  }
  dump() {
    return this.lines
      .map((l) => l.replace(/\s+$/, ""))
      .join("\n")
      .replace(/\n+$/, "");
  }
}

async function session({ cols = 100, rows = 28, mockScript, envExtra } = {}) {
  const stdin = new PassThrough();
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.columns = cols;
  stdout.rows = rows;
  const term = new Term(cols, rows);
  const raw = [];
  stdout.on("data", (d) => {
    raw.push(d.toString());
    term.feed(d.toString());
  });
  const env = {
    HARNESS_PROVIDER: "mock",
    LIGHT_HARNESS_ICONS: iconMode,
    HARNESS_CONFIG: VISCFG,
    HARNESS_SAVE_SESSIONS: "0",
    ...(mockScript ? { HARNESS_MOCK_SCRIPT: JSON.stringify(mockScript) } : {}),
    ...envExtra,
  };
  const done = startTui({ stdin, stdout, env, onExit: () => {} });
  await tick();
  return { stdin, term, done, raw: () => raw.join("") };
}

function save(name, s) {
  writeFileSync(join(OUT, `${name}.txt`), s.term.dump() + "\n", "utf8");
  writeFileSync(join(OUT, `${name}.ansi`), s.raw(), "utf8");
  console.log(`snapshot: ${name}`);
}

// 01 — стартовый экран (пустая история).
{
  const s = await session({ envExtra: { HARNESS_MODEL: "Qwen4-35B-A3B" } });
  save("01-start", s);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 02 — основной экран с демонстрационными данными из PDF, без запуска инструментов.
{
  const cols = 120;
  const rows = 24;
  const term = new Term(cols, rows);
  const raw = [];
  const chat = new ChatView({ write(chunk) { raw.push(chunk); term.feed(chunk); } }, {
    cols: () => cols, rows: () => rows, iconMode,
  });
  const model = "Qwen4-35B-A3B";
  chat.start(model, "~/harness", "strata");
  chat.user("Оптимизируй рендерер и исправь мерцание.");
  chat.waiting(true);
  await tick(350);
  chat.reasoningDelta("Проверю реакцию на ввод и обновление экрана.");
  chat.streamDelta("Проверю редактор ввода и механизм обновления терминала.");
  chat.toolCall("read_file", '{"path":"src/ui/editor.ts"}');
  chat.toolResult("read_file", true, "Исходный код редактора");
  chat.toolCall("edit_file", JSON.stringify({
    path: "src/ui/renderer.ts", old_text: Array(18).fill("до").join("\n"), new_text: Array(42).fill("после").join("\n"),
  }));
  chat.toolResult("edit_file", true, "Рендерер обновлён");
  chat.toolCall("run_shell", '{"command":"npm test"}');
  chat.toolResult("run_shell", true, "139 passed · 0 failed");
  chat.waiting(false);
  chat.streamDelta("Готово. Теперь обновляются только изменённые строки.\nВсе тесты прошли.");
  chat.endStream();
  chat.stats({ model, elapsedMs: 18200, toolCalls: 3, speed: 102, contextUsed: 12800, contextTotal: 256000 });
  chat.screen.inputCursor = { line: 0, col: 0, masked: false };
  chat.screen.render();
  save("02-main", { term, raw: () => raw.join("") });
  chat.stop();
}

// 03 — инструменты: read/edit авто-разрешены, компактные результаты.
{
  const s = await session({
    mockScript: [
      {
        tool_calls: [
          { id: "t1", name: "read_file", arguments: { path: "package.json" } },
        ],
      },
      {
        tool_calls: [{ id: "t2", name: "edit_file", arguments: { path: "src/x.ts", old: "a", new: "b" } }],
      },
      { content: "Инструменты отработали.", tool_calls: [] },
    ],
  });
  s.stdin.write("поправь файл\r");
  await tick(300);
  save("03-tools", s);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 04 — автовыполнение run_shell в режиме auto.
{
  const s = await session({
    envExtra: { HARNESS_MODE: "high", HARNESS_CONFIRM: "auto" },
    mockScript: [
      { tool_calls: [{ id: "s1", name: "run_shell", arguments: { command: "echo snapshot-ok" } }] },
      { content: "продолжаем", tool_calls: [] },
    ],
  });
  s.stdin.write("прогони команду\r");
  await waitUntil(() => s.term.lines.some((line) => {
    const text = line.trimStart();
    return /^[✓>]/.test(text) && /Shell\s+echo snapshot-ok/.test(text);
  }), "завершение Shell");
  save("04-autorun", s);
  const shellRow = s.term.lines.findIndex((line) => {
    const text = line.trimStart();
    return /^[✓>]/.test(text) && /Shell\s+echo snapshot-ok/.test(text);
  });
  if (shellRow < 0) throw new Error("Успешный вызов Shell не отрисован");
  const shellCol = s.term.lines[shellRow].search(/\S/);
  s.stdin.write(`\x1b[<0;${shellCol + 1};${shellRow + 1}M`);
  await waitUntil(() => s.term.dump().includes('"command": "echo snapshot-ok"'), "раскрытие аргументов Shell");
  save("12-tool-expanded", s);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 05 — узкое окно 80×24 (U07).
{
  const s = await session({ cols: 80, rows: 24, mockScript: [{ content: "узкий экран", tool_calls: [] }] });
  s.stdin.write("длинный запрос для проверки переносов при узком окне\r");
  await tick(150);
  save("05-narrow-80x24", s);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 06 — широкое окно 140×40 (U07).
{
  const s = await session({ cols: 140, rows: 40, mockScript: [{ content: "широкий экран", tool_calls: [] }] });
  s.stdin.write("широкий запрос\r");
  await tick(150);
  save("06-wide-140x40", s);
  s.stdin.write("/exit\r");
  await tick(60);
}

// ---- Этап 5: меню (N02/N05/N08/N09) ----

/** Записать недавние workspace в конфиг перед сессией (детерминизм). */
function seedRecents(paths) {
  writeFileSync(VISCFG, JSON.stringify({ recentWorkspaces: paths }), "utf8");
}

// 07 — меню workspace: текущая + недавние + действия (N02/N04).
{
  seedRecents([join(ROOT, "src"), join(ROOT, "docs"), join(ROOT, "test")]);
  const s = await session();
  s.stdin.write("/workspace\r");
  await tick(150);
  save("07-menu-workspace", s);
  s.stdin.write("\x1b"); // Esc (в терминале-эмуляторе — одиночный ESC)
  await tick(700);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 08 — меню модели: список с сервера (fetch-заглушка, детерминизм) (N05/N06).
{
  const orig = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ data: [{ id: "Qwen4-35B-A3B" }] });
  try {
    writeFileSync(VISCFG, JSON.stringify({
      activeProvider: "Strata",
      providers: {
        Strata: { model: "Qwen4-35B-A3B" },
        "LM Studio": { model: "Qwen3.5-2B" },
        Ollama: { model: "qwen3:0.6b" },
        "llama.cpp": { model: "Local model" },
      },
    }));
    const s = await session({ envExtra: { HARNESS_BASE_URL: "http://example.test/v1" } });
    s.stdin.write("/model\r");
    await tick(250);
    save("08-menu-model", s);
    s.stdin.write("\x1b");
    await tick(700);
    s.stdin.write("/exit\r");
    await tick(60);
  } finally {
    globalThis.fetch = orig;
  }
}

// 09 — меню настроек (N09).
{
  seedRecents([]);
  const s = await session();
  s.stdin.write("/settings\r");
  await tick(150);
  save("09-menu-settings", s);
  s.stdin.write("\x1b");
  await tick(700);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 10 — палитра команд Ctrl+P с фильтром (N08).
{
  seedRecents([]);
  const s = await session();
  s.stdin.write("\x10"); // Ctrl+P
  await tick(150);
  s.stdin.write("wor"); // фильтр
  await tick(150);
  save("10-palette-filtered", s);
  s.stdin.write("\x10"); // toggle — закрыть
  await tick(150);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 11 — выбор режима через Shift+Tab.
{
  seedRecents([]);
  const s = await session();
  s.stdin.write("\x1b[Z");
  await tick(160);
  save("11-menu-mode", s);
  s.stdin.write("\x1b");
  await tick(700);
  s.stdin.write("/exit\r");
  await tick(60);
}

// 13 — сохранённые сессии текущего workspace.
{
  const s = await session({ envExtra: {
    HARNESS_CONFIG: join(configDir, "session-preferences.json"),
    HARNESS_SAVE_SESSIONS: "1",
  } });
  s.stdin.write("/session new Проверка сборки\r");
  await tick();
  s.stdin.write("/session new Черновик документации\r");
  await tick();
  s.stdin.write("/sessions\r");
  await tick();
  if (!s.term.dump().includes("Проверка сборки")) throw new Error("Список сессий не отрисован");
  save("13-menu-sessions", s);
  s.stdin.write("\x03");
  await tick();
  s.stdin.write("/exit\r");
  await tick();
}

// 14–17 — одинаковые события для сравнения табличной вёрстки, стриминга и Web.
{
  const cols = 80;
  const rows = 24;
  const term = new Term(cols, rows);
  let raw = "";
  const chat = new ChatView({ write(chunk) { raw += chunk; term.feed(chunk); } }, {
    cols: () => cols, rows: () => rows, iconMode,
  });
  const capture = (name) => {
    chat.screen.render();
    save(name, { term, raw: () => raw });
  };
  chat.start("Qwen4-35B-A3B", "~/harness", "Strata");
  chat.user("Сравни варианты рендеринга.");
  chat.waiting(true);
  chat.reasoningDelta("Проверю обновление экрана на небольшом терминале.");
  await tick(500);
  capture("14-thinking");

  chat.streamDelta("## Сравнение\n\n> Замеры на одном наборе данных.\n\n");
  await tick(60);
  chat.streamDelta("1. Обновить **видимые строки**.\n2. Сохранить `src/ui/renderer.ts`.\n\n");
  await tick(60);
  capture("15-streaming");
  chat.streamDelta([
    "| Вариант | Результат |", "| :--- | ---: |", "| Полный | 120 строк |", "| Частичный | 2 строки |",
    "", "```ts", "screen.render();", "```", "",
    "[Архив результатов](https://example.test/reports/light-harness/rendering/benchmarks/windows-terminal/120-columns)",
  ].join("\n"));
  chat.waiting(false);
  chat.endStream();
  capture("16-markdown");
  chat.screen.scrollBy(-chat.screen.maxScroll());
  capture("16-markdown-start");
  chat.screen.scrollToBottom();

  chat.user("Проверь результаты поиска.");
  for (let i = 0; i < 18; i++) {
    chat.toolCall("web_search", JSON.stringify({ query: `рендеринг терминала ${i + 1}` }), String(i));
    chat.toolResult("web_search", i < 7, i < 7 ? "Найден результат" : "Сервис поиска недоступен", String(i));
  }
  chat.streamDelta("Семь запросов вернули результаты.");
  chat.endStream();
  capture("17-web");
  chat.stop();
}

// 18 — вставка в настоящий редактор по протоколу bracketed paste.
{
  const s = await session({ cols: 80, rows: 24, mockScript: [{ content: "Готов к следующему запросу." }] });
  s.stdin.write("Подготовь отчёт.\r");
  await tick(150);
  s.stdin.write("\x1b[200~Первая строка\nВторая строка с `src/ui/screen.ts`\nТретья строка\x1b[201~");
  await tick();
  if (!s.term.dump().includes("Третья строка")) throw new Error("Многострочная вставка не отрисована");
  save("18-multiline", s);
  s.stdin.write("\x03");
  await s.done;
}

// 19–20 — перестройка кадра поверх прежней позиции в истории.
{
  let cols = 48;
  const rows = 24;
  let term = new Term(cols, rows);
  let raw = "";
  const chat = new ChatView({ write(chunk) { raw += chunk; term.feed(chunk); } }, {
    cols: () => cols, rows: () => rows, iconMode: "ascii",
  });
  chat.start("Qwen4-35B-A3B", "~/harness", "Strata");
  for (let i = 1; i <= 2000; i++) {
    chat.user(`Запрос №${i}`);
    chat.streamDelta("Длинная строка для проверки переноса при изменении ширины терминала.");
    chat.endStream();
  }
  const anchor = chat.screen.blocks.find((block) => block.kind === "user" && block.lines[0] === "Запрос №1000");
  if ("scrollToBlock" in chat.screen) chat.screen.scrollToBlock(anchor);
  else chat.screen.scrollBy(-Math.floor(chat.screen.maxScroll() / 2));
  chat.screen.render();
  save("19-history-48x24", { term, raw: () => raw });
  cols = 95;
  term = new Term(cols, rows);
  raw = "";
  chat.onResize();
  await Promise.resolve();
  save("20-resized-95x24", { term, raw: () => raw });
  chat.stop();
}

console.log(`готово: ${OUT}`);
