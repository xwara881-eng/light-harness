// Этап 4: юнит-тесты новых UI-модулей — тема (U01), глифы (U10–U13),
// markdown (U03), экранный движок (U02/U05/U07), ввод с Undo/прокруткой (U06).

import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { THEME, paint, padVisual, type ThemeRole } from "../src/ui/theme.ts";
import { colorsEnabled, setColorEnabled, charWidth, visibleLen } from "../src/ui/style.ts";
import { GLYPHS, glyph, providerUi, resolveIconMode, providerGlyphName } from "../src/ui/glyphs.ts";
import { renderMarkdown, inlineMarkdown } from "../src/ui/markdown.ts";
import { Screen, wrapStyled, surfaceRow } from "../src/ui/screen.ts";
import { ScreenInput } from "../src/ui/screen-input.ts";

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---- U01: тема ----

test("U01: палитра совпадает с утверждённым референсом", () => {
  assert.equal(THEME.bg, "#000000");
  assert.equal(THEME.surface, "#111111");
  assert.equal(THEME.text, "#E0E0E0");
  assert.equal(THEME.secondary, "#909090");
  assert.equal(THEME.accent, "#409CFF");
  assert.equal(THEME.thinking, "#BF8AFF");
  assert.equal(THEME.mode, "#FFAD42");
  assert.equal(THEME.success, "#46D97B");
  assert.equal(THEME.error, "#FF6262");
});

test("U01: paint — truecolor-коды ролей; без цвета текст чистый", () => {
  const prev = colorsEnabled();
  try {
    setColorEnabled(true);
    const s = paint("accent", "x");
    assert.ok(s.includes("\x1b[38;2;64;156;255m"), "accent #409CFF → 38;2;64;156;255");
    assert.ok(s.endsWith("\x1b[0m"), "сброс в конце");
    const e = paint("error", "y");
    assert.ok(e.includes("\x1b[38;2;255;98;98m"), "error #FF6262");
    setColorEnabled(false);
    assert.equal(paint("accent", "x"), "x", "NO_COLOR/не-TTY — без кодов");
  } finally {
    setColorEnabled(prev);
  }
});

test("U01: padVisual выравнивает по видимой ширине (кириллица/широкие)", () => {
  const p = padVisual("привет", 10);
  assert.equal(visibleLen(p), 10);
  assert.equal(visibleLen(padVisual("世界", 6)), 6);
});

// ---- U10–U13: глифы ----

test("U13: resolveIconMode — env приоритетнее конфига, мусор → auto", () => {
  assert.equal(resolveIconMode({ LIGHT_HARNESS_ICONS: "nerd" }, "ascii"), "nerd");
  assert.equal(resolveIconMode({}, "nerd"), "nerd");
  assert.equal(resolveIconMode({}, "custom"), "auto");
  assert.equal(resolveIconMode({ LIGHT_HARNESS_ICONS: "ascii" }, "nerd"), "ascii");
  assert.equal(resolveIconMode({ HARNESS_ICONS: "NERD" }, undefined), "nerd");
  assert.equal(resolveIconMode({}, undefined), "auto");
  assert.equal(resolveIconMode({ LIGHT_HARNESS_ICONS: "кирилица" }, "nerd"), "auto");
});

test("U10/U13: глифы соответствуют выбранному режиму", () => {
  assert.equal(glyph("folder", "nerd"), "\uf114");
  assert.equal(glyph("folder", "ascii"), "[]");
  assert.equal(glyph("folder", "auto"), "📁");
  assert.equal(glyph("success", "ascii"), "+");
  assert.equal(glyph("success", "auto"), "+");
  assert.equal(glyph("нет-такого", "nerd"), "");
});

test("U12: все nerd-глифы одинарной ширины, без emoji-presentation", () => {
  for (const [name, g] of Object.entries(GLYPHS)) {
    assert.equal(charWidth(g.nerd), 1, `${name}: nerd-глиф должен быть шириной 1`);
    const cp = g.nerd.codePointAt(0) ?? 0;
    // Никаких variation-селекторов и emoji-диапазонов (тоfu/цветные символы запрещены).
    assert.ok(!g.nerd.includes("️"), `${name}: без FE0F`);
    const emojiRanges: Array<[number, number]> = [
      [0x1f300, 0x1f5ff],
      [0x1f900, 0x1f9ff],
      [0x2600, 0x26ff],
      [0x2700, 0x27bf],
      [0xfe00, 0xfe0f],
    ];
    for (const [lo, hi] of emojiRanges) {
      assert.ok(cp < lo || cp > hi, `${name}: не emoji-диапазон`);
    }
    // ASCII-fallback: печатный ASCII или пустая строка.
    if (g.ascii !== "") {
      assert.ok(/^[\x20-\x7e]+$/.test(g.ascii), `${name}: ascii-fallback — печатный ASCII`);
    }
  }
});

