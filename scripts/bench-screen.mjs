// Бенчмарк экранного движка (п.9 ревью этапа 4): стоимость кадра при росте
// истории. Меры: холодный кадр (первый render после N строк), тёплый кадр
// (обновление одного блока + render), maxScroll(). Печатает таблицу ms.
//
// Запуск: node scripts/bench-screen.mjs [--out reports/bench-screen-X.txt]
// Dev-инструмент: зависимостей не добавляет, TTY не требует (цвет выкл).

import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { Screen } from "../src/ui/screen.ts";

const SIZES = [100, 1000, 10000];
const RUNS = 5;

function makeScreen() {
  const writes = [];
  const screen = new Screen({ write: (s) => writes.push(s) }, { cols: () => 100, rows: () => 30 });
  screen.headerLeft = "Light Harness";
  screen.headerRight = "1.0";
  screen.statusLeft = "cwd";
  screen.statusRight = "metrics";
  screen.start();
  return { screen, writes };
}

function bench(label, fn) {
  const times = [];
  for (let i = 0; i < RUNS; i++) times.push(fn());
  times.sort((a, b) => a - b);
  const med = times[Math.floor(RUNS / 2)];
  return `${label.padEnd(34)} медиана ${med.toFixed(3)} мс  (min ${times[0].toFixed(3)}, max ${times[times.length - 1].toFixed(3)})`;
}

const lines = [];
for (const n of SIZES) {
  // Вариант A: N однострочных блоков (типичная история диалога).
  {
    const { screen } = makeScreen();
    for (let i = 0; i < n; i++) screen.pushBlock("assistant", [`строка ${i}`]);
    lines.push(bench(`A: холодный render, ${n} блоков×1 строка`, () => {
      const s = makeScreen();
      for (let i = 0; i < n; i++) s.screen.pushBlock("assistant", [`строка ${i}`]);
      const t0 = performance.now();
      s.screen.render();
      return performance.now() - t0;
    }));
    lines.push(bench(`A: тёплый render (1 блок изменён), ${n}`, () => {
      const b = screen.blocks[n - 1];
      const t0 = performance.now();
      screen.updateBlock(b, [`строка ${n} обновлена`]);
      screen.render();
      return performance.now() - t0;
    }));
    lines.push(bench(`A: maxScroll(), ${n}`, () => {
      const t0 = performance.now();
      screen.maxScroll();
      return performance.now() - t0;
    }));
    lines.push(bench(`A: прокрутка+render (follow off), ${n}`, () => {
      const t0 = performance.now();
      screen.scrollBy(-5);
      screen.render();
      screen.scrollToBottom();
      return performance.now() - t0;
    }));
  }
  // Вариант B: 1 блок с N строками (длинный ответ модели).
  {
    const { screen } = makeScreen();
    const block = screen.pushBlock("assistant", Array.from({ length: n }, (_, i) => `строка ${i}`));
    lines.push(bench(`B: холодный render, 1 блок×${n} строк`, () => {
      const s = makeScreen();
      s.screen.pushBlock("assistant", Array.from({ length: n }, (_, i) => `строка ${i}`));
      const t0 = performance.now();
      s.screen.render();
      return performance.now() - t0;
    }));
    lines.push(bench(`B: тёплый render (стрим-дельта), ${n}`, () => {
      const arr = block.lines.slice();
      arr.push("новая дельта стриминга");
      const t0 = performance.now();
      screen.updateBlock(block, arr);
      screen.render();
      return performance.now() - t0;
    }));
  }
  lines.push("");
}

const out = [
  `Бенчмарк screen.ts — ${new Date().toISOString()}`,
  `Node ${process.version}, платформа ${process.platform}`,
  `Экран 100×30, цвет выкл, усреднение: медиана из ${RUNS} прогонов`,
  "",
  ...lines,
].join("\n");
console.log(out);
const outArg = process.argv.indexOf("--out");
if (outArg >= 0 && process.argv[outArg + 1]) writeFileSync(process.argv[outArg + 1], out + "\n", "utf8");