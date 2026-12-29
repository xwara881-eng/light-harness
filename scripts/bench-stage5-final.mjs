// Бенчмарк Stage 5 final (визуальный слой): блоки-диалог 100/1000/10000,
// рендер нового layout'а (HomeScreen/SessionScreen с отступами), Markdown
// (иерархия/цитаты/таблицы/фенсы) и инструментальных блоков. Меры: медианы ms.
//
// Запуск: node scripts/bench-stage5-final.mjs [--out reports/bench-stage5-final.txt]
// Dev-инструмент: зависимостей не добавляет, TTY не требует (цвет выкл).

import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { ChatView } from "../src/ui/chatview.ts";
import { renderMarkdown } from "../src/ui/markdown.ts";

const SIZES = [100, 1000, 10000];
const RUNS = 5;

function bench(label, fn) {
  const times = [];
  for (let i = 0; i < RUNS; i++) times.push(fn());
  times.sort((a, b) => a - b);
  const med = times[Math.floor(RUNS / 2)];
  return `${label.padEnd(46)} медиана ${med.toFixed(3)} мс  (min ${times[0].toFixed(3)}, max ${times[times.length - 1].toFixed(3)})`;
}

function makeChat(cols = 120, rows = 30) {
  const writes = [];
  const chat = new ChatView({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => rows });
  chat.start("mock", "cwd", "mock");
  return { chat, writes };
}

const lines = [];

// A: набор блока-в-историю + полный render на растущей истории.
for (const n of SIZES) {
  lines.push(bench(`A: набор ${n} блоков (user+assistant)`, () => {
    const { chat } = makeChat();
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      chat.user(`вопрос ${i}`);
      chat.streamDelta(`ответ ${i} — строка с достаточной длиной для переносов`);
      chat.endStream();
    }
    return performance.now() - t0;
  }));
  lines.push(bench(`A: холодный render истории, ${n} блоков`, () => {
    const { chat } = makeChat();
    for (let i = 0; i < n; i++) chat.screen.pushBlock("assistant", [`строка ${i}`]);
    const t0 = performance.now();
    chat.screen.render();
    return performance.now() - t0;
  }));
  lines.push("");
}

// B: клавиш-в-кадр при длинной истории (дельта стрима + render).
for (const n of [1000, 10000]) {
  lines.push(bench(`B: стрим-дельта + render при ${n} блоках`, () => {
    const { chat } = makeChat();
    for (let i = 0; i < n; i++) chat.screen.pushBlock("assistant", [`строка ${i}`]);
    const t0 = performance.now();
    chat.streamDelta("хвост нового ответа");
    chat.endStream();
    chat.screen.render();
    return performance.now() - t0;
  }));
  lines.push("");
}

// C: Markdown — типичный ответ и тяжёлый документ.
{
  const mdTypical = [
    "# Заголовок",
    "",
    "Текст с **bold**, *italic*, `code` и [ссылкой](https://example.com).",
    "",
    "- пункт списка",
    "- второй пункт",
    "",
    "> цитата источника",
    "",
    "| a | b | c |",
    "|---|---|---|",
    "| 1 | 2 | 3 |",
    "| 4 | 5 | 6 |",
    "",
    "```ts",
    "const x = 1; // diff-подсветка",
    "+ добавлено",
    "- удалено",
    "```",
  ].join("\n");
  const mdHeavy = Array.from({ length: 200 }, (_, i) =>
    [
      `## Раздел ${i}`,
      `Текст ${i} с \`кодом\` и **акцентом**.`,
      "- пункт",
      "| x | y |",
      "|---|---|",
      `| ${i} | ${i * 2} |`,
      "```js",
      `fn${i}();`,
      "```",
    ].join("\n"),
  ).join("\n\n");
  lines.push(bench("C: renderMarkdown типичный ответ", () => {
    const t0 = performance.now();
    renderMarkdown(mdTypical);
    return performance.now() - t0;
  }));
  lines.push(bench("C: renderMarkdown тяжёлый документ (200 разделов)", () => {
    const t0 = performance.now();
    renderMarkdown(mdHeavy);
    return performance.now() - t0;
  }));
  lines.push(bench("C: renderMarkdown ×100 (стрим-нагрузка)", () => {
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) renderMarkdown(mdTypical);
    return performance.now() - t0;
  }));
  lines.push("");
}

// D: инструментальные блоки (toolCall/toolResult + история).
for (const n of [100, 1000]) {
  lines.push(bench(`D: ${n} tool-вызовов с результатами`, () => {
    const { chat } = makeChat();
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      chat.toolCall("read_file", JSON.stringify({ path: `f${i}.ts` }));
      chat.toolResult("read_file", true, `содержимое ${i}\nвторая строка\nтретья скрыта`);
    }
    return performance.now() - t0;
  }));
  lines.push("");
}

// E: HomeScreen-композиция и SessionScreen с отступами.
lines.push(bench("E: render HomeScreen (пустая сессия)", () => {
  const { chat } = makeChat(200, 50);
  // Keep this benchmark on the current ChatView API. Home metadata is
  // represented by the display model/provider and mode footer.
  chat.setDisplayModel("model", "provider");
  chat.setAgentMode("High");
  const t0 = performance.now();
  chat.screen.render();
  return performance.now() - t0;
}));
lines.push(bench("E: render SessionScreen 200 cols (отступы)", () => {
  const { chat } = makeChat(200, 50);
  for (let i = 0; i < 500; i++) chat.screen.pushBlock("assistant", [`строка ${i}`]);
  const t0 = performance.now();
  chat.screen.render();
  return performance.now() - t0;
}));
lines.push(bench("E: render SessionScreen 80 cols (без отступов)", () => {
  const { chat } = makeChat(80, 30);
  for (let i = 0; i < 500; i++) chat.screen.pushBlock("assistant", [`строка ${i}`]);
  const t0 = performance.now();
  chat.screen.render();
  return performance.now() - t0;
}));

const out = [
  `Бенчмарк Stage 5 final (визуальный слой) — ${new Date().toISOString()}`,
  `Node ${process.version}, платформа ${process.platform}`,
  `Усреднение: медиана из ${RUNS} прогонов`,
  "",
  ...lines,
].join("\n");
console.log(out);
const outArg = process.argv.indexOf("--out");
if (outArg >= 0 && process.argv[outArg + 1]) writeFileSync(process.argv[outArg + 1], out + "\n", "utf8");