test("U11: провайдеры различимы и не выдаются за официальные логотипы", () => {
  assert.equal(providerGlyphName("lmstudio"), "lmstudio");
  assert.equal(providerGlyphName("ollama"), "ollama");
  assert.equal(providerGlyphName("strata"), "strata");
  assert.equal(providerGlyphName("llama.cpp"), "llamacpp");
  assert.equal(providerGlyphName("openai"), null);
  const marks = ["lmstudio", "ollama", "strata", "llamacpp"].map((p) => GLYPHS[p!].nerd);
  assert.equal(new Set(marks).size, 4, "знаки провайдеров различимы");
});

test("обычные значки провайдеров работают со стандартным шрифтом", () => {
  const marks = ["LM Studio", "Ollama", "Strata", "llama.cpp"].map((name) => providerUi(name, "auto").icon);
  assert.equal(new Set(marks).size, 4);
  assert.ok(marks.every((mark) => visibleLen(mark) === 1 && !/\p{Co}/u.test(mark)));
  assert.equal(providerUi("Ollama", "ascii").icon, "");
});

// ---- U03: markdown ----

test("U03: код-фенс приглушается, сам фенс скрыт (с цветом) / сохранён (без цвета)", () => {
  const prev = colorsEnabled();
  try {
    setColorEnabled(true);
    const lines = renderMarkdown("```\ncode\n```");
    assert.equal(lines.length, 1);
    assert.ok(lines[0]!.includes("code"));
    setColorEnabled(false);
    const plain = renderMarkdown("```\ncode\n```");
    assert.ok(plain.includes("```"), "без цвета маркер фенса остаётся");
    assert.ok(plain.some((l) => l.includes("code")));
  } finally {
    setColorEnabled(prev);
  }
});

test("U03: диффы внутри кода красятся зелёный/красный", () => {
  const prev = colorsEnabled();
  try {
    setColorEnabled(true);
    const lines = renderMarkdown("```\n+added\n-removed\n@@ hunk\n```\n");
    assert.ok(lines[0]!.includes("\x1b[38;2;70;217;123m"), "+ строка — success");
    assert.ok(lines[1]!.includes("\x1b[38;2;255;98;98m"), "- строка — error");
    assert.ok(lines[2]!.includes("38;2;191;138;255"), "@@ — thinking-группа");
  } finally {
    setColorEnabled(prev);
  }
});

test("U03: списки, заголовки, инлайн-код, ссылки", () => {
  const prev = colorsEnabled();
  try {
    setColorEnabled(false);
    const lines = renderMarkdown("# Заголовок\n- пункт 1\n1. пункт 2\n`код` **bold** [текст](https://x)");
    assert.ok(lines[0]!.startsWith("Заголовок"));
    assert.ok(lines[1]!.includes("- пункт 1"));
    assert.ok(lines[2]!.includes("1. пункт 2"));
    assert.ok(lines[3]!.includes("код bold текст (https://x)"), "маркеры сняты без цвета");
  } finally {
    setColorEnabled(prev);
  }
});

test("U03: стриминг-безопасность: рендер — функция текущего буфера", () => {
  const a = renderMarkdown("текст\nнезакрытый фенс\n```js\nx = 1");
  const b = renderMarkdown("текст\nнезакрытый фенс\n```js\nx = 1");
  assert.deepEqual(a, b);
  assert.ok(a.length >= 4);
});

test("U03: inlineMarkdown не ломает вложенную разметку внутри кода", () => {
  setColorEnabled(false);
  assert.equal(inlineMarkdown("`a**b*c`"), "a**b*c");
});

// ---- U02/U05/U07: экран ----

test("U05/wrap: перенос по cols, ANSI не считается шириной, широкие глифы не рвутся", () => {
  const w = wrapStyled("a".repeat(10), 4);
  assert.deepEqual(w, ["aaaa", "aaaa", "aa"]);
  const withAnsi = wrapStyled("\x1b[1m" + "b".repeat(8) + "\x1b[0m", 4);
  assert.equal(visibleLen(withAnsi[0]!), 4, "ANSI-коды не занимают столбцов");
  const wide = wrapStyled("世界世界", 5);
  assert.equal(wide.length, 2, "широкие глифы (2 столбца) переносятся целыми");
});

test("U02: дифф-рендер: первый кадр полный, последующий — только изменённые строки", () => {
  setColorEnabled(false);
  const writes: string[] = [];
  const screen = new Screen({ write: (s) => writes.push(s) }, { cols: () => 40, rows: () => 10 });
  screen.headerLeft = "Light Harness";
  screen.headerRight = "1.0";
  screen.pushBlock("user", ["вопрос"]);
  screen.start();
  assert.ok(writes.join("").includes("\x1b[2J"), "первый кадр — полная очистка");
  assert.ok(writes.join("").includes("Light Harness"));
  const firstLen = writes.length;
  screen.pushBlock("assistant", ["ответ"]);
  screen.render();
  const second = writes.slice(firstLen).join("");
  assert.ok(second.includes("ответ"), "новый блок нарисован");
  assert.ok(!second.includes("Light Harness"), "неизменённый заголовок не переписывается");
});

