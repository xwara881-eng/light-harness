// Бенчмарк Stage 5: стоимость меню (фильтр/навигация/рендер на больших
// списках), клавиш-в-кадр в меню и помощников workspace. Меры: медианы ms.
//
// Запуск: node scripts/bench-stage5.mjs [--out reports/bench-stage5.txt]
// Dev-инструмент: зависимостей не добавляет, TTY не требует (цвет выкл).

import { performance } from "node:perf_hooks";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Menu } from "../src/ui/menus.ts";
import { addRecentWorkspace, resolveWorkspaceInput, listDirs, RECENT_LIMIT } from "../src/ui/workspace.ts";
import { Screen } from "../src/ui/screen.ts";

const SIZES = [100, 1000, 10000];
const RUNS = 5;

function bench(label, fn) {
  const times = [];
  for (let i = 0; i < RUNS; i++) times.push(fn());
  times.sort((a, b) => a - b);
  const med = times[Math.floor(RUNS / 2)];
  return `${label.padEnd(40)} медиана ${med.toFixed(3)} мс  (min ${times[0].toFixed(3)}, max ${times[times.length - 1].toFixed(3)})`;
}

function makeItems(n) {
  return Array.from({ length: n }, (_, i) => ({
    label: `item-${String(i).padStart(5, "0")} пример строки`,
    value: `cmd:${i}`,
    hint: i % 7 === 0 ? "подсказка" : undefined,
  }));
}

function makeScreen(cols = 100, rows = 30) {
  const writes = [];
  const screen = new Screen({ write: (s) => writes.push(s) }, { cols: () => cols, rows: () => rows });
  screen.headerLeft = "Light Harness";
  screen.headerRight = "1.0";
  screen.statusLeft = "cwd";
  screen.statusRight = "metrics";
  screen.start();
  return { screen, writes };
}

const lines = [];

// A: чистая модель меню — фильтрация и навигация.
for (const n of SIZES) {
  lines.push(bench(`A: rows() без фильтра, ${n} пунктов`, () => {
    const m = new Menu("T", makeItems(n));
    const t0 = performance.now();
    m.rows();
    return performance.now() - t0;
  }));
  lines.push(bench(`A: 5 клавиш фильтра (key+rows), ${n}`, () => {
    const m = new Menu("T", makeItems(n));
    const t0 = performance.now();
    for (const name of "i1234") {
      m.key({ name });
      m.rows(); // как в TUI: updateMenu перерисовывает строки
    }
    return performance.now() - t0;
  }));
  lines.push(bench(`A: 50×move(+1) с selectCount, ${n}`, () => {
    const m = new Menu("T", makeItems(n));
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) m.move(1);
    return performance.now() - t0;
  }));
  lines.push(bench(`A: lines(16, 100) рендер окна, ${n}`, () => {
    const m = new Menu("T", makeItems(n));
    m.sel = Math.floor(n / 2);
    const t0 = performance.now();
    m.lines(16, 100);
    return performance.now() - t0;
  }));
  lines.push("");
}

// B: клавиш-в-кадр: меню как блок в экране (фильтр → updateBlock → render).
for (const n of [100, 1000]) {
  const { screen } = makeScreen();
  const menu = new Menu("Команды", makeItems(n), { searchPlaceholder: "Search…" });
  let block = screen.pushBlock("system", menu.lines(16, 100));
  lines.push(bench(`B: холодный render с меню, ${n} пунктов`, () => {
    const s = makeScreen();
    const m = new Menu("T", makeItems(n));
    s.screen.pushBlock("system", m.lines(16, 100));
    const t0 = performance.now();
    s.screen.render();
    return performance.now() - t0;
  }));
  lines.push(bench(`B: клавиш-в-кадр (key+update+render), ${n}`, () => {
    const t0 = performance.now();
    menu.key({ name: "x" });
    screen.updateBlock(block, menu.lines(16, 100));
    screen.render();
    return performance.now() - t0;
  }));
  void block;
  lines.push("");
}

// C: помощники workspace.
{
  const cfg = { recentWorkspaces: [] };
  lines.push(bench(`C: addRecentWorkspace ×200 (лимит ${RECENT_LIMIT})`, () => {
    const c = { recentWorkspaces: [] };
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) addRecentWorkspace(c, `/tmp/ws${i}`);
    return performance.now() - t0;
  }));
  lines.push(bench("C: resolveWorkspaceInput ×200 (существующий)", () => {
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) resolveWorkspaceInput(process.cwd(), process.cwd());
    return performance.now() - t0;
  }));
  const dir = mkdtempSync(path.join(tmpdir(), "harness-bench5-"));
  mkdirSync(path.join(dir, "a"));
  mkdirSync(path.join(dir, "b"));
  mkdirSync(path.join(dir, "c"));
  lines.push(bench("C: listDirs (3 каталога)", () => {
    const t0 = performance.now();
    listDirs(dir);
    return performance.now() - t0;
  }));
  rmSync(dir, { recursive: true, force: true });
  void cfg;
}

const out = [
  `Бенчмарк Stage 5 (меню/workspace) — ${new Date().toISOString()}`,
  `Node ${process.version}, платформа ${process.platform}`,
  `Усреднение: медиана из ${RUNS} прогонов`,
  "",
  ...lines,
].join("\n");
console.log(out);
const outArg = process.argv.indexOf("--out");
if (outArg >= 0 && process.argv[outArg + 1]) writeFileSync(process.argv[outArg + 1], out + "\n", "utf8");
