// Полный «poke-тур» (L34): изолированный временный workspace, проверки по
// контрольным файлам на диске (а не по подстрокам чата), честный код выхода,
// транскрипт в файл. По умолчанию — живая модель; флаг --mock гоняет детерминированный
// скрипт mock-провайдера (mock и live проверки раздельные).
// Запуск: node scripts/poke-all.mjs [--mock]

import { PassThrough } from "node:stream";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTui } from "../src/ui/tui.ts";

const MOCK = process.argv.includes("--mock");
const TMP = mkdtempSync(join(tmpdir(), "harness-poke-"));
process.chdir(TMP); // ToolContext.cwd = process.cwd() → изоляция побочных эффектов

const CONTROL = "poke-control.md";
const MARKER_Y = "shell-marker-y.txt";
const MARKER_N = "shell-marker-n.txt";
const results = [];
let failures = 0;

function check(name, ok, detail = "") {
  const line = `${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`;
  results.push(line);
  console.log(line);
  if (!ok) failures += 1;
}

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

const stdin = new PassThrough();
stdin.setRawMode = () => {};
const stdout = new PassThrough();
const chunks = [];
stdout.on("data", (d) => chunks.push(d.toString()));
const text = () => chunks.join("");
// Маркеры ищем по тексту без ANSI-подсветки: highlightLine вставляет коды
// цвета ВНУТРИ слов (writ<ESC>_fil…), наивные подстроки не совпадают.
const view = () => text().replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const since = (mark) => view().slice(mark);
let exitCode = null;

const env = {
  HARNESS_CONFIG: join(TMP, "cfg.json"),
  ...(MOCK
    ? {
        HARNESS_PROVIDER: "mock",
        HARNESS_MOCK_SCRIPT: JSON.stringify([
          // Первый ответ — текст: S1 не должен съедать tool-call скрипта.
          { content: "привет" },
          {
            tool_calls: [
              {
                id: "w",
                name: "write_file",
                arguments: { path: CONTROL, content: "привет из харнесса" },
              },
            ],
          },
          { content: "создал" },
          {
            tool_calls: [
              { id: "r", name: "read_file", arguments: { path: CONTROL } },
            ],
          },
          { content: "прочитал" },
          {
            tool_calls: [
              {
                id: "s1",
                name: "run_shell",
                arguments: { command: `echo ok > ${MARKER_Y}` },
              },
            ],
          },
          { content: "выполнил" },
          {
            tool_calls: [
              {
                id: "s2",
                name: "run_shell",
                arguments: { command: `echo ok > ${MARKER_N}` },
              },
            ],
          },
          { content: "отклонён" },
          {
            tool_calls: [
              {
                id: "e",
                name: "edit_file",
                arguments: {
                  path: CONTROL,
                  old_text: "привет из харнесса",
                  new_text: "привет из харнесса\nотредактировано",
                },
              },
            ],
          },
          { content: "изменил" },
          { content: "ок", reasoning: "контрольное рассуждение" },
        ]),
      }
    : {
        HARNESS_PROVIDER: "lmstudio",
        HARNESS_BASE_URL: "http://127.0.0.1:1234/v1",
        HARNESS_MODEL: "qwen3.5-2b",
      }),
};
const done = startTui({ stdin, stdout, env, onExit: (c) => (exitCode = c) });
await tick(250);

async function waitUntil(mark, needle, timeoutMs = MOCK ? 15_000 : 150_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (since(mark).includes(needle)) return true;
    await tick(250);
  }
  return false;
}

// S1: баннер и чат.
check(
  "баннер показывает модель",
  view().includes(MOCK ? "mock" : "qwen3.5-2b"),
);
let mark = view().length;
stdin.write("Привет! Ответь одним коротким предложением.\r");
check("S1: ход завершён статистикой", await waitUntil(mark, "📊"));