test("U05: follow-bottom и уважение ручной прокрутки", () => {
  setColorEnabled(false);
  const writes: string[] = [];
  const screen = new Screen({ write: (s) => writes.push(s) }, { cols: () => 40, rows: () => 10 });
  screen.start();
  for (let i = 0; i < 30; i++) screen.pushBlock("assistant", [`строка ${i}`]);
  screen.render();
  assert.ok(writes.join("").includes("строка 29"), "follow: вид прижат к низу");
  assert.equal(screen.follow, true);
  screen.scrollBy(-10);
  assert.equal(screen.follow, false, "ручная прокрутка снимает follow");
  const lenBefore = writes.length;
  screen.pushBlock("assistant", ["новая"]);
  screen.render();
  const after = writes.slice(lenBefore).join("");
  assert.ok(!after.includes("строка 29"), "при ручной прокрутке низ не подтягивается");
  screen.scrollToBottom();
  assert.equal(screen.follow, true);
});

test("U07: resize перерисовывает кадр под новую ширину", () => {
  setColorEnabled(false);
  let cols = 80;
  const writes: string[] = [];
  const screen = new Screen({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => 24 });
  screen.start();
  screen.pushBlock("assistant", ["x".repeat(100)]);
  screen.render();
  assert.ok(writes.join("").includes("x".repeat(80)), "в 80 колонок строка режется переносом");
  const len = writes.length;
  cols = 40;
  screen.render();
  const after = writes.slice(len).join("");
  assert.ok(after.includes("x"), "после resize кадр пересобран");
});

test("surfaceRow: подложка на всю ширину", () => {
  setColorEnabled(false);
  const row = surfaceRow("hi", 10);
  assert.equal(row, "hi" + " ".repeat(8));
});

// ---- U06: ввод — Undo, история, прокрутка, мышь ----

function makeInput(cols = 40, rows = 12): { input: ScreenInput; stdin: PassThrough; writes: string[]; screen: Screen } {
  const stdin = new PassThrough() as PassThrough & { setRawMode?: (on: boolean) => void };
  stdin.setRawMode = () => {};
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
  stdout.isTTY = false;
  stdout.columns = cols;
  stdout.rows = rows;
  const writes: string[] = [];
  const screen = new Screen({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => rows });
  const input = new ScreenInput(screen, stdin, stdout, {
    onSubmit: () => {},
    onCancel: () => {},
    onEof: () => {},
    onClear: () => {},
  });
  input.start();
  return { input, stdin, writes, screen };
}

test("U06: Undo (Ctrl+Z) откатывает ввод", async () => {
  const { input, stdin } = makeInput();
  for (const ch of "ab") stdin.write(ch);
  await tick();
  assert.equal(input.currentState.lines[0], "ab");
  stdin.write("\x1a"); // Ctrl+Z
  await tick();
  assert.equal(input.currentState.lines[0], "a");
  stdin.write("\x1a");
  await tick();
  assert.equal(input.currentState.lines[0], "");
});

test("U06: история ↑/↓ сохраняется и восстанавливается", async () => {
  const { input, stdin } = makeInput();
  input.addHistory("первый");
  stdin.write("x");
  await tick();
  stdin.write("\x1b[A"); // up
  await tick();
  assert.equal(input.currentState.lines[0], "первый");
  stdin.write("\x1b[B"); // down
  await tick();
  assert.equal(input.currentState.lines[0], "x");
});

test("U05/U07: PgUp/PgDn и колесо мыши прокручивают историю", async () => {
  const { input, stdin, screen } = makeInput();
  for (let i = 0; i < 40; i++) screen.pushBlock("assistant", [`s${i}`]);
  screen.start(); // follow-прижатие к низу происходит при отрисовке кадра
  screen.render();
  stdin.write("\x1b[5~"); // PgUp
  await tick();
  assert.ok(screen.scroll > 0, "PgUp прокрутил вверх");
  assert.equal(screen.follow, false);
  const scrolled = screen.scroll;
  // SGR-мышь: node keypress не гарантирует доставку сырой CSI-последовательности,
  // поэтому проверяем наш парсер напрямую через обработчик клавиш.
  const handler = (input as unknown as { onKey: (s: string, k: unknown) => void }).onKey;
  handler("", { sequence: "\x1b[<64;1;1M" }); // колесо вверх = к началу истории
  await tick();
  assert.ok(screen.scroll < scrolled, "колесо вверх скроллит к началу (парсер SGR)");
  handler("", { sequence: "\x1b[<65;1;1M" });
  await tick();
  stdin.write("\x1b[6~"); // PgDn
  await tick();
});

test("U06: freeze скрывает ввод во время генерации", async () => {
  const { input, stdin, writes } = makeInput();
  input.freeze();
  const len = writes.length;
  stdin.write("секрет");
  await tick();
  const after = writes.slice(len).join("");
  assert.ok(!after.includes("секрет"), "frozen-ввод не эхоится");
  input.unfreeze();
  await tick();
});
