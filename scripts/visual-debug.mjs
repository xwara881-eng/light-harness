// Визуальный дебаг TUI: мини-эмулятор терминала (курс, перенос строк,
// \r, \x1b[nA-D, \x1b[nG, \x1b[J/K, \x1b[2J) прогоняет сценарии сессии и
// печатает реальный экран после каждого шага. Запуск: node scripts/visual-debug.mjs
// Это dev-инструмент: не часть рантайма, зависимостей не добавляет.

import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTui } from "../src/ui/tui.ts";

// L12: без жёстко прописанных путей проекта — конфиг визуального дебага
// живёт во временной директории.
const VISCFG = join(tmpdir(), "harness-visual-cfg.json");

const ROWS = 24;
const COLS = 80;

class Term {
  constructor() {
    this.lines = Array.from({ length: ROWS }, () => "");
    this.row = 0;
    this.col = 0;
    // Отложенный перенос (как в реальном VT): иначе `\x1b[K` после
    // полноширинной строки стирает уже СЛЕДУЮЩУЮ строку.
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
    if (this.col >= COLS) {
      this.col = COLS - 1;
      this.wrapPending = true;
    }
  }
  newline() {
    // Этап 4: TUI рисует кадр абсолютными H/G-позициями; прокрутки нет —
    // clamp вместо shift (иначе полная строка на последней ряд стирала бы кадр).
    this.row = Math.min(ROWS - 1, this.row + 1);
  }
  feed(s) {
    // SGR-коды и прочие цвета игнорируем: виджеты экрана от них не зависят.
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "\x1b") {
        //ansi escape
        if (s[i + 1] === "[") {
          let j = i + 2;
          let params = "";
          while (j < s.length && /[0-9;?]/.test(s[j])) params += s[j++];
          const cmd = s[j];
          const nums = params.split(";").map((p) => (p === "" ? 0 : Number(p)));
          if (cmd === "A") this.row = Math.max(0, this.row - (nums[0] || 1));
          else if (cmd === "B") this.row = Math.min(ROWS - 1, this.row + (nums[0] || 1));
          else if (cmd === "C") this.col = Math.min(COLS - 1, this.col + (nums[0] || 1));
          else if (cmd === "D") this.col = Math.max(0, this.col - (nums[0] || 1));
          else if (cmd === "G") this.col = Math.max(0, (nums[0] || 1) - 1);
          else if (cmd === "H" || cmd === "f") {
            this.row = Math.max(0, (nums[0] || 1) - 1);
            this.col = Math.max(0, (nums[1] || 1) - 1);
          } else if (cmd === "J") {
            const mode = nums[0] || 0;
            if (mode === 2) this.lines = Array.from({ length: ROWS }, () => "");
            else if (mode === 3) {
              /* scrollback: не моделируем */
            } else {
              for (let r = this.row; r < ROWS; r += 1) {
                const cut = r === this.row ? this.col : 0;
                this.lines[r] = r === this.row ? this.lines[r].slice(0, cut) : "";
              }
            }
          } else if (cmd === "K") {
            const mode = nums[0] || 0;
            // Отложенный перенос: хвост текущей строки уже пуст — стирать нечего.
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
        i += 2; // прочие последовательности (save/restore и т.п.) — пропускаем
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

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

async function session(envExtra = {}) {
  const stdin = new PassThrough();
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  const term = new Term();
  stdout.on("data", (d) => term.feed(d.toString()));
  let exitCode = null;
  const done = startTui({
    stdin,
    stdout,
    env: {
      HARNESS_PROVIDER: "mock",
      HARNESS_CONFIG: VISCFG,
      ...envExtra,
    },
    onExit: (c) => (exitCode = c),
  });
  await tick(60);
  return { stdin, term, exit: () => exitCode, done };
}

function banner(title) {
  console.log(`\n================ ${title} ================`);
}

// Сценарий 1: баннер и обычный запрос.
{
  const { stdin, term } = await session();
  banner("S1: запуск + запрос");
  console.log(term.dump());
  stdin.write("привет\r");
  await tick(120);
  banner("S1: после ответа");
  console.log(term.dump());
}

// Сценарий 2: /clear и продолжение работы после него.
{
  const { stdin, term } = await session();
  stdin.write("первый запрос\r");
  await tick(120);
  stdin.write("/clear\r");
  await tick(120);
  banner("S2: сразу после /clear");
  console.log(term.dump());
  stdin.write("второй запрос\r");
  await tick(120);
  banner("S2: после нового запроса");
  console.log(term.dump());
}

// Сценарий 3: resize — узкое окно.
{
  const stdin = new PassThrough();
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  const term = new Term();
  stdout.columns = 40;
  stdout.on("data", (d) => term.feed(d.toString()));
  const done = startTui({
    stdin,
    stdout,
    env: { HARNESS_PROVIDER: "mock", HARNESS_CONFIG: VISCFG },
    onExit: () => {},
  });
  await tick(60);
  stdin.write("длинная строка для проверки усечения при узком окне\r");
  await tick(120);
  banner("S4: узкое окно (40 колонок)");
  console.log(term.dump());
  void done;
}

// Сценарий 5: многострочный ввод (Alt+Enter), история ↑, /help, /status.
{
  const { stdin, term } = await session();
  stdin.write("раз\x1b\rдва\r");
  await tick(120);
  banner("S5: многострочный запрос");
  console.log(term.dump());
  stdin.write("\x1b[A"); // история: вверх
  await tick(60);
  banner("S5: ↑ подставила историю");
  console.log(term.dump());
  stdin.write("\r");
  await tick(120);
  stdin.write("/help\r");
  await tick(60);
  banner("S5: /help");
  console.log(term.dump());
  stdin.write("/status\r");
  await tick(60);
  banner("S5: /status");
  console.log(term.dump());
}

console.log("\n================ готово ================");