// S2: write_file — контроль на диске, не в чате. Модель может сама выбрать
// вложенный путь (workspace/...), поэтому ищем файл рекурсивно.
const findFile = (name, depth = 3) => {
  const walk = (dir, d) => {
    if (d < 0) return null;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isFile() && e.name === name) return p;
      if (e.isDirectory()) {
        const hit = walk(p, d - 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(TMP, depth);
};

mark = view().length;
stdin.write(
  `Используй write_file: создай ${CONTROL} с одной строкой "привет из харнесса".\r`,
);
check("S2: write_file вызван", await waitUntil(mark, "⚙ write_file"));
let controlPath = findFile(CONTROL);
if (!controlPath) {
  stdin.write(`Создай файл ${CONTROL} ещё раз через write_file.\r`);
  await waitUntil(mark, "⚙ write_file", 60_000);
  controlPath = findFile(CONTROL);
}
check(
  "S2: контрольный файл на диске",
  controlPath !== null,
  controlPath ?? "не найден",
);
if (controlPath) {
  check(
    "S2: содержимое файла",
    readFileSync(controlPath, "utf8").includes("привет из харнесса"),
  );
}
await waitUntil(mark, "📊");

// S3: read_file (одна повторная попытка: 2B-модель может ответить текстом).
mark = view().length;
stdin.write(
  `Вызови read_file с path=${controlPath ? controlPath.slice(TMP.length + 1) : CONTROL}.\r`,
);
let s3ok = await waitUntil(mark, "⚙ read_file");
if (!s3ok) {
  stdin.write(
    `Вызови инструмент read_file прямо сейчас, путь ${controlPath ? controlPath.slice(TMP.length + 1) : CONTROL}.\r`,
  );
  s3ok = await waitUntil(mark, "⚙ read_file", 60_000);
}
check("S3: read_file вызван", s3ok);
await waitUntil(mark, "📊");

// S4: run_shell + подтверждение y — побочный эффект на диске.
mark = view().length;
stdin.write(`Вызови run_shell с командой echo ok > ${MARKER_Y}.\r`);
let s4gate = await waitUntil(mark, "выполнить?");
if (!s4gate) {
  stdin.write(`Вызови run_shell с командой ровно: echo ok > ${MARKER_Y}\r`);
  s4gate = await waitUntil(mark, "выполнить?", 60_000);
}
check("S4: gate показан", s4gate);
stdin.write("yes\r");
check("S4: побочный эффект после y", await waitUntil(mark, "📊", 60_000));
let markerY = findFile(MARKER_Y);
if (!markerY) {
  stdin.write(`Выполни через run_shell ровно: echo ok > ${MARKER_Y}\r`);
  await waitUntil(mark, "выполнить?", 60_000);
  stdin.write("y\r");
  await waitUntil(mark, "📊", 60_000);
  markerY = findFile(MARKER_Y);
}
check(
  "S4: файл создан командой",
  markerY !== null,
  markerY ?? "модель не выполнила команду",
);

// S5: run_shell + пустой Enter — отказ, побочного эффекта нет.
mark = view().length;
stdin.write(`Ещё раз run_shell: echo ok > ${MARKER_N}.\r`);
check("S5: gate показан", await waitUntil(mark, "выполнить?"));
stdin.write("\r");
check("S5: ход завершён", await waitUntil(mark, "📊", 60_000));
check("S5: отказ не выполнил команду", !existsSync(join(TMP, MARKER_N)));

// S6: edit_file — изменение на диске.
mark = view().length;
stdin.write(
  `Используй edit_file: добавь в конец ${CONTROL} строку "отредактировано".\r`,
);
check("S6: edit_file вызван", await waitUntil(mark, "⚙ edit_file"));
await waitUntil(mark, "📊");
await tick(300);
const editedPath = findFile(CONTROL);
check(
  "S6: файл изменён",
  editedPath !== null &&
    readFileSync(editedPath, "utf8").includes("отредактировано"),
  editedPath ?? "файл не найден",
);

// S7: локальные команды.
mark = view().length;
stdin.write("/history\r");
check("S7: /history перечислил запросы", await waitUntil(mark, "1."));
mark = view().length;
stdin.write("/status\r");
check("S7: /status показал контекст", await waitUntil(mark, "контекст:"));

// S8: новый профиль по умолчанию сворачивает reasoning.
mark = view().length;
stdin.write("Скажи одно слово: ок.\r");
await waitUntil(mark, "📊");
check(
  "S8: reasoning свёрнут",
  !since(mark).includes("контрольное рассуждение") &&
    (!MOCK || since(mark).includes("💭 reasoning:")),
);

// S9: Ctrl+C при генерации (только live: mock мгновенен).
if (!MOCK) {
  mark = view().length;
  stdin.write("Напиши очень длинный текст примерно на 400 слов про космос.\r");
  const started = await waitUntil(mark, "⏳", 30_000);
  check("S9: генерация началась", started);
  if (started) {
    await tick(1500);
    stdin.write("\x03");
    check("S9: генерация прервана", await waitUntil(mark, "прерван", 30_000));
  } else {
    check("S9: генерация прервана", false, "запрос не начался");
  }
}

// S10: многострочный ввод.
mark = view().length;
stdin.write("строка раз\x1b\rстрока два\r");
check("S10: многострочный запрос обработан", await waitUntil(mark, "📊"));

// S11: /clear и /reset.
stdin.write("/clear\r");
await tick(250);
check(
  "S11: после /clear панель вернулась",
  view().slice(-2000).includes("harness v1.0.4 Legacy"),
);
mark = view().length;
stdin.write("/reset\r");
await tick(250);
stdin.write("Скажи одно слово: сброс\r");
check("S11: после /reset сессия отвечает", await waitUntil(mark, "📊"));

// S12: выход.
stdin.write("/exit\r");
await done;
await tick(200);
check("S12: /exit завершил сессию", exitCode === 0);

writeFileSync(join(TMP, "poke-transcript.txt"), text(), "utf8");
console.log(`транскрипт: ${join(TMP, "poke-transcript.txt")}`);
console.log(
  `\nИТОГ: ${results.length - failures}/${results.length} pass (workspace: ${TMP})`,
);
// Workspace намеренно НЕ удаляем: артефакты тура нужны для разбора.
process.exit(failures === 0 ? 0 : 1);